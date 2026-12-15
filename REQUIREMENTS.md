# Requirements: an Incus VM for pi's tools

What a host and guest need for `pi-incus-tools` to run pi's `read`/`write`/`edit`/`bash` inside an
Incus virtual machine, and how to manage the VM's configuration. The files in `vm/` implement the
recommended setup.

Each requirement is tagged **MUST** (the extension won't work without it), **SHOULD** (the
recommended secure default) or **MAY** (optional).

---

## 1. Host

| # | Requirement | Level |
|---|---|---|
| H1 | Incus ≥ 6.0 LTS. The client uses API extensions `instances`, `projects`, `container_exec_user_group_cwd`, `container_exec_signal_handling`, `instance_file_head` and `network_acl`. All are in 6.0. | MUST |
| H2 | Hardware virtualization: `/dev/kvm` present, and `incus info` lists `virtual-machines` under instance types. Nested setups such as CI runners and cloud VMs need nested virtualization enabled. | MUST for VMs |
| H3 | A storage pool with room for every VM plus snapshots. ZFS and btrfs give cheap snapshots and copy-on-write clones (`incus copy`). The `dir` driver works but copies everything. Budget **40 GiB** per agent VM; the Nix store grows quickly. | SHOULD |
| H4 | A managed bridge (`incusbr0`, the default) using the nftables firewall driver, so network ACLs work on bridge NICs. With OVN, ACLs can also isolate VMs from each other. | SHOULD |
| H5 | Node.js ≥ 22 for pi itself. The extension's only dependency is `ws`. | MUST |

## 2. Connecting pi to Incus

| # | Requirement | Level |
|---|---|---|
| C1 | By default the extension talks to `/var/lib/incus/unix.socket` (or `$INCUS_SOCKET`). Access to that socket (the `incus-admin` group) is **root on the host**, so a compromised pi process could create privileged containers. Use it only on a dedicated machine, or for a quick start. | MAY |
| C2 | **Recommended:** a TLS client certificate restricted to the agent project: `incus config trust add pi-agent --projects pi-agents --restricted` on the server, then set `PI_INCUS_ENDPOINT=https://host:8443`, `PI_INCUS_TLS_CERT`, `PI_INCUS_TLS_KEY` and `PI_INCUS_TLS_SERVER_CERT` (the pinned server certificate). pi can then reach only that project. The project can also live on another machine, such as a beefy build host. | SHOULD |
| C3 | Set `PI_INCUS_PROJECT` to the project name. Every request is sent with `?project=`. | MUST if not `default` |

## 3. The project: limiting the blast radius

Put agent VMs in their own **restricted project** (`/incus-setup` or `node extension/setup.ts create` creates `pi-agents`; `setup.ts check` verifies the host requirements below):

| Key | Value | Why |
|---|---|---|
| `restricted` | `true` | Turns on the restrictions below. |
| `restricted.virtual-machines.lowlevel` | `block` | No `raw.qemu` and similar keys, which are host escape hatches. |
| `restricted.containers.privilege` | `unprivileged` | In case someone creates containers there. |
| `restricted.devices.disk` | `managed`, or `allow` plus `restricted.devices.disk.paths=<one dir>` | Stops the agent's credentials from mounting arbitrary host paths. |
| `restricted.devices.nic` | `managed` | Only managed networks. |
| `restricted.networks.access` | `incusbr0` | Pins the network. |
| `restricted.snapshots` | `allow` | **Default is `block`** in a restricted project. Without this, `/incus-snapshot`, `/incus-restore` and `PI_INCUS_SNAPSHOT_ON_START` fail. |
| `limits.instances`, `limits.cpu`, `limits.memory`, `limits.disk` | e.g. 4 / 8 / 16GiB / 200GiB | Stops a runaway agent from exhausting the host. |

## 4. The VM

### 4.1 Image and boot

