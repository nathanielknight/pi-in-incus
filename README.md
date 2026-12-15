# pi coding agent → tools inside an Incus VM

**Question:** can the four core tools of the [pi coding agent](https://github.com/earendil-works/pi)
(`@earendil-works/pi-coding-agent`): `read`, `write`, `edit` and `bash`, be replaced with versions
that use the **Incus API** to act inside a virtual machine instead of on the host running the agent?
And what does that VM need?

**Answer: yes, cleanly, without forking pi.** And it is **not** obviated by pi's code mode
(see [below](#is-this-obviated-by-pis-code-mode)). This folder contains a working pi extension
(`extension/`) that does it via the Incus REST API, a setup command that checks the host and
provisions the VM (`/incus-setup` inside pi, or `node extension/setup.ts`), a mock incusd for
testing, the tests, and a detailed requirements document (`REQUIREMENTS.md`).

## How pi makes this possible

Each built-in tool takes a pluggable backend:

```ts
ReadOperations  { readFile, access, detectImageMimeType?, createReadStream? }
WriteOperations { writeFile, mkdir }
EditOperations  { readFile, writeFile, access }
BashOperations  { exec(command, cwd, { onData, signal, timeout, env }) → { exitCode } }
```

An extension can register a tool with the same name as a built-in. It reuses the built-in
definition (schema, prompt text, TUI renderers) and only swaps `execute` for one that builds the tool
with Incus-backed operations. Upstream already does this for SSH and for gondolin micro-VMs; this is
the Incus version. Everything the tools do (edit-diffing, truncation, image resizing, output
streaming) is still pi's own code.

## What was built

```
extension/
  incus-client.ts   Incus REST client: unix socket or HTTPS + client cert, files API, exec over websockets,
                    operations, instance state, snapshots. Depends on Node built-ins + `ws`.
  incus-ops.ts      The four *Operations on top of the client, plus host↔guest path mapping.
  setup.ts          Host checks + idempotent provisioning (project, egress ACL, profile, VM, readiness,
                    clean-base snapshot) over the REST API. No pi dependency; also a CLI.
  workspace-share.ts  The /workspace bindfs view of a shared host folder (no root-owned files on the host).
  cloud-init.yaml   Guest provisioning: agent user (1000, passwordless sudo), /workspace, base packages,
                    bindfs, multi-user Nix, devbox.
  index.ts          The pi extension: overrides read/write/edit/bash, routes `!cmd` too, rewrites
                    the system prompt's <cwd>, handles autostart/readiness/devbox; adds /incus-setup,
                    /incus, /incus-snapshot, /incus-restore and /devbox-refresh.
  package.json      Declares the extension for `pi -e <dir>` / pi packages.
vm/
  devbox.json       Example per-project toolchain.
test/
  mock-incus.ts     A stand-in incusd speaking the same protocol (for machines without KVM).
  ops.test.ts       20 tests: pi's real tools against the mock.
  setup.test.ts     10 tests: host checks, provisioning, idempotency, --share, timeouts, the CLI, and
                    the shared-folder view with real bindfs.
  e2e-session.test.ts + run-e2e.sh   A full pi AgentSession with a scripted model, run inside pi's
                                     harness, including /incus-setup on a host with no VM yet.
  e2e-codemode.test.ts               The same code-mode script with and without the extension.
REQUIREMENTS.md     Detailed host/VM/network/security/config-management requirements, with devbox.
notes.md            Running lab notes.
```

### Usage

```sh
cd extension && npm install && cd ..

# once, on a KVM-capable host with Incus ≥ 6.0: check, then create (either from the shell...)
node extension/setup.ts check
node extension/setup.ts create                              # VM-local workspace (recommended)
node extension/setup.ts create --share ~/code/myproject     # or share a host directory at /workspace
# ...or from inside pi:  pi -e ./extension, then  /incus-setup check  and  /incus-setup

# then
PI_INCUS_PROJECT=pi-agents pi -e ./extension --incus pi-sandbox
```

Configuration is through environment variables, documented at the top of `extension/index.ts`:
`PI_INCUS_ENDPOINT` (unix socket or `https://…`), `PI_INCUS_PROJECT`, `PI_INCUS_TLS_*`,
`PI_INCUS_WORKDIR` (`/workspace`), `PI_INCUS_USER/UID/GID/HOME` (`agent`/1000/1000),
`PI_INCUS_AUTOSTART`, `PI_INCUS_SNAPSHOT_ON_START`, `PI_INCUS_DEVBOX` (`auto`|`off`) and `PI_INCUS_ENV`.
With no instance configured the extension **fails closed**: the four tools refuse to run (they
never fall back to the host) and the error points at `/incus-setup`.

## The setup command

`extension/setup.ts` replaces the earlier `vm/setup-host.sh`. It talks to the same REST API as the
tools rather than shelling out to the `incus` CLI, so it works over a remote HTTPS endpoint, needs
no extra binary, and is testable against the mock. It has no pi dependency, so it can run before
pi is installed. There are two front ends:

- **`/incus-setup [check] [name] [--share DIR] [--project P] …`** inside pi. It runs the checks,
  shows the report, asks for confirmation (listing what will be created), provisions while
  reporting progress in the status line, then **switches the running session to the new VM** and
  prints the variables for later sessions.
- **`node extension/setup.ts check|create …`** from a shell. `check` exits 1 if a check failed.

**Checks** (`check`, and the first step of `create`; read-only):

| Check | Fails when | Remedy shown |
|---|---|---|
| connection | no socket / connection refused; socket permission denied; HTTPS client not trusted | install Incus / `incus admin init` / set `PI_INCUS_ENDPOINT`; join `incus-admin`; `incus config trust add` |
| version | server < 6.0 (the LTS) | |
| api extensions | any of `instances`, `projects`, `network_acl`, `instance_file_head`, `container_exec_user_group_cwd`, `container_exec_signal_handling` missing | |
| virtual machines | `environment.driver` has no `qemu` | needs `/dev/kvm` and a VM-capable build |
| firewall | not nftables (bridge ACLs need it) | |
| storage pool | no pool (fail); under 50 GiB free (warning) | `incus admin init` |
| network | `incusbr0` (or `--network`) missing or not a managed bridge | |
| share | `--share` is not a directory; otherwise a warning that it is agent-writable and not snapshotted | |

It also reports which of the project, ACL, profile and instance already exist.

**Create** makes only what is missing, so re-running it is safe. Existing objects are left alone,
except for the single change `--share` needs on an existing project (allow that path) or instance
(add the device):

1. Project `pi-agents`: restricted, VM low-level options blocked, NICs on the one bridge only,
   pool-backed disks only (or exactly the shared path), snapshots allowed (restricted projects
   block them by default), and limits on instances, CPU, memory and disk.
2. ACL `pi-egress`, in the default project: reject RFC 1918, link-local/metadata and CGNAT ranges;
   allow DNS, HTTP(S) and SSH.
3. Profile `pi-agent`: 4 CPU, 8 GiB, 40 GiB root, secure boot, hourly snapshots with 1 day expiry,
   a NIC with the ACL, default-reject and MAC/IP filtering plus port isolation, and
   `extension/cloud-init.yaml` as user-data.
4. VM `pi-sandbox`, from `images:ubuntu/24.04/cloud` (simplestreams pull), with the optional
   host folder attached at `/mnt/pi-share`; then it is started.
5. Wait for `incus-agent`, then for cloud-init's ready marker (30 min limit; on timeout it shows
   `cloud-init status --long`), then take the `clean-base` snapshot. A half-provisioned VM is never
   snapshotted. With a shared folder, `/workspace` is mounted as its bindfs view (next section).

## Agent privileges: passwordless sudo, safe shared folders

The agent runs as `agent` (uid 1000) with **passwordless sudo**, so it can `apt install`, edit
`/etc` or run services as it needs. The system prompt says so. The VM remains the boundary: the
egress ACL and NIC filtering are enforced on the host, so guest root can't get around them, and
snapshots undo a broken guest.

The risk sudo adds is to a **shared host folder**. virtiofs passes raw uids through, and Incus can't
remap them for VMs (`shift` is containers-only), so a `sudo npm install` would leave root-owned
directories on your machine that you couldn't edit or delete. So a shared folder is attached at
`/mnt/pi-share`, and `/workspace` is a **bindfs view** of it (`extension/workspace-share.ts`):

- everything created through it, by root or the agent, is owned on the host by the folder's
  owner (read in the guest, so your uid doesn't have to be 1000);
- `chown`/`chgrp` are ignored;
- the agent sees everything as its own, so it can always clean up without sudo.

The extension mounts the view on every connect and after `/incus-restore`. If a share exists but
the view can't be mounted, the tools refuse to run. This prevents accidents, not a determined guest
root, who could unmount the view or write to `/mnt/pi-share` directly; setuid bits also pass
through (bindfs can't filter them). Details are in `REQUIREMENTS.md` §4.3.

`--cloud-init FILE --ready-marker PATH` substitute your own provisioning. `--pool`, `--network` and
`--image` cover hosts that differ from the defaults.

## How each tool maps to the Incus API

| pi operation | Incus call |
|---|---|
| `read.access`, `edit.access` | `HEAD /1.0/instances/<vm>/files?path=` → `X-Incus-type/mode/uid/gid`, checked against the agent uid. A 404 becomes `code: "ENOENT"`, so pi's alternate-spelling fallbacks still work. |
| `read.readFile` / `createReadStream` | `GET …/files?path=` (streamed); symlinks are followed client-side |
| `read.detectImageMimeType` | First 16 bytes of the streamed GET, sniffed for magic numbers |
| `write.writeFile`, `edit.writeFile` | `POST …/files` with `X-Incus-write: overwrite`. New files get `X-Incus-uid/gid` of the agent and mode 0644; existing files keep their owner and mode. |
| `write.mkdir` | `POST …/files` with `X-Incus-type: directory`, one level at a time (the API isn't recursive) |
| `bash.exec` | `POST …/exec` (`wait-for-websocket`, non-interactive, `user`/`group`/`cwd`/`environment`), then 4 websockets (stdin, stdout, stderr, control), then `GET /1.0/operations/<id>/wait` → `return` |
| abort / timeout | `{"command":"signal","signal":9}` on the control socket, plus a `/proc/*/environ` sweep for this command's marker variable to kill background children |

The protocol details were taken from the Incus source (`cmd/incusd/instance_exec.go`,
`instance_file.go`, `shared/ws/rwc.go`): binary frames carry data, an empty text frame or close frame
means EOF, and writing to the stdout socket kills the command. These are summarized in `notes.md`.

## Results

Verification was done against **pi 1.10.0** with Node 22. Everything was first built against the
`badlogic/pi-mono` clone (`1b82f0a`), then re-run against
[earendil-works/pi](https://github.com/earendil-works/pi) `84ae711`, where the four tool source files
are byte-identical. The final results below are from earendil-works/pi.

- **`node --test test/ops.test.ts` passed 20/20.** pi's real tool implementations ran over the
  Incus-backed operations. Covered: nested writes owned by uid 1000; reads with offset/limit;
  host→guest path translation; ENOENT; symlinks; PNG detection producing an image block; edits that
  keep the file mode; EACCES on a root-owned file; bash running in the guest cwd as uid 1000 with
  **no host environment leak**; non-zero exits; stdin EOF; streamed updates; timeout and abort; output
  truncation; snapshots.
- **`node --test test/setup.test.ts` passed 8/8.** Covered: a healthy host; every failing check
  (missing socket, untrusted client, version, missing API extension, no QEMU, xtables, missing
  bridge, low disk); full provisioning with the exact project, ACL, profile and instance bodies; the
  snapshot taken only after the ready marker; a second run creating and posting nothing;
  `--share` against existing objects; refusing a container under the VM's name; cloud-init timeout;
  and the CLI's output and exit codes.
  Two more use **real bindfs** through the mock's exec: a root-created tree, plus a `chown -R 0:0`,
  landed owned by the host user (uid 1234 in the test) and the agent deleted it without sudo; a
  view that can't be mounted makes the call fail rather than fall back. (10/10.)
- **The code-mode e2e run passed 2/2** (see below).
- **The session e2e run passed 3/3.** The third test starts with no VM: the extension refuses to run
  and points at `/incus-setup`; the command checks, asks, creates and snapshots the VM, and the
  session's next `bash` call runs in it, as uid 1000, in the `pi-agents` project.
  In the first two, pi's own extension loader loads the folder and registers exactly
  `bash/edit/read/write` plus the 5 commands. A full `AgentSession` with a scripted model doing
  write → edit → read → bash left the file in the guest tree (owned by 1000) and **nothing in the
  host cwd**. The prompt's `<cwd>` was the guest path, with no trace of the host path. The stopped
  VM was autostarted, a snapshot was taken, and the devbox environment reached the bash command.
- **`tsc --noEmit` is clean** against pi's types.
- A control experiment showed that without the `/proc` sweep, background children survive a
  killed command, so the sweep is necessary and the timeout test really exercises it.

## Is this obviated by pi's code mode?

**No. They solve different problems and work together.**

Code mode (`packages/coding-agent/src/extensions/codemode`, `docs/codemode.md`) adds one tool,
`codemode`, whose JavaScript runs in a **QuickJS VM in a worker thread on the host**. That VM has no
Node APIs, filesystem, network or timers. A script reaches the outside world *only* through
`tools.<name>()` (plus `models.*` for classifiers and image models). Those calls go through
`ctx.executeTool`, the session's normal tool pipeline, so they run **whatever `read`/`write`/`edit`/
`bash` the session has registered**. Code mode's purpose is orchestration and saving context: parallel
calls, filtering large outputs, and only the script's output reaching the model. Isolation isn't one
of its goals. Its `codemode.mode: "only"` setting hides the direct tools from the model, but scripts
still call the same tools.

`test/e2e-codemode.test.ts` runs the same script twice. The script probes its sandbox, then calls
`tools.write` and `tools.bash`:

| | Sandbox globals (`require`, `process`, `fetch`, `setTimeout`) | File written to | `bash` cwd / uid | Host secret visible to `bash` |
|---|---|---|---|---|
| Code mode only | all `undefined` | **host** cwd | host cwd / **0** | **`leak-me`** |
| Code mode + pi-incus | all `undefined` | guest `/workspace`, owned by 1000 | guest / 1000 | `unset` |

So code mode sandboxes the *glue code*, while this project sandboxes the *side effects*. Combined:
- **Code-mode scripts are confined to the VM automatically.** No extra work is needed, and `bash`'s
  structured result (`exit_code`, `output`, …) still reaches scripts, because the override reuses the
  built-in tool definition and its `outputSchema`.
- **Code mode reduces the cost of the VM.** Every Incus call is a round trip, and a script that
  batches many reads or commands with `Promise.all` in one model turn absorbs that latency far better
  than one tool call per model turn.

Code mode can't replace this project in other ways either:
- **Scripts can't reach Incus themselves.** They have no network, so Incus would still have to be
  exposed as a tool (an MCP server or a custom tool). That is the same work, minus pi's read/edit
  semantics, and host `bash` would remain available unless separately removed.
- **QuickJS isn't a usable sandbox on its own.** An agent restricted to code mode *without* a shell
  tool can't compile code or run tests.

## Considered and dropped: pi-env

pi's in-progress `packages/env` (a remote-execution daemon plus client) was also evaluated as a
transport, by running the daemon in the VM over an Incus exec. It worked and passed its own
conformance suite. It was **removed** anyway: it added a few hundred lines plus a Rust daemon to
deploy per guest architecture, and its `ExecutionEnv` interface comes from an experimental package.
This project stays with the replace-the-tools model on Incus's stable REST API. The evaluation is
recorded in `notes.md` and in this folder's git history.

## Bugs found by testing (fixed)

1. pi's bash tool prefers `ctx.cwd` (the host path) over the cwd it was created with, so the
   extension must not forward the host `ctx`.
2. `exec` hung forever when an orphaned background process held stdout open after the operation
   completed. The wait for the output tail is now bounded.
3. `ctx.ui.theme` throws outside the interactive TUI (print, RPC and SDK modes), which made every
   tool call fail. Status updates are now guarded.
4. pi now renders the working directory as a `<cwd>` section built from `systemPromptOptions`. The
   upstream ssh example's string replace of "Current working directory:" is a no-op, so the model
   is told the *host* path. The gondolin example appends instead, leaving both paths in the prompt.
   The fix is to mutate `systemPromptOptions.cwd` and add an `<incus>` section.
5. The session cwd can differ from `process.cwd()`, so the host cwd is now taken from `ctx.cwd`.
6. A race: the system prompt was built before async devbox setup had finished.

## Limitations and open questions

- **Not run against a real Incus VM.** This sandbox has no `/dev/kvm` and no systemd. The client is
  tested against a mock written from the incusd source, not against incusd itself. The next step is
  running `ops.test.ts` with `PI_INCUS_ENDPOINT` pointed at a real instance; the tests would need a
  small adapter, since the mock maps guest paths to host paths. The same goes for the setup
  command: its request bodies follow the Incus API documentation (project, ACL rule, profile and
  `InstancesPost` fields), but the behaviour of a real server (`PATCH` merge rules, the image
  download, cloud-init on the real image) is checked only by the mock.
- **Real devbox + Nix not exercised.** The devbox flags were checked against the real devbox 0.23.1
  binary, but installing Nix in this sandbox failed (a corrupt store file), so the e2e test uses a
  stub `devbox`.
- **Performance:** every file operation is an HTTP round trip through `incus-agent`, and an edit is
  HEAD + GET + HEAD + POST. That's fine on a local socket but noticeable over WAN HTTPS. If it
  matters, Incus's SFTP endpoint (`/1.0/instances/<vm>/sftp`) could serve the file operations over
  one connection.
- **Other tools:** `grep`, `find` and `ls` are off by default in pi. If enabled they still run on
  the host; they can be routed the same way (the gondolin example shows how).
- **Host-side context:** `AGENTS.md`/context files and skills are still loaded from the host
  directory. With a VM-local workspace, keep them on the host as well, or add a `resources_discover`
  hook that reads them from the guest. pi's own docs paths in the prompt point at the host and
  aren't readable from the guest.
- **Permission checks** in `access` use mode bits only (no ACLs or supplementary groups). The
  authoritative check would be an exec of `test -w` as the agent, at the cost of an extra round
  trip.
- **Shared-directory mode** weakens isolation: the agent can change your files in that folder and
  snapshots don't cover them. The bindfs view keeps them yours, but doesn't stop a deliberate guest
  root. Prefer a VM-local workspace plus git (see `REQUIREMENTS.md` §4.3).
- **bindfs inside a real VM** (FUSE over a virtiofs mount, mounted after `incus-agent`'s own share
  mount) is untested here; it was tested over a bind mount.

## Reproducing the tests

```sh
git clone --depth 1 https://github.com/earendil-works/pi pi-mono && (cd pi-mono && npm ci && npm run build)
# give this folder a node_modules that resolves the built pi packages and ws
mkdir -p node_modules/@earendil-works
ln -s $PWD/pi-mono/packages/coding-agent node_modules/@earendil-works/pi-coding-agent
ln -s $PWD/pi-mono/packages/ai          node_modules/@earendil-works/pi-ai
ln -s $PWD/pi-mono/node_modules/ws      node_modules/ws
node --test test/ops.test.ts test/setup.test.ts   # needs root (spawns commands as uid 1000);
                                                  # the bindfs tests skip without bindfs + /dev/fuse
PI_MONO=$PWD/pi-mono ./test/run-e2e.sh
```
