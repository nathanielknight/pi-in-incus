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
