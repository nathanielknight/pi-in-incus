# pi coding agent → tools inside an Incus VM

**Question:** can the four core tools of the [pi coding agent](https://github.com/earendil-works/pi)
(`@earendil-works/pi-coding-agent`): `read`, `write`, `edit` and `bash`, be replaced with versions
that use the **Incus API** to act inside a virtual machine instead of on the host running the agent?
And what does that VM need?

**Answer: yes, cleanly, without forking pi.** And it is **not** obviated by pi's code mode
(see [below](#is-this-obviated-by-pis-code-mode)). This folder contains a working pi extension
(`extension/`) that does it via the Incus REST API, a mock incusd for testing, the tests, and VM
provisioning files plus a detailed requirements document (`REQUIREMENTS.md`).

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
  pi-env-incus.ts   Alternative backend: pi's own pi-env daemon deployed into the guest and reached over
                    an Incus exec (in-process REST transport or the `incus exec` CLI), adapted to pi's ops.
  index.ts          The pi extension: overrides read/write/edit/bash, routes `!cmd` too, rewrites
                    the system prompt's <cwd>, handles autostart/readiness/devbox; adds /incus,
                    /incus-snapshot, /incus-restore and /devbox-refresh.
  package.json      Declares the extension for `pi -e <dir>` / pi packages.
vm/
  setup-host.sh     Restricted project, egress ACL, profile, VM launch, readiness wait, base snapshot.
  cloud-init.yaml   agent user (1000), /workspace, base packages, multi-user Nix, devbox.
  devbox.json       Example per-project toolchain.
test/
  mock-incus.ts     A stand-in incusd speaking the same protocol (for machines without KVM).
  ops.test.ts       20 tests: pi's real tools against the mock.
  e2e-session.test.ts + run-e2e.sh   A full pi AgentSession with a scripted model, run inside pi's harness.
  e2e-codemode.test.ts               The same code-mode script with and without the extension.
  pienv-conformance.test.ts + run-pienv.sh   pi-env's own conformance suite over both Incus transports.
  pienv-ops.test.ts                  pi's tools on the pi-env backend, recovery, REST-vs-pi-env benchmark.
  incus-cli-shim.ts                  Stand-in `incus exec -T` (for hosts without Incus).
REQUIREMENTS.md     Detailed host/VM/network/security/config-management requirements, with devbox.
notes.md            Running lab notes.
```

### Usage

```sh
# once, on a KVM-capable host with Incus ≥ 6.0
./vm/setup-host.sh pi-sandbox                    # VM-local workspace (recommended)
./vm/setup-host.sh pi-sandbox ~/code/myproject   # or share a host directory at /workspace

# then
cd extension && npm install && cd ..
PI_INCUS_PROJECT=pi-agents pi -e ./extension --incus pi-sandbox
```

Configuration is through environment variables, documented at the top of `extension/index.ts`:
`PI_INCUS_ENDPOINT` (unix socket or `https://…`), `PI_INCUS_PROJECT`, `PI_INCUS_TLS_*`,
`PI_INCUS_WORKDIR` (`/workspace`), `PI_INCUS_USER/UID/GID/HOME` (`agent`/1000/1000),
`PI_INCUS_AUTOSTART`, `PI_INCUS_SNAPSHOT_ON_START`, `PI_INCUS_DEVBOX` (`auto`|`off`), `PI_INCUS_ENV`,
`PI_INCUS_BACKEND` (`rest`|`pi-env`) and `PI_INCUS_PI_ENV_DAEMON` (see
[the pi-env evaluation](#evaluation-pi-env-over-incus-exec)).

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
- **The code-mode e2e run passed 2/2** (see the next section).
- **The session e2e run passed 2/2.** pi's own extension loader loads the folder and registers exactly
  `bash/edit/read/write` plus the 4 commands. A full `AgentSession` with a scripted model doing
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

A related finding, `packages/env` (`pi-env`), is evaluated [below](#evaluation-pi-env-over-incus-exec): it works over an Incus exec and is now an optional backend.

## Evaluation: pi-env over `incus exec`

`packages/env` (pi-env) is pi's own remote-execution layer: a Rust daemon that speaks a framed
protocol on stdin/stdout, plus `RemoteExecutionEnv`, the client implementing Durable's `ExecutionEnv`.
Its `Connection` takes either a launch `command` or an arbitrary byte-stream `transport`, so the daemon
can run inside the VM and be reached through an Incus exec. Both ways were built and tested:

- **In-process transport (recommended):** the daemon's stdin/stdout are the websockets of one
  long-lived Incus REST exec (`IncusClient.openExec`). It needs no `incus` binary and uses the same
  unix-socket or restricted-TLS credentials as the lifecycle calls.
- **CLI command:** `incus exec --force-noninteractive --user 1000 … <vm> -- <daemon>`, with
  `serve --token` appended by pi-env. From the Incus source: piped stdin runs non-interactively, EOF
  is forwarded, and SIGTERM/SIGINT/SIGHUP are forwarded to the program, so pi-env's shutdown (stdin
  EOF, then SIGTERM) works through the CLI.

The daemon is deployed the way pi-env's ssh connector does it, but through the files API. The client
checks the guest's architecture, uploads the binary to `~/.local/share/pi/tools/pi-env-<sha256>`
under a temporary name, verifies its hash, then renames it into place. The check is redone at every
daemon start, so a snapshot restore that removes the binary heals itself. Choose the backend with
`PI_INCUS_BACKEND=pi-env`. Instance lifecycle (autostart, readiness, snapshots, devbox setup) stays
on the REST client in both modes.

**Results** (mock incusd, daemon built from source with `cargo build --release`):

| Check | Result |
|---|---|
| pi-env's own conformance suite (the contract `RemoteExecutionEnv` must meet), in-process transport | **29/29** |
| The same suite through the `incus exec` CLI path | **29/29** |
| The same suite over a plain pipe (upstream baseline, same binary) | 58/58 (two suites) |
| pi's tools on pi-env as uid 1000: deploy and reuse, read/write/edit, guest-kernel EACCES, no host env leak, streaming, timeout, connection close kills commands, redeploy after daemon death | **10/10** |
| Session and code-mode e2e with `PI_INCUS_BACKEND=pi-env` | **4/4**; a missing-daemon negative control fails exactly the 2 tests that route tools through the extension |

**REST backend vs pi-env backend:**

| | REST (files API + one exec per command) | pi-env over an Incus exec |
|---|---|---|
| Requests per operation | 4 HTTP exchanges for a read (access + read), 2 for a write, 6 for a command (POST, 4 websockets, wait) | none new: frames on one stream |
| Measured on the mock (ms/op) | read 0.98, write 0.46, `bash true` 4.37 | read 0.56, write 0.16, `bash true` 1.85 |
| Permissions | Files API runs as root in the guest; ownership is set via headers and access is checked client-side from mode bits | Daemon runs as the agent, so the guest kernel enforces everything (ACLs, groups, read-only mounts) |
| Killing commands | Control-socket signal, plus a `/proc` sweep for an env marker. Linux and `/proc` only, but **also catches `setsid` escapes** | SIGKILL to the command's group and every other group in its session (pidfd-safe); `setsid` escapes. The daemon kills everything when the stream ends or after 30 s of silence |
| Connection loss | Stateless: each operation stands alone | In-flight requests fail; the next one starts and redeploys a daemon (tested) |
| Extra capabilities | none | `watch` (inotify), `listFiles`/fuzzy search, PTYs including kept terminals, `process` pipes (e.g. an MCP server in the VM), output windowing on slow links |
| Durable harness | Would need an adapter | `RemoteExecutionEnv` *is* Durable's `ExecutionEnv`: plug-and-play |
| Host dependencies | `ws` | + `@earendil-works/pi-env` (with chord and pi-durable), and a daemon binary per guest arch (~7 MB; npm releases ship them, a source checkout needs `cargo`) |
| Guest dependencies | incus-agent, `/bin/sh`, `/proc` tools | + `uname`, `sha256sum`, `mv`; a writable home for the daemon |
| Stability risk | Incus's stable REST API, plus my small client | pi-env protocol v1 (versioned, feature flags), but `ExecutionEnv` comes from `pi-durable`, marked experimental ("API changes without notice") |

**Verdict:** pi-env over an Incus exec works and is the better data path. It has fewer round trips,
the guest kernel enforces permissions, its semantics are conformance-tested upstream and maintained
by the pi authors, and it brings watching, terminals and process pipes for free. Use the in-process
transport rather than the CLI. Keep the REST client for lifecycle and deployment; the implemented
hybrid does exactly that. Two reasons it isn't the default yet:
- It hasn't run against a real incusd and incus-agent, where exec setup costs more than on the mock.
  That would widen pi-env's lead, but it is unmeasured.
- It couples the extension to pi-durable's experimental `ExecutionEnv` types.

If commands that `setsid` away must die too, keep the REST marker sweep as an extra cleanup step on
timeout. That is cheap to add on top of pi-env.

### Six bugs found by testing (fixed)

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
  small adapter, since the mock maps guest paths to host paths.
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
- **Shared-directory mode** weakens isolation: snapshots don't cover the host directory. Prefer a
  VM-local workspace plus git (see `REQUIREMENTS.md` §4.3).

## Reproducing the tests

```sh
git clone --depth 1 https://github.com/earendil-works/pi pi-mono && (cd pi-mono && npm ci && npm run build)
# give this folder a node_modules that resolves the built pi packages and ws
mkdir -p node_modules/@earendil-works
ln -s $PWD/pi-mono/packages/coding-agent node_modules/@earendil-works/pi-coding-agent
ln -s $PWD/pi-mono/packages/ai          node_modules/@earendil-works/pi-ai
ln -s $PWD/pi-mono/node_modules/ws      node_modules/ws
ln -s $PWD/pi-mono/packages/env         node_modules/@earendil-works/pi-env     # pi-env backend only
ln -s $PWD/pi-mono/packages/chord       node_modules/@earendil-works/chord
ln -s $PWD/pi-mono/packages/durable     node_modules/@earendil-works/pi-durable
node --test test/ops.test.ts                 # needs root (spawns commands as uid 1000)
PI_MONO=$PWD/pi-mono ./test/run-e2e.sh

# pi-env backend: build the daemon, then
(cd pi-mono/packages/env/daemon && cargo build --release --locked)
export PI_ENV_DAEMON=$PWD/pi-mono/packages/env/daemon/target/release/pi-env
node --test test/pienv-ops.test.ts
PI_MONO=$PWD/pi-mono ./test/run-pienv.sh
PI_INCUS_BACKEND=pi-env PI_INCUS_PI_ENV_DAEMON=$PI_ENV_DAEMON PI_MONO=$PWD/pi-mono ./test/run-e2e.sh
```
