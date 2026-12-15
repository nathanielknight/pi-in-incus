# Notes: pi coding agent tools → Incus VM

## 2026-12-15

- Interpreted "pie coating agent" as **pi** (`@earendil-works/pi-coding-agent`, repo
  `badlogic/pi-mono`, `packages/coding-agent`). Cloned at commit `1b82f0a` (v1.10.0) into scratch;
  not committed here.
- The four core tools are `read`, `bash`, `edit`, `write` (`src/core/tools/*.ts`). There are also
  `grep`/`find`/`ls` (read-only set), not in scope but worth noting.
- **Key finding:** every tool already takes a pluggable `*Operations` object:
  - `ReadOperations { readFile, access, detectImageMimeType?, createReadStream? }`
  - `WriteOperations { writeFile, mkdir }`
  - `EditOperations { readFile, writeFile, access }`
  - `BashOperations { exec(command, cwd, {onData, signal, timeout, env}) → {exitCode} }`
  So no fork of pi is needed: an *extension* can re-register the four tools (same name, schema,
  renderers) with operations backed by something else. Two upstream examples do exactly that:
  `examples/extensions/ssh.ts` (shells out to `ssh`) and `examples/extensions/gondolin/`
  (QEMU micro-VM via the gondolin SDK). The gondolin one is the closest template.
- Contract details to honour:
  - `access` should reject with `code: "ENOENT"` for missing paths (tool then tries alternative
    spellings like Unicode spaces / macOS screenshot names).
  - bash `exec`: reject `new Error("aborted")` on abort, `new Error("timeout:<secs>")` on timeout,
    signal deaths reported as 128+N.
  - `user_bash` event lets the extension also route the user's `!cmd` through the VM.
  - `before_agent_start` lets us rewrite the "Current working directory:" line of the system prompt.

### Incus API (read from lxc/incus source, sparse clone)
- Files: `GET/HEAD/POST/DELETE /1.0/instances/<name>/files?path=...`
  - GET returns raw bytes + `X-Incus-type: file|directory|symlink`, `X-Incus-mode`, uid/gid;
    directory GET returns a JSON sync response listing entries.
  - POST body = raw bytes, headers `X-Incus-type`, `X-Incus-mode`, `X-Incus-uid`, `X-Incus-gid`,
    `X-Incus-write: overwrite|append`. Creating a directory is not recursive.
  - Missing path → HTTP 404 error envelope.
- Exec: `POST /1.0/instances/<name>/exec` with `InstanceExecPost`
  `{command[], environment{}, wait-for-websocket, interactive, record-output, user, group, cwd}`
  → async operation whose `metadata.fds` has secrets for `"0"`, `"1"`, `"2"`, `"control"`.
  - Connect `GET /1.0/operations/<id>/websocket?secret=<s>` for each.
  - Data is binary frames; **EOF = empty text frame or close frame** (`shared/ws/rwc.go`).
  - Client must NOT write to the stdout socket (server kills the command, `instance_exec.go`).
  - Control socket optional for non-interactive; message `{"command":"signal","signal":N}`.
  - Exit code: `GET /1.0/operations/<id>/wait` → `metadata.metadata.return`.
  - `record-output` and `wait-for-websocket` are mutually exclusive.
- Same API for containers and VMs; for VMs it's proxied to `incus-agent` in the guest, so the
  guest image must run the agent (all `images:` VM images do).

### Environment limits
- This sandbox has no `/dev/kvm` and PID 1 isn't systemd → cannot run incusd/VMs here.
- Plan: write a mock Incus server (unix socket, same endpoints/framing) that executes against a
  local "rootfs" directory, and test both the raw client and pi's real tool code against it.

### Implementation
- `extension/incus-client.ts`: REST client over unix socket (`http.request({socketPath})`) or HTTPS
  with client cert; websockets via `ws` (`ws+unix://<sock>:<path>` URL form for the unix socket).
  Only dependency beyond Node built-ins is `ws` (pi-mono already ships it).
