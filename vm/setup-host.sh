#!/bin/sh
# Create an isolated Incus project + profile + VM for the pi agent.
#
#   ./setup-host.sh [instance-name] [host-project-dir]
#
# With host-project-dir, that directory is shared into the VM at /workspace (convenient, but the
# agent can then modify host files in it). Without it, /workspace lives only in the VM (clone your
# repo inside; strongest isolation).
#
# Requires: incus >= 6.0 with KVM (`incus info | grep -i virtual-machines`), run as a member of
# incus-admin. Idempotent-ish: re-running skips objects that already exist.
set -eu

NAME=${1:-pi-sandbox}
SHARE=${2:-}
PROJECT=${PI_INCUS_PROJECT:-pi-agents}
HERE=$(cd "$(dirname "$0")" && pwd)

have() { incus "$@" >/dev/null 2>&1; }

# ---------------------------------------------------------------- project (blast-radius limits)
if ! have project show "$PROJECT"; then
	incus project create "$PROJECT" \
		-c features.images=false \
		-c features.profiles=true \
		-c features.storage.volumes=true \
		-c features.networks=false \
		-c limits.instances=4 \
		-c limits.cpu=8 \
		-c limits.memory=16GiB \
		-c limits.disk=200GiB \
		-c restricted=true \
		-c restricted.virtual-machines.lowlevel=block \
		-c restricted.containers.privilege=unprivileged \
		-c restricted.devices.disk=managed \
		-c restricted.devices.nic=managed \
		-c restricted.networks.access=incusbr0 \
		-c restricted.snapshots=allow
	# Snapshots are blocked by default in restricted projects (restricted.snapshots=block); allowed above.
	# A host-path share needs disk devices allowed, limited to that one path.
	if [ -n "$SHARE" ]; then
		incus project set "$PROJECT" restricted.devices.disk=allow
		incus project set "$PROJECT" restricted.devices.disk.paths="$SHARE"
	fi
fi

# ---------------------------------------------------------------- egress ACL
# Allow DNS + HTTP(S) out, reject everything else, including the LAN and cloud metadata.
if ! have network acl show pi-egress; then
	incus network acl create pi-egress
	for net in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16 100.64.0.0/10; do
		incus network acl rule add pi-egress egress action=reject destination="$net"
	done
	incus network acl rule add pi-egress egress action=allow protocol=udp destination_port=53
	incus network acl rule add pi-egress egress action=allow protocol=tcp destination_port=53
	incus network acl rule add pi-egress egress action=allow protocol=tcp destination_port=80,443
	incus network acl rule add pi-egress egress action=allow protocol=tcp destination_port=22   # git over ssh
fi
# Incus orders rules drop > reject > allow, so the private-range rejects win over the port allows.
# The bridge's own DHCP/DNS (dnsmasq on incusbr0) is a "baseline service" rule applied before ACLs,
# so the guest can still resolve names through it.

# ---------------------------------------------------------------- profile
incus --project "$PROJECT" profile show pi-agent >/dev/null 2>&1 || incus --project "$PROJECT" profile create pi-agent
incus --project "$PROJECT" profile edit pi-agent <<EOF
description: pi coding agent VM
config:
  limits.cpu: "4"
  limits.memory: 8GiB
  security.secureboot: "true"
  snapshots.schedule: "@hourly"
  snapshots.expiry: 1d
  snapshots.pattern: auto-%d
  boot.autostart: "false"
devices:
  root:
    type: disk
    pool: default
    path: /
    size: 40GiB
  eth0:
    type: nic
    network: incusbr0
    name: eth0
    security.acls: pi-egress
    security.acls.default.egress.action: reject
    security.acls.default.ingress.action: reject
    # Untrusted guest: no spoofing, no talking to other instances on the bridge.
    security.mac_filtering: "true"
    security.ipv4_filtering: "true"
    security.ipv6_filtering: "true"
    security.port_isolation: "true"
EOF
incus --project "$PROJECT" profile set pi-agent cloud-init.user-data - < "$HERE/cloud-init.yaml"

# ---------------------------------------------------------------- instance
if ! incus --project "$PROJECT" info "$NAME" >/dev/null 2>&1; then
	incus --project "$PROJECT" launch images:ubuntu/24.04/cloud "$NAME" --vm --profile pi-agent
fi

if [ -n "$SHARE" ]; then
	# virtiofs share; files keep host uids, so the host user should be uid 1000 or adjust PI_INCUS_UID.
	incus --project "$PROJECT" config device add "$NAME" workspace disk source="$SHARE" path=/workspace 2>/dev/null || true
fi

echo "Waiting for incus-agent and cloud-init (first boot installs Nix + devbox; a few minutes)..."
i=0
until incus --project "$PROJECT" exec "$NAME" -- test -e /var/lib/pi-agent-ready 2>/dev/null; do
	i=$((i + 1))
	[ "$i" -gt 180 ] && { echo "timed out; check: incus --project $PROJECT exec $NAME -- cloud-init status --long" >&2; exit 1; }
	sleep 5
done

incus --project "$PROJECT" snapshot create "$NAME" clean-base 2>/dev/null || true

cat <<EOF

Ready. Run pi with the tools inside the VM:

  PI_INCUS_PROJECT=$PROJECT pi -e $(cd "$HERE/.." && pwd)/extension --incus $NAME

Restore the pristine VM at any time:  incus --project $PROJECT snapshot restore $NAME clean-base
For a remote/less-privileged connection, see REQUIREMENTS.md §3 (restricted TLS client certificate).
EOF
