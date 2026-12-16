# pi-in-incus

A [pi](https://github.com/earendil-works/pi) extension that runs the agent's `read`, `write`,
`edit` and `bash` tools **inside an Incus VM** instead of on your machine.

pi works as it always does: start it in a project and the agent edits that project. Each
project directory gets its own VM, cloned from a template on the first session there, with the
directory mounted at the **same path** inside it. Every command the agent runs, and every file it
touches, goes through that VM as a user with passwordless sudo. Nothing outside the project
directory is visible to it, egress to private networks is blocked, and the VM can be reset to a
clean snapshot at any time.

It uses the Incus REST API directly, so it needs no `incus` CLI and works with a local socket or a
remote HTTPS endpoint. If anything isn't set up, the tools **refuse to run** rather than fall back
to the host.

## Requirements

- A Linux host with **KVM** (`/dev/kvm`) and **Incus ≥ 6.0** with VM support, nftables, a storage
  pool (about 50 GiB free). `incus admin init` with the defaults gives you these.
- Your user in the `incus-admin` group, or an HTTPS endpoint that trusts your client certificate.
- **Node.js ≥ 22.19** and **pi ≥ 1.10** (`npm install -g @earendil-works/pi-coding-agent`).
- Network access to GitHub, the npm registry and the Incus image server. The template VM also
  downloads Ubuntu packages, Nix and devbox the first time it is built.

## Install

```sh
pi install git:github.com/nathanielknight/pi-in-incus
```

This clones the repository into `~/.pi/agent/git/github.com/nathanielknight/pi-in-incus`,
installs its one dependency (`ws`), and enables the extension for every pi session. Use
`pi install -l …` to enable it for the current project only, or try it out for one session with
`pi -e git:github.com/nathanielknight/pi-in-incus`. Pin a version with `…/pi-in-incus@<tag or commit>`;
`pi update --extensions` updates an unpinned install, and `pi remove git:github.com/nathanielknight/pi-in-incus`
uninstalls it.

## Set up the host (once)

Start pi anywhere and run:

```
/incus-setup check          # read-only: what's there, what's missing, how to fix it
/incus-setup                # create what's missing, then connect this session
/incus-setup --allow ~/code # let VMs mount directories under ~/code (default: your home)
```

`/incus-setup` checks the host, lists what it will create and asks before creating it:

- the Incus project `pi-agents` (restricted, at most 20 VMs, disks only from the allowed directories;
  starting pi in a directory outside them adds that directory, see below);
- the network ACL `pi-egress` (blocks private, link-local and metadata ranges; allows DNS, HTTP(S), SSH);
- the network `pibr0` (a NAT bridge for these VMs only, IPv4 only, with that ACL);
- the profile `pi-agent` (4 CPU, 8 GiB RAM, 40 GiB disk, filtered NIC, hourly snapshots);
- the template VM `pi-template` (Ubuntu 24.04, provisioned by [cloud-init](extension/cloud-init.yaml)
  with an `agent` user, bindfs, Nix and devbox), snapshotted as `clean-base` and then stopped.

VMs have no IPv6. To use an existing bridge instead, pass `--network NAME`; the ACL then goes on each
VM's NIC, which needs Incus 6.0.6 or later, and if that bridge has IPv6 the host also needs the
`br_netfilter` module.

Building the template takes a couple of minutes. Running it again is safe: it only
creates what is missing.

The same setup is available from a shell, which is handy for provisioning a host before pi is
configured or from a script:

```sh
cd ~/.pi/agent/git/github.com/nathanielknight/pi-in-incus
node extension/setup.ts check
node extension/setup.ts create --allow ~/code
node extension/setup.ts --help        # all options: --pool, --network, --image, --cloud-init, …
```

## Use

```sh
cd ~/code/myproject
pi
```

If the directory isn't under one of the allowed roots, pi adds the directory itself (not its
parent) to the project's allowed paths: starting pi there is the request to share it. That needs
credentials that may edit the project, such as the `incus-admin` socket. A restricted TLS
certificate can't, so with one, only the roots an admin allowed can be mounted. Set
`PI_INCUS_AUTO_ALLOW=0` to turn this off.