- `extension/incus-ops.ts`: the four `*Operations`. Decisions:
  - Tools are created with the **guest** cwd, so relative paths resolve in the guest; host-absolute
    paths under the host project dir are translated (model may see them in errors / user prompt).
  - Files API runs as root inside the guest, so permission checks for `access` are done client-side
    from the `X-Incus-mode/uid/gid` headers for the configured agent uid (no ACL/supplementary groups).
  - New files get uid/gid of the agent user and 0644; existing files are overwritten without
    uid/gid/mode headers so their ownership and mode are kept (verified in tests).
  - Symlinks: files API reports `symlink` and returns the target as body; we follow (max 16 hops).
  - Image detection: stream the first 16 bytes and sniff magic (no ranged GET in the files API).
  - **Host environment is NOT forwarded** to the VM (only PI_SESSION_*/PI_MODEL etc.) — the local
    bash tool passes the whole host env, which would leak API keys into the sandbox.
  - Kill semantics: the control-socket signal only reaches the top process. Each command carries
    `PI_INCUS_EXEC=<uuid>`; on timeout/abort a second exec sweeps `/proc/*/environ` for it and
    SIGKILLs matches. Verified a control run *without* the sweep leaves orphans alive.
- `extension/index.ts`: registers `read/write/edit/bash` with the built-in definitions (so the TUI
  renderers & prompt snippets are unchanged) but VM-backed `execute`; `user_bash` (`!cmd`) also goes
  to the VM; `/incus`, `/incus-snapshot`, `/incus-restore`, `/devbox-refresh` commands.

### Bugs found while testing (all fixed)
1. pi's bash tool prefers `ctx.cwd` over the cwd it was built with → never pass the host ctx to
   the inner tool's `execute` (same trick gondolin uses).
2. `exec()` hung forever when a background child kept stdout open after the main process died:
   the op completes but the stdout websocket never closes. Now waits ≤2s for the tail after the op.
3. `ctx.ui.theme` throws "Theme not initialized" without an interactive UI (print/RPC/SDK modes)
   → every tool call failed in the e2e harness. All status updates now go through a guarded helper.
4. This pi version renders cwd as a `<cwd>` *section* built from `systemPromptOptions`; replacing a
   "Current working directory:" line (what the upstream ssh/gondolin examples do) silently no-ops
   and leaks the host path. Fixed by mutating `event.systemPromptOptions.cwd` and adding a
   `sections.incus` note. Checked upstream: pi 1.10 no longer emits that line anywhere, so
   `examples/extensions/ssh.ts`'s replace is a no-op (model is told the host cwd) and gondolin's
   fallback appends, leaving both the host `<cwd>` and the guest line in the prompt.
5. Session cwd ≠ `process.cwd()` under the SDK → take host cwd from `ctx.cwd`.
6. The system prompt was built before the async devbox setup finished → await it in
   `before_agent_start`.