| # | Requirement | Level |
|---|---|---|
| V1 | `incus-agent` must be running in the guest: **every** files and exec call goes through it. Images from `images:` include it. For custom images, install the agent and its systemd unit, or rely on the `agent:config` drive. | MUST |
| V2 | The guest needs `/bin/sh`, `/proc`, `tr`, `grep` and `kill`, which the process-tree sweep uses on timeout or abort. It should have `bash`; the extension probes for it and falls back to `sh`. | MUST / SHOULD |
| V3 | Use a `/cloud` image variant (e.g. `images:ubuntu/24.04/cloud`) so that `cloud-init.user-data` is applied. | SHOULD |
| V4 | Readiness: a VM reports `Running` long before its agent answers. The extension polls `exec /bin/true` for up to 120 s, and the setup command waits for the `/var/lib/pi-agent-ready` marker that cloud-init writes at the end. | MUST (handled) |
| V5 | `security.secureboot=true` works for Ubuntu. Some other distros need `false`. | MAY |
| V6 | Size: start with `limits.cpu=4`, `limits.memory=8GiB` and a 40 GiB root disk. Compiling Rust or C++ wants more memory. Nix builds without a binary-cache hit want more of everything. | SHOULD |

### 4.2 The agent account and workspace

| # | Requirement | Level |
|---|---|---|
| A1 | Create a non-root user that commands run as, and that owns new files. The defaults are `agent`, uid/gid 1000, home `/home/agent`, overridable with `PI_INCUS_USER/UID/GID/HOME`. The files API itself runs as root in the guest, so the extension checks write permission itself (owner/group/other mode bits only; ACLs and supplementary groups are ignored). | MUST |
| A2 | `/workspace` (or `PI_INCUS_WORKDIR`) must be writable by that user. The extension creates it if missing. | MUST |
| A3 | **Passwordless sudo** (the default in `cloud-init.yaml`), so the agent can `apt install`, edit `/etc` and run services. The VM stays the boundary: the egress ACL and NIC filtering are enforced on the host, so guest root can't bypass them; a broken guest is undone by `/incus-restore`. The agent still runs as uid 1000, not root, so files it creates are its own and sudo is a deliberate step. Devbox and Nix still need no sudo for project tools. | MUST (handled) |
| A4 | Give the agent a git identity (`~/.gitconfig`) and `safe.directory=/workspace`. | SHOULD |

### 4.3 Workspace modes

| Mode | How | Pros | Cons |
|---|---|---|---|
| **VM-local** (recommended) | `/workspace` lives in the VM. The agent clones the repo; you pull its results with `git` (push a branch) or `incus file pull -r`. | Strongest isolation: the agent cannot touch host files. Snapshots cover code and environment together. | You need a sync step. The agent needs repo credentials, so use a deploy key or fine-grained token scoped to one repo. |
| Shared directory | `setup.ts create --share <host dir>`: a virtiofs disk device at `/mnt/pi-share`, and `/workspace` as a **bindfs view** of it (`extension/workspace-share.ts`, mounted by the extension at every connect and restore) | Edits show up live in your editor. Same feel as running pi locally. | The agent can modify or delete host files in that directory, and snapshots don't cover them. The project needs `restricted.devices.disk=allow` plus `.paths`. See S1–S3 below. |
| Copy-in / copy-out | `incus file push -r` at the start and `incus file pull -r` at the end | Simple and explicit. | Easy to forget, and the two sides drift. |

