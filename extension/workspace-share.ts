/**
 * The project directory inside the VM, without root-owned leftovers on the host.
 *
 * The agent has passwordless sudo in the VM. A host folder shared over virtiofs keeps raw uids, so
 * anything created there as guest root (`sudo mkdir`, `sudo npm install`, a root-run build) would
 * show up on the host owned by root, and the host user could no longer edit or delete it.
 * Incus can't remap uids for VM shares (`shift` is containers-only), so the remapping happens in
 * the guest. The share is attached at SHARE_MOUNT, and the agent works in a bindfs view of it,
 * mounted at the project's host path (so paths match the host, as in stock pi), that:
 *   - creates every new file and directory as the owner of the shared folder (the host user),
 *     whoever creates it, root included;
 *   - ignores chown/chgrp;
 *   - shows everything as owned by the agent, so the agent can edit and delete it all.
 *
 * Guest root could still unmount the view, or write to SHARE_MOUNT directly. This stops accidental
 * pollution, not a deliberate bypass.
 */

import type { IncusClient } from "./incus-client.ts";

/** Where the Incus disk device mounts the project directory in the guest. */
export const SHARE_MOUNT = "/mnt/pi-share";

const SCRIPT = `
raw=$1 view=$2 uid=$3 gid=$4
mountpoint -q "$raw" || { echo none; exit 0; }
if mountpoint -q "$view"; then echo mounted; exit 0; fi
command -v bindfs >/dev/null 2>&1 || { echo "bindfs is not installed in the guest (apt install bindfs)" >&2; exit 4; }
owner=$(stat -c %u "$raw") group=$(stat -c %g "$raw")
mkdir -p "$view" 2>/dev/null; [ -d "$view" ] || { echo "$view is not a directory" >&2; exit 5; }
view() {
  bindfs -o "allow_other,nosuid,nodev$1" --force-user="$uid" --force-group="$gid" \\
    --create-for-user="$owner" --create-for-group="$group" --chown-ignore --chgrp-ignore "$raw" "$view"
}
# FUSE 2 refuses a non-empty mount point unless told "nonempty"; FUSE 3 allows it and rejects that option.
err=$(view "" 2>&1) || { case "$err" in *nonempty*) view ",nonempty" || exit 5 ;; *) echo "$err" >&2; exit 5 ;; esac; }
echo mounted
`;

/**
 * Mount the view of `paths.share` at `paths.view` if the share is mounted and the view isn't yet
 * (after a boot or a snapshot restore). Returns false if nothing is mounted at `paths.share`.
 * Throws if the view can't be mounted: working on the raw share would recreate the root-owned
 * files problem.
 */
export async function ensureWorkspaceView(
	client: IncusClient,
	instance: string,
	agent: { uid: number; gid: number },
	paths: { share: string; view: string },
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