### Tests
- `node --test test/ops.test.ts` → 20/20 pass (pi's real tool implementations + mock incusd).
- `PI_MONO=... test/run-e2e.sh` → 2/2 pass: real extension loader accepts the extension & the four
  tools/commands are registered; full AgentSession with scripted faux model doing write→edit→read→bash;
  files land in the guest tree owned by uid 1000, nothing in host cwd, prompt `<cwd>` = guest path,
  autostart + snapshot-on-start hit the API, devbox env reaches bash.
- `tsc --noEmit` clean against pi 1.10.0 types.

### devbox
- Installed devbox 0.23.1 here to confirm flags: `devbox shellenv --init-hook` and `--install` exist,
  installer takes `-f` for non-interactive. Approach: run `devbox install` + `devbox shellenv
  --init-hook > ~/.cache/pi-incus/devbox-env-<hash>.sh` once, then the bash tool's `commandPrefix`
  sources it (fast) rather than `devbox run` per command (slow, re-evaluates).
- Tried installing single-user Nix in this sandbox to test the real devbox path end-to-end: failed
  (`libgcc_s.so.1: invalid ELF header` — file in store was a 79-byte stub; sandbox FS quirk). The
  e2e test therefore uses a stub `devbox` binary; the real flow is untested here.

### Incus docs facts used for the VM requirements (from lxc/incus `doc/`)
- ACL rule priority is by action: drop > reject > allow > default (list order irrelevant). Unmatched
  traffic is rejected. Bridge ACLs: bridge DHCP/DNS "baseline" rules come before ACLs.
- `restricted=true` projects default `restricted.snapshots=block` → must allow for /incus-snapshot.
- Keys verified to exist: restricted.devices.disk(.paths), restricted.devices.nic,
  restricted.networks.access, restricted.virtual-machines.lowlevel, limits.disk,
  security.acls.default.egress.action, security.{mac,ipv4,ipv6}_filtering, security.port_isolation,
  snapshots.{schedule,expiry,pattern}, cloud-init.user-data.

## 2026-12-15 (later): canonical repo + codemode assessment

- The user pointed to **https://github.com/earendil-works/pi** as the current home. Cloned at
  `84ae711` (still v1.10.0 + Unreleased changes). `badlogic/pi-mono` was the same codebase a few hours
  older (CHANGELOG links already point at earendil-works/pi). `core/tools/{read,write,edit,bash,index}.ts`
  are byte-identical between the two, so the extension applies unchanged.
- Re-ran everything against earendil-works/pi: tsc clean, ops 20/20, e2e 4/4 (2 old + 2 new codemode).

### Is this obviated by codemode?
Read `packages/coding-agent/docs/codemode.md` and `src/extensions/codemode/{tool,execute,index}.ts`.
- codemode = one tool (`codemode`, args `{code}`) whose JS runs in **QuickJS in a worker thread on
  the host**, 256 MB, no Node APIs / fs / network / timers. The world is reached *only* via
  `tools.<name>()` (and `models.*` for classifiers/image models).
- `tools.<name>()` → `ctx.executeTool(name, args)` → the session's normal tool pipeline (validation,
  tool_call/tool_result hooks, permissions). So nested calls use **whatever `read/write/edit/bash` the
  session has registered** — the host ones by default, ours when pi-incus is loaded.
- Purpose is orchestration/context economy (parallel calls, filtering big outputs, only script output
  reaches the model), not isolation. `codemode.mode: "only"` hides direct tools from the model but
  scripts still call the same tools.
- Experiment (`test/e2e-codemode.test.ts`), identical script both times:
  - codemode only → sandbox globals `require/process/fetch/setTimeout` all `undefined`, BUT
    `tools.write` created the file in the host cwd, `tools.bash` ran as host uid 0 in the host cwd and
    printed `secret=leak-me` from the host env.
  - codemode + pi-incus → file in the guest tree owned by 1000, bash `pwd`=guest workspace, uid 1000,
    `secret=unset`; bash's structured result (`exit_code`, `output`) still reaches the script because
    the override reuses the built-in definition's `outputSchema`.
- Verdict: **not obviated; orthogonal and complementary.** codemode sandboxes the *glue code*, the
  Incus tools sandbox the *side effects*. Bonus: codemode's `Promise.all` batching amortises the extra
  per-call latency of VM round trips.
- Could codemode replace it another way? Scripts can't reach the Incus API (no network), so an
  Incus-in-codemode design would still need a tool exposing Incus (MCP server or custom tool) —
  i.e. the same work, but without pi's read/edit semantics and with host bash still available unless
  removed. A model limited to codemode with *no* shell tool can't build/test code at all (QuickJS
  can't run compilers), so "QuickJS as the sandbox" isn't a substitute either.