**Shared directory and sudo.** virtiofs passes raw uids through, and Incus can't remap them for VMs
(the disk device's `shift` option is containers-only). Without a remap, anything the agent creates
with sudo (`sudo npm install`, a root-run build, `sudo mkdir`) would land on the host owned by root,
and you could no longer edit or delete it. The bindfs view fixes that in the guest:

| # | Requirement | How |
|---|---|---|
| S1 | New files and directories in the share belong to the share's host owner, whoever creates them, root included. | `--create-for-user/--create-for-group` = owner of `/mnt/pi-share` (read in the guest, so any host uid works, not just 1000) |
| S2 | Ownership can't be changed to root later. | `--chown-ignore --chgrp-ignore` |
| S3 | The agent can edit and delete everything in `/workspace` without sudo. | `--force-user/--force-group` = the agent |

Tested with real bindfs 1.14.7 (`test/setup.test.ts`): a root-created `node_modules` tree and a
`chown -R 0:0` landed as the host owner and the agent (no sudo) deleted it. Two caveats:
- **Not proof against a determined root.** Guest root can unmount the view or write to
  `/mnt/pi-share` directly. The view stops accidents, which is what sudo use mostly produces.
- **setuid/setgid bits pass through.** bindfs's `--chmod-filter` doesn't strip them. Such files
  are owned by you, so they can only gain your own privileges.

If the view can't be mounted (bindfs missing, say), the extension refuses to run rather than let
the agent write to the raw share or to a VM-local `/workspace` that isn't your folder.

### 4.4 Network

| # | Requirement | Level |
|---|---|---|
| N1 | An egress ACL on the NIC (`security.acls=pi-egress`, default egress/ingress action `reject`) that allows DNS, 80/443 (package registries, `cache.nixos.org`, the devbox launcher, GitHub) and 22 (git over ssh). It rejects RFC1918, link-local (cloud metadata at 169.254.169.254) and CGNAT ranges. Incus applies rules by action priority (drop > reject > allow), so the private-range rejects win regardless of list order. The bridge's own DHCP/DNS is a baseline rule applied before ACLs, so name resolution keeps working. | SHOULD |
| N2 | `security.mac_filtering`, `security.ipv4_filtering`, `security.ipv6_filtering` and `security.port_isolation` on the NIC stop the guest from spoofing addresses or reaching other instances on the bridge. The Incus docs specifically recommend IP filtering for untrusted guests that share a bridge with ACL-protected instances. | SHOULD |
| N3 | No inbound access. If you want to view a dev server the agent starts, add a `proxy` device explicitly. | SHOULD |

### 4.5 Secrets

| # | Requirement | Level |
|---|---|---|
| S1 | **Don't forward the host environment.** pi's local bash tool passes the whole host environment to commands, including LLM API keys. The Incus backend passes only `PATH/HOME/USER/LANG/TERM`, the `PI_SESSION_*`/`PI_MODEL` session variables and `PI_INCUS_ENV`. Keep the LLM key on the host; pi calls the LLM from the host, never from the VM. | MUST (implemented) |
| S2 | Give the guest only credentials scoped to the task: a fine-grained token for one repo, and registry tokens via devbox `env` or `--env-file`. Assume everything in the VM is readable by the model. | SHOULD |

### 4.6 Snapshots and lifecycle

| # | Requirement | Level |
|---|---|---|
| L1 | Take a `clean-base` snapshot after provisioning so you can always get back to a known state. | SHOULD |
| L2 | `PI_INCUS_SNAPSHOT_ON_START=1` snapshots before each pi session, and `/incus-snapshot` creates one at any point. `/incus-restore <name>` undoes an agent's mess, though not changes in a shared host directory. | SHOULD |
| L3 | Set `snapshots.schedule` / `snapshots.expiry` / `snapshots.pattern` on the profile (hourly, kept 1 day) as a safety net. | MAY |
| L4 | For parallel agents, `incus copy pi-base pi-task-123`. A golden VM plus copy-on-write storage gives a fresh VM per task in seconds. `--ephemeral` copies are deleted when they stop. | MAY |

---

## 5. Configuration management: devbox and alternatives

Split the environment into layers. Each layer changes at a different rate and is owned by someone
different:

| Layer | Contents | Changes | Recommended tool |
|---|---|---|---|
| 0. Host/project | Limits, ACLs, profile | Rarely; set by an admin | `extension/setup.ts` (`/incus-setup`), or Terraform/OpenTofu with the Incus provider |
| 1. Base image | OS, agent user, git/curl/build-essential, Nix, devbox | Monthly | **cloud-init** (`extension/cloud-init.yaml`), then optionally `incus publish` a golden image so new VMs skip first-boot installs |
| 2. Project toolchain | Language runtimes, CLIs, services | Per project, versioned with the code | **devbox** (`devbox.json` + `devbox.lock` in the repo) |
| 3. Session state | The agent's edits, installed caches | Constantly | Snapshots |

### 5.1 Why devbox for layer 2

- **The same file works on the laptop, in CI and in the agent VM**: `devbox.json` lives in the
  repo, so the agent gets the toolchain the humans use.
- **Pinned and reproducible**: Nix packages are locked in `devbox.lock`. `nodejs@22` means the same
  build everywhere.
- **No root needed**: the agent can `devbox add ripgrep` itself without sudo, and the extension
  re-loads the environment when the agent edits `devbox.json`.
- **Fast per-command**: the extension runs `devbox install` and
  `devbox shellenv --init-hook > ~/.cache/pi-incus/devbox-env-<hash>.sh` once, after which each bash
  command just sources that file. `devbox run -- <cmd>` per command would re-evaluate the
  environment every time. Both flags were checked against devbox 0.23.1.

### 5.2 Devbox requirements in the guest

| # | Requirement |
|---|---|
| D1 | Nix, preferably **multi-user** (the nix-daemon needs systemd, which a VM has). `extension/cloud-init.yaml` uses the Determinate Systems installer with `--no-confirm`. Devbox can install Nix itself on first use, but doing it at provisioning time makes first use fast and avoids prompts. |
| D2 | The devbox launcher installed non-interactively: `curl -fsSL https://get.jetify.com/devbox \| bash -s -- -f`. Pre-warm it with `devbox version` as the agent user; the launcher downloads the real binary on first run. |
| D3 | Egress to `cache.nixos.org` (binary cache), `releases.jetify.com`, `get.jetify.com` and `search.devbox.sh` (package version resolution), plus the GitHub hosts that nixpkgs tarballs come from. With N1's "443 anywhere public" rule these all work. Strict per-host allow-lists need these names; Incus ACLs match addresses, not names, so per-host rules need an egress proxy. |
| D4 | Disk: `/nix/store` holds several GB per toolchain. Use a 40 GiB root, and run `nix-collect-garbage` now and then. |
| D5 | Commit `devbox.lock`. Without it, `devbox install` resolves to whatever is current. |
| D6 | Put setup the agent needs into `init_hook` (e.g. `PATH` additions). Keep it idempotent and quiet, because its output ends up in the cached env script. |
| D7 | To speed up new VMs, bake a project's toolchain into the golden image: run `devbox install` in the base VM, then `incus publish`. |

### 5.3 Alternatives considered

| Tool | Fit as layer 2 | Notes |
|---|---|---|
| **Nix flakes + nix-direnv** | Very good | Same engine as devbox with more power, but harder for humans to edit and for the model to change correctly. Supporting it would mean replacing the shellenv step with `nix print-dev-env`. |
| **mise** (asdf-style) | Good | Simple `.mise.toml`, no Nix. Downloads prebuilt runtimes but is weaker on system libraries. Integrates the same way: cache `mise env -s bash` and source it. |
| **Dev Containers** (`devcontainer.json`) | Poor here | Assumes Docker/OCI. You could run Docker inside the VM, but that's another layer. Incus can run OCI images directly as containers, but not as VMs. |
| **cloud-init only** | Fine for layer 1, poor for layer 2 | Not versioned with the code, and it only runs at first boot. |
| **Ansible** | OK for layers 0–1 | Good for managing a fleet of hosts or images; overkill per project. Works against Incus through its `community.general.incus` connection plugin. |
| **distrobuilder / Packer** | Layer 1 | Builds images from scratch reproducibly. Use it when `incus publish` of a cloud-init'd VM isn't auditable enough. |

The extension's devbox hook is deliberately small: support for another tool only needs a different
command producing `export ...` lines.

---

## 6. Checklist

`node extension/setup.ts check` (or `/incus-setup check`) verifies the host items;
`create` (or `/incus-setup`) does everything from the project to the clean-base snapshot. The TLS
certificate and the per-repository devbox files stay manual.

```
[ ] /dev/kvm on the host; `incus info` lists virtual-machines
[ ] incus >= 6.0, storage pool with ≥ 50 GiB free
[ ] project pi-agents (restricted, snapshots allowed, limits set)
[ ] ACL pi-egress on the NIC; MAC/IP filtering and port isolation
[ ] profile pi-agent: 4 CPU / 8 GiB / 40 GiB root, cloud-init user-data
[ ] VM from images:ubuntu/24.04/cloud --vm; cloud-init done (/var/lib/pi-agent-ready)
[ ] user agent (1000:1000) with passwordless sudo, /workspace owned by agent, git identity
[ ] with a shared folder: bindfs in the guest, /workspace mounted as the view of /mnt/pi-share
[ ] Nix (multi-user) + devbox installed and pre-warmed as agent
[ ] clean-base snapshot
[ ] restricted TLS client certificate for pi (or accept the root-equivalent unix socket)
[ ] repo's devbox.json + devbox.lock committed
[ ] pi -e ./extension --incus <vm>  →  /incus shows the instance, user, cwd and devbox env
```
