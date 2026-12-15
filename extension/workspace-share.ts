/**
 * Shared host folders without root-owned leftovers.
 *
 * The agent has passwordless sudo in the VM. A host folder shared over virtiofs keeps raw uids, so
 * anything created there as guest root (`sudo mkdir`, `sudo npm install`, a root-run build) would
 * show up on the host owned by root, and the host user could no longer edit or delete it.
 * Incus can't remap uids for VM shares (`shift` is containers-only), so the remapping happens in
 * the guest. The share is attached at SHARE_MOUNT, and /workspace is a bindfs view of it that:
 *   - creates every new file and directory as the owner of the shared folder (the host user),
 *     whoever creates it, root included;
 *   - ignores chown/chgrp;
 *   - shows everything as owned by the agent, so the agent can edit and delete it all.
 *
 * Guest root could still unmount the view, or write to SHARE_MOUNT directly. This stops accidental
 * pollution, not a deliberate bypass.
 */

import type { IncusClient } from "./incus-client.ts";

/** Where the Incus disk device mounts the host folder in the guest. */
export const SHARE_MOUNT = "/mnt/pi-share";
/** Where the agent works: a bindfs view of SHARE_MOUNT when a folder is shared. */
export const WORKSPACE = "/workspace";

const SCRIPT = `
raw=$1 view=$2 uid=$3 gid=$4
mountpoint -q "$raw" || { echo none; exit 0; }
if mountpoint -q "$view"; then echo mounted; exit 0; fi
command -v bindfs >/dev/null 2>&1 || { echo "bindfs is not installed in the guest (apt install bindfs)" >&2; exit 4; }
owner=$(stat -c %u "$raw") group=$(stat -c %g "$raw")
mkdir -p "$view"
bindfs -o allow_other,nosuid,nodev --force-user="$uid" --force-group="$gid" \\
  --create-for-user="$owner" --create-for-group="$group" --chown-ignore --chgrp-ignore "$raw" "$view" || exit 5
echo mounted
`;

/**
 * Mount the /workspace view if a host folder is shared and the view isn't mounted yet (after a
 * boot or a snapshot restore). Returns whether a shared folder is in use. Throws if a folder is
 * shared but the view can't be mounted: working on the raw share would recreate the problem, and
 * working on a VM-local /workspace would silently miss the user's files.
 */
export async function ensureWorkspaceView(
	client: IncusClient,
	instance: string,
	agent: { uid: number; gid: number },
	paths: { share: string; view: string } = { share: SHARE_MOUNT, view: WORKSPACE },
): Promise<boolean> {
	const res = await client.execCapture(
		instance,
		["/bin/sh", "-c", SCRIPT, "sh", paths.share, paths.view, String(agent.uid), String(agent.gid)],
		{ environment: { PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" } },
	);
	if (res.exitCode !== 0) {
		throw new Error(`could not mount the ${paths.view} view of the shared folder (${res.exitCode}): ${res.stderr.trim()}`);
	}
	return res.stdout.trim() === "mounted";
}