### Also found: `packages/env` (pi-env)
- Rust daemon + framed stdin/stdout protocol + `RemoteExecutionEnv`, for the experimental **Durable**
  harness's `ExecutionEnv` (not used by the coding-agent CLI). `Connection({ command })` accepts any
  launcher command, so `["incus","exec",vm,"--",<pi-env path>]` would be a plausible transport for a
  Durable-based agent — an alternative to the REST client here, worth evaluating if Durable becomes
  the main harness.

## 2026-12-15 (evening): evaluating pi-env over `incus exec`

### What pi-env is (read docs/protocol.md, docs/semantics.md, src/connection.ts, daemon/src)
- Rust daemon `pi-env serve --token <hex>` speaking a framed protocol on stdin/stdout (sync line
  `PI-ENV <token>`, then frames: u32 len, u8 type, u32 id, u32 jsonLen, json, raw payload;
  request/result/error/event/cancel/ping). Ops: lstat/realpath/write/open/pread/readdir/…,
  `exec`, `pty` (+ kept terminals), `process` (pipes, e.g. MCP servers), `watch`, `listFiles`, fuzzy
  `search`. Client: `Connection` + `RemoteExecutionEnv` (= Durable's `ExecutionEnv`).
- `Connection` takes either `command` (argv it appends `serve --token` to; may be an async function
  run at every start) or `transport(token, events, signal)` (any byte stream). Both fit Incus.
- Semantics: each command in its own session; timeout/abort/cleanup SIGKILL the group *and every
  other group of the session* (via pidfd, Linux); only `setsid` escapes. Daemon kills everything it
  started on stdin EOF / SIGTERM / 30 s without bytes; both sides ping every 5 s. Lost connection →
  in-flight requests fail `{lost:true}`, next request starts a new daemon.
- Not used by the coding-agent CLI (its deps don't include pi-env); used by experimental Durable.
- Source checkout ships no daemon binaries (`bin/` comes from CI) → built with cargo:
  `cargo build --release --locked` (Rust 1.100.1 via rust-toolchain.toml) → 6.9 MB static-ish binary.

### What I built
- `IncusClient.openExec()`: long-lived bidirectional exec (stdin stays open); `exec()` now uses it.
- `extension/pi-env-incus.ts`:
  - `deployPiEnv`: `uname -m` → pick binary → push via files API to
    `~/.local/share/pi/tools/pi-env-<sha256[:32]>` (same naming as pi-env's ssh deploy) to a temp
    name, verify `sha256sum`, `mv` into place; reuse if present+verified.
  - `incusTransport`: Connection transport over the REST exec websockets (no CLI).
  - `incusCliCommand`: argv for `incus exec --force-noninteractive --user --group --cwd --env … --`.
  - `createEnvOps(env)`: ExecutionEnv → pi's Read/Write/Edit/Bash Operations.
- `index.ts`: `PI_INCUS_BACKEND=pi-env` selects it (lazy import, so REST users need no pi-env);
  lifecycle (start/readiness/snapshots/devbox/deploy) stays on REST. Deploy is re-checked at every
  daemon start (after a restore the binary can be gone) — added after thinking about restore.
- `test/incus-cli-shim.ts`: stand-in `incus exec` (non-interactive) over the mock, for the CLI path.

### Results
- Baseline: upstream conformance over a plain pipe with my release build: 58/58.
- **pi-env's own conformance suite over Incus: 29/29 via the in-process REST transport and 29/29 via
  the `incus exec` CLI path** (watch/inotify, timeout vs abort, readers, listFiles…).
- pi tools on pi-env as uid 1000 (`test/pienv-ops.test.ts`): 10/10, incl. deploy reuse, genuine
  EACCES from the guest kernel, no host env leak, connection close kills commands, recovery
  after daemon death + binary deletion (redeploy).
- e2e (session + codemode) with `PI_INCUS_BACKEND=pi-env`: 4/4; negative control with a missing
  daemon fails exactly the 2 tests that route tools through the extension.
- Speed vs REST on the same mock (ms/op, sequential): read 4 KiB 0.98→0.56, write 0.46→0.16,
  bash `true` 4.37→1.85; REST needs 4 / 2 / 6 HTTP exchanges per op, pi-env 0 new requests.
  Real VMs route both through incus-agent over vsock, so absolute numbers will differ; the
  round-trip count is the transferable part.

### Mistake caught
- My first "setsid child escapes" test failed because `/bin/sh` is dash, which lacks `exec -a`, so the
  escaping process never started — and the earlier REST "sweep catches setsid" test had passed
  vacuously for the same reason. Switched both to `bash -c`; now pi-env lets the setsid'd child live
  (as documented in daemon/src/sys/unix.rs `kill_tree`) and the REST sweep kills it.

### Real-Incus checks from source (cmd/incus/exec.go, exec_unix.go, cmd/incus-agent/exec.go)
- `-T/--force-noninteractive` or non-tty stdin → non-interactive; stdin streamed; EOF sent.
- CLI forwards SIGTERM/SIGINT/SIGHUP to the program via the control socket → pi-env's
  `spawnTransport.close()` (stdin end + SIGTERM) shuts the daemon down cleanly through the CLI.
- incus-agent non-interactive exec uses plain pipes for VMs (same path as the mock).

## pi-env dropped; setup command added

At the user's request, the pi-env backend was **removed** (it added a lot of code: the
transport/deploy module, a Rust daemon per guest arch, and three more host packages; plus a
dependency on pi-durable's experimental `ExecutionEnv`). The project stays with the
replace-the-tools model. The code was restored from the commit before pi-env
(`git checkout HEAD~1 -- extension/incus-client.ts extension/index.ts extension/package.json tsconfig.json`),
the pienv tests, CLI shim and their node_modules links were deleted. The evaluation above is kept
as history; the code is in the git history (commit 3fdbcab).

Setup command:
- Wrote `extension/setup.ts`, which replaces `vm/setup-host.sh`. It uses the REST client instead
  of the `incus` CLI, so the same code works over a remote HTTPS endpoint and against the mock.
  It has no pi imports, so it is also a standalone CLI (`node extension/setup.ts check|create`;
  Node 22.18+ strips types by default).
- `cloud-init.yaml` moved into `extension/` so it ships with the extension package
  (`"files"` in package.json).
- Checks use `GET /1.0` (`auth`, `api_extensions`, `environment.driver/firewall/server_version`),
  `/1.0/storage-pools?recursion=1` + `/resources` (free space), and `/1.0/networks/<n>`.
  Unix-socket errnos are translated: ENOENT/ECONNREFUSED → "install / incus admin init",
  EACCES → "join incus-admin".
- Firewall xtables is a hard fail, not a warning: `security.acls` on a bridge NIC requires nftables,
  so the profile/instance would be rejected later anyway.
- Create policy: make what's missing, never rewrite existing objects (a user may have tuned the ACL
  or profile). Only exception: `--share` PATCHes the project's `restricted.devices.disk(.paths)` and
  adds the instance's `workspace` device.
- Two clients: one on the default project (server, pools, networks, projects, ACLs, since
  `features.networks=false` puts ACLs in the default project) and one on `pi-agents` (profile,
  instance, exec, snapshots).
- `waitForAgent` moved from index.ts into `IncusClient` so setup and the extension share it.
- The `/incus-setup` slash command: runs the checks → `ctx.ui.confirm` listing the objects to
  create → provisions with progress in the status line → sets an in-memory override
  `{instance, project}` that `config()` prefers over flag/env, resets the connection, reconnects.
  The "no instance configured" error now mentions `/incus-setup`. The tools still fail closed.
- Added `--cloud-init FILE` and `--ready-marker PATH` (custom provisioning; also how the tests
  point the marker at a temp file).

Testing:
- Mock incusd extended: `GET /1.0`, storage pools + resources, networks, projects (GET/POST/PATCH),
  network-acls, profiles, `POST /1.0/instances`, instance `PATCH`, an `exists` flag and an `onStart`
  hook (simulates cloud-init writing the marker after boot). Mutating bodies recorded in `host.bodies`.
- First run hung: my scripted edit to add `onStart` to the mock silently didn't apply (the indentation
  didn't match), so the marker never appeared and the wait loop polled until the test timeout. The
  same thing had happened to the instance GET/PATCH route. Both were fixed by hand; later scripted
  edits assert that each replacement matched.
- `test/setup.test.ts`: 8/8. e2e (pi harness) gained a test where no VM exists yet: the extension
  fails closed with a hint, `/incus-setup` (confirm stubbed to true) creates everything, and the next
  model `bash` call runs in the new VM's project as uid 1000. e2e 5/5; ops 20/20; tsc clean.
- Root `package.json` (`"type": "module"`) re-added. It had been removed with the pi-env files, but
  tsc needs it for `import.meta` in the tests.

## Passwordless sudo + shared-folder protection

User asked: keep sudo as the only privilege option, passwordless by default, maximum agency, but no
undeletable files in shared folders.

- cloud-init: `sudo: "ALL=(ALL) NOPASSWD:ALL"` for `agent`, plus the `bindfs` package. The agent
  still runs as uid 1000 (not root), so sudo is an explicit step and the agent's own files are
  its own.
- Problem: virtiofs passes raw uids. Root-created files in a shared host folder become host root's,
  and the host user can't edit them or delete root-owned *directories* (deleting needs write on the
  containing dir). Checked the Incus docs in the local source checkout: the disk device's `shift` is
  "only for containers"; no other uid-mapping option for VM shares. (`raw.qemu` would be needed for
  virtiofsd tricks, and the restricted project blocks low-level options anyway.)
- Solution: share device at `/mnt/pi-share`, `/workspace` = bindfs view:
  `bindfs -o allow_other,nosuid,nodev --force-user=1000 --force-group=1000
   --create-for-user=<owner of share> --create-for-group=<group> --chown-ignore --chgrp-ignore`.
  Owner is read with `stat` in the guest, so a host uid other than 1000 works (this also removes the
  old "make sure your host uid is 1000" caveat).
- Tried it with real bindfs 1.14.7 (apt-installed in the sandbox; /dev/fuse exists): root-created
  nested dirs/files and a root chown all landed as uid 1234 (the stand-in host user); the agent
  (setpriv to 1000) edited and removed them.
- `--chmod-filter=ug-s` and `u-s,g-s` did NOT strip setuid/setgid: bindfs's filter only covers rwx.
  Accepted: such files are owned by the host user, so they grant nothing beyond that user. Documented.
- `extension/workspace-share.ts` `ensureWorkspaceView()`: no-op if `/mnt/pi-share` isn't a
  mountpoint; no-op if the view is already mounted; exits 4 if bindfs is missing, 5 if bindfs fails
  → throws. The extension calls it on connect and after `/incus-restore` (a restore or reboot loses
  the FUSE mount) and fails closed, since falling back would mean writing root-owned files to the
  share, or silently working in a VM-local /workspace instead of the user's folder.
  setup.ts calls it after cloud-init finishes.
- System prompt now says the agent has passwordless sudo, and when a folder is shared, that files
  there stay the user's.
- Tests: two new setup tests drive the real script through the mock's exec with `mount --bind` as a
  stand-in for the virtiofs mount (skip without bindfs/fuse). Units 30/30, e2e 5/5, tsc clean.
- Not verified: bindfs on top of a real virtiofs mount inside a VM, and timing vs incus-agent's
  share mount at boot (the extension mounts lazily at connect, after waitForAgent, which helps).
- A harness `rm` guard blocked a `rm -rf $VAR` cleanup in my manual experiment; redid it with
  literal paths, and used unlink/rmdir for the deletion-as-agent check.

## Per-project VMs, project directory mounted at the same path

User wanted it as close to stock pi as possible: the cwd must be visible to the agent, and they
asked whether VMs are per session or per project. Before this change: one VM for everything
(`pi-sandbox`), `/workspace` VM-local unless `--share` fixed one folder at setup time. Chose (with
the user) one VM per project directory, cloned from a template.

Design:
- `setup.ts` now builds `pi-template` (cloud-init → marker → `clean-base` → **stopped**). `--share`
  became `--allow DIR,...`: the roots under which project dirs may be mounted
  (`restricted.devices.disk=allow`, `restricted.devices.disk.paths=<roots>`), default `$HOME`.
- Project limits: Incus sums the configured limits of all instances in a project, stopped ones
  included, so `limits.cpu=8` + 4-CPU VMs would have allowed only two projects ever. Dropped the
  project-wide cpu/memory/disk caps; `limits.instances=20`; per-VM limits stay in the profile.
- `extension/project-vm.ts` (pi-free): name `pi-<slug>-<sha256(realpath)[:8]>` (valid Incus name,
  ≤ 63 chars); `user.pi.project-dir` config records the owner dir (refuse a mismatch); on 404, check
  the template's `clean-base` exists, then `POST /1.0/instances {source: {type: copy, source:
  "pi-template/clean-base"}, devices: {project: {type: disk, source: <dir>, path: /mnt/pi-share}}}`;
  existing VM without the device (e.g. `--incus NAME`) gets it PATCHed in; start; waitForAgent;
  for a new clone `cloud-init status --wait` then its own `clean-base` snapshot; then the bindfs
  view of /mnt/pi-share mounted at `<dir>` itself.
- Same-path mount: guestCwd == hostCwd, so the prompt's `<cwd>`, AGENTS.md paths, compiler
  errors etc. line up with the host. Directories that would cover guest system paths are refused
  (`/`, top-level dirs, /etc, /usr, /var, /nix, /root, the agent's home, /mnt/pi-share).
- cloud-init on clones: a copy gets a new cloud-init instance id (as far as I know Incus regenerates
  it on copy), so per-instance modules re-run. Made runcmd idempotent (skip Nix/devbox installs if
  present), set `package_upgrade: false`, and removed /workspace. `safe.directory = *`. Not verified
  on the real image.
- index.ts: no instance configuration needed any more; `PI_INCUS_WORKDIR` and the `/incus-setup`
  override are gone; `PI_INCUS_TEMPLATE`, and `PI_INCUS_SHARE_MOUNT` (testing hook). Default project
  is now `pi-agents`. `/incus-restore` re-mounts the view. The prompt says the cwd is the user's
  folder, shared live, and that nothing else is shared.

Mock: refactored to a map of instances (copy from `name/snapshot`, config, single-snapshot GET,
PATCH config+devices). New `mountDisks` option bind-mounts disk devices at their path while an
instance runs (incus-agent's virtiofs mounts, in effect), so the bindfs view runs for real in tests.

Bugs found by the new tests:
- bindfs 1.14.7 here is FUSE 2: "mountpoint is not empty". In a real VM the mount point is usually
  empty, but not always. FUSE 3 allows non-empty and *rejects* `nonempty`, so the script retries
  with `nonempty` only when the error mentions it.
- With the retry in place, the "fails closed" test (mount point is a regular file) started passing
  the mount: `mkdir -p` failed silently and bindfs happily mounted over the file. Added an explicit
  `[ -d "$view" ]` check.
- Left two mounts behind from that failing test run; unmounted by hand.

Results: tsc clean; unit 37/37 (ops 20, setup 11, project-vm 6); e2e 5/5. The session e2e now
asserts stock-pi behaviour (files in the cwd) plus VM provenance (host owner 1234 via the raw share,
bash uid 1000, all execs to the project VM). Negative control: removing `--create-for-user/group`
from the view makes 2 e2e assertions fail with uid 0, so the tests catch root-owned files.