The first session in a directory takes under a minute longer while it clones the template and boots
the project's VM (`pi-<dirname>-<hash>`); later sessions reuse it. pi never stops these VMs; stop
or delete them with `incus --project pi-agents stop|delete <name>`.

Commands inside pi:

| Command | |
|---|---|
| `/incus` | Show the VM this session uses and its state |
| `/incus-snapshot [name]` | Snapshot this project's VM |
| `/incus-restore [name]` | Restore a snapshot (no name lists them; `clean-base` is the state the VM was cloned in) |
| `/devbox-refresh` | Reload the environment after editing `devbox.json` |
| `/incus-setup [check]` | Check or set up the host (above) |

If the project has a `devbox.json`, its packages are installed in the VM and its environment is
used for every command (see [vm/devbox.json](vm/devbox.json) for an example).

Your files stay yours: the project is mounted through a bindfs view, so anything the agent creates,
even with `sudo`, is owned on the host by the directory's owner. The directory is live, as with
stock pi, so use git to undo changes; VM snapshots don't cover it.

## Configuration

Environment variables:

| Variable | Default | |
|---|---|---|
| `PI_INCUS_ENDPOINT` | `$INCUS_SOCKET` or `/var/lib/incus/unix.socket` | Unix socket path or `https://host:8443` |
| `PI_INCUS_TLS_CERT`, `_KEY`, `_SERVER_CERT` | | Client certificate, key and pinned server certificate, for HTTPS |
| `PI_INCUS_PROJECT` | `pi-agents` | Incus project |
| `PI_INCUS_TEMPLATE` | `pi-template` | VM that project VMs are cloned from |
| `PI_INCUS_USER`, `_UID`, `_GID`, `_HOME` | `agent`, 1000, 1000, `/home/agent` | Guest account for commands |
| `PI_INCUS_AUTOSTART` | `1` | Start a stopped VM |
| `PI_INCUS_AUTO_ALLOW` | `1` | Add the project directory to the Incus project's allowed disk paths if it isn't covered |
| `PI_INCUS_SNAPSHOT_ON_START` | `0` | Snapshot the VM at the start of each session |
| `PI_INCUS_DEVBOX` | `auto` | `off` to ignore `devbox.json` |
| `PI_INCUS_ENV` | | Extra guest environment, `K=V,K2=V2` |

To change what every VM gets, edit `extension/cloud-init.yaml` in a clone (or pass
`--cloud-init FILE --ready-marker PATH` to setup), rebuild the template, and delete the project
VMs you want re-cloned.

## Status and limitations

This is experimental. It is tested against a mock incusd and, with
[test/real-incus.test.ts](test/real-incus.test.ts), against real VMs on Incus 6.0.4 (Debian 13).
Known gaps:

- On Incus 6.0.4, `/incus-restore` works **once per VM**; after that Incus refuses (a bug with
  restricted projects). Delete the VM to get a fresh clone.
- `grep`, `find` and `ls` (off by default in pi) still run on the host if you enable them.
- Every file operation is an HTTP round trip to the VM: fine on a local socket, slower over WAN.
- The egress ACL is the same for every project VM.
- The bindfs view prevents accidents, not a deliberate guest root.

[docs/design.md](docs/design.md) has the full design and investigation report, including how each
tool maps to the Incus API and how this relates to pi's code mode.
[docs/REQUIREMENTS.md](docs/REQUIREMENTS.md) details the host, VM, network and security
requirements, and [docs/notes.md](docs/notes.md) has the lab notes.

## Development

```sh
git clone https://github.com/nathanielknight/pi-in-incus && cd pi-in-incus
npm install                 # includes pi itself as a dev dependency
sudo apt install bindfs     # for the mount tests (they're skipped without it)
sudo npm test               # without root, the tests that need it are skipped
npm run typecheck

# Against a real VM, after setup. DIR must be under an --allow directory; its VM is left running.
PI_INCUS_REAL_DIR=DIR node --test test/real-incus.test.ts
```

To load a working copy instead of the installed package: `pi -e ./path/to/pi-in-incus`.

The end-to-end tests run a full pi session with a scripted model inside pi's own test harness, so
they need a built pi checkout:

```sh
git clone --depth 1 https://github.com/earendil-works/pi ../pi && (cd ../pi && npm ci && npm run build)
sudo PI_MONO=$PWD/../pi ./test/run-e2e.sh
```
