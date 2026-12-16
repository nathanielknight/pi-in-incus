/**
 * One VM per project directory, with that directory mounted at the same path in the guest.
 *
 * The first session in a directory clones the template VM's `clean-base` snapshot (a cheap
 * copy-on-write clone on ZFS/btrfs; no cloud-init provisioning wait), attaches the directory as a
 * virtiofs disk at SHARE_MOUNT, and takes the clone's own `clean-base` snapshot. Later sessions
 * reuse it. Inside the guest the agent works in a bindfs view of the share mounted at the host
 * path itself, so paths mean the same thing on both sides, as with stock pi, and files created
 * with sudo still belong to the host user (see workspace-share.ts).
 *
 * No dependency on pi.
 */

import { createHash } from "node:crypto";
import path from "node:path";
import { type IncusClient, IncusError } from "./incus-client.ts";
import { ensureWorkspaceView, SHARE_MOUNT } from "./workspace-share.ts";

export const TEMPLATE_NAME = "pi-template";
export const BASE_SNAPSHOT = "clean-base";
/** Instance config key recording which host directory a VM belongs to. */
export const PROJECT_DIR_KEY = "user.pi.project-dir";
/** Disk device name for the project directory. */
export const PROJECT_DEVICE = "project";

/**
 * Stable VM name for a project directory: `pi-<basename>-<hash>`. Incus names allow letters,
 * digits and hyphens, at most 63 characters, starting with a letter and not ending with a hyphen.
 */
export function projectVmName(dir: string): string {
	const hash = createHash("sha256").update(path.resolve(dir)).digest("hex").slice(0, 8);
	const slug =
		path
			.basename(path.resolve(dir))
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 40)
			.replace(/-+$/, "") || "root";
	return `pi-${slug}-${hash}`;
}

/**
 * Directories that can't be mounted at the same path in the guest without hiding the guest's own
 * files. Host directories under these must be worked on another way.
 */
const SYSTEM_PREFIXES = ["/bin", "/boot", "/dev", "/etc", "/lib", "/lib32", "/lib64", "/nix", "/proc", "/root", "/run", "/sbin", "/snap", "/sys", "/usr", "/var"];

export function checkProjectDir(dir: string, guestHome: string): void {
	const p = path.resolve(dir);
	const under = (prefix: string) => p === prefix || p.startsWith(`${prefix}/`);
	const clash = [...SYSTEM_PREFIXES, guestHome, SHARE_MOUNT].find(under);
	if (p === "/" || path.dirname(p) === "/" || clash) {
		throw new Error(
			`${p} can't be mounted at the same path in the VM (it would cover the guest's ${clash ?? "top-level directories"}). Start pi in a project directory.`,
		);
	}
}

interface InstanceInfo {
	status: string;
	type: string;
	config?: Record<string, string>;
	devices?: Record<string, Record<string, string>>;
}

export interface ProjectVmOptions {
	/** Host directory of the project (pi's cwd); mounted at the same path in the guest. */
	dir: string;
	/** VM name. Default: projectVmName(dir). */
	name?: string;
	template?: string;
	agent: { uid: number; gid: number; home: string };
	autostart?: boolean;
	/** Where the share device is mounted in the guest. Default SHARE_MOUNT (tests change it). */
	shareMount?: string;
	/**
	 * Add `dir` to the project's allowed disk paths if it isn't covered yet (default true). Starting
	 * pi in a directory is the request to share it; this only works for clients that may edit the
	 * project, so a restricted TLS certificate stays confined to the roots the admin allowed.
	 */
	allowDir?: boolean;
	log?: (msg: string) => void;
}

export interface ProjectVm {
	name: string;
	type: string;
	created: boolean;
	/** Whether `dir` was just added to the project's allowed disk paths. */
	allowed: boolean;
}

/** Find or clone the project's VM, attach the directory, start it and mount the view. */
export async function ensureProjectVm(client: IncusClient, opts: ProjectVmOptions): Promise<ProjectVm> {
	const dir = path.resolve(opts.dir);
	checkProjectDir(dir, opts.agent.home);
	const name = opts.name ?? projectVmName(dir);
	const template = opts.template ?? TEMPLATE_NAME;
	const shareMount = opts.shareMount ?? SHARE_MOUNT;
	const log = opts.log ?? (() => {});
	const instPath = `/1.0/instances/${encodeURIComponent(name)}`;
	const device = { type: "disk", source: dir, path: shareMount };

	const allowed = opts.allowDir !== false && (await allowProjectDir(client, dir, log));

	let inst: InstanceInfo | undefined;
	try {
		inst = (await client.json<InstanceInfo>("GET", instPath)).metadata;
	} catch (e) {
		if (!(e instanceof IncusError && e.status === 404)) throw e;
	}

	let created = false;
	if (!inst) {
		try {
			await client.json("GET", `/1.0/instances/${encodeURIComponent(template)}/snapshots/${BASE_SNAPSHOT}`);
		} catch (e) {
			if (e instanceof IncusError && e.status === 404) {
				throw new Error(`no template VM "${template}" with a ${BASE_SNAPSHOT} snapshot in project ${client.project}. Run /incus-setup first.`);
			}
			throw e;
		}
		log(`creating VM ${name} for ${dir} (clone of ${template}/${BASE_SNAPSHOT})`);
		const env = await client
			.json("POST", "/1.0/instances", {
				name,
				type: "virtual-machine",
				source: { type: "copy", source: `${template}/${BASE_SNAPSHOT}` },
				config: { [PROJECT_DIR_KEY]: dir },
				devices: { [PROJECT_DEVICE]: device },
			})
			.catch((e: unknown) => {
				throw explainDiskError(e, dir);
			});
		if (env.operation) await client.waitOperation(env.operation);
		inst = { status: "Stopped", type: "virtual-machine", config: { [PROJECT_DIR_KEY]: dir }, devices: { [PROJECT_DEVICE]: device } };
		created = true;
	} else {
		const owner = inst.config?.[PROJECT_DIR_KEY];
		if (owner && owner !== dir) {
			throw new Error(`VM ${name} belongs to ${owner}, not ${dir}. Pick another name, or delete it.`);
		}
		const current = inst.devices?.[PROJECT_DEVICE];
		if (!owner || current?.source !== dir || current?.path !== shareMount) {
			log(`attaching ${dir} to ${name}`);
			const env = await client
				.json("PATCH", instPath, {
					config: { [PROJECT_DIR_KEY]: dir },
					devices: { ...(inst.devices ?? {}), [PROJECT_DEVICE]: device },
				})
				.catch((e: unknown) => {
					throw explainDiskError(e, dir);
				});
			if (env.operation) await client.waitOperation(env.operation);
		}
	}

	if (inst.status !== "Running") {
		if (opts.autostart === false) throw new Error(`VM ${name} is ${inst.status} (autostart disabled)`);
		log(`starting ${name}`);
		await client.setState(name, "start");
	}
	log("waiting for incus-agent");
	await client.waitForAgent(name, created ? 300_000 : 120_000);

	if (created) {
		// A clone gets a new cloud-init instance id, so cloud-init re-runs its per-instance steps
		// (all idempotent in cloud-init.yaml). Let it finish before the agent uses apt or the
		// network, then snapshot the clone's pristine state.
		log("waiting for cloud-init on the new VM");
		await client.execCapture(name, ["cloud-init", "status", "--wait"]).catch(() => undefined);
		await client.createSnapshot(name, BASE_SNAPSHOT);
	}

	const mounted = await ensureWorkspaceView(client, name, opts.agent, { share: shareMount, view: dir });
	if (!mounted) {
		throw new Error(`${dir} is not mounted in VM ${name} (nothing at ${shareMount}). Check the "${PROJECT_DEVICE}" disk device.`);
	}
	return { name, type: inst.type, created, allowed };
}

/** Directories under which `restricted.devices.disk.paths` lets disks be mounted. */
function coveredBy(roots: string[], dir: string): boolean {
	return roots.some((r) => {
		const root = r.replace(/\/+$/, "") || "/";
		return root === "/" || dir === root || dir.startsWith(`${root}/`);
	});
}

/**
 * If the Incus project restricts host disks to some roots and `dir` isn't under any of them, add
 * `dir` itself (not its parent). Best effort: a client that can't read or edit the project (a
 * restricted certificate) leaves it unchanged, and Incus's refusal is explained later.
 */
export async function allowProjectDir(client: IncusClient, dir: string, log: (msg: string) => void = () => {}): Promise<boolean> {
	const projectPath = `/1.0/projects/${encodeURIComponent(client.project)}`;
	let config: Record<string, string>;
	try {
		config = (await client.json<{ config?: Record<string, string> }>("GET", projectPath)).metadata.config ?? {};
	} catch {
		return false;
	}
	// Only widen an existing allow-list. "managed"/"block" (or an unrestricted project) are left alone.
	if (config.restricted !== "true" || config["restricted.devices.disk"] !== "allow") return false;
	const roots = (config["restricted.devices.disk.paths"] ?? "").split(",").filter(Boolean);
	if (roots.length === 0 || coveredBy(roots, dir)) return false;
	try {
		await client.json("PATCH", projectPath, { config: { "restricted.devices.disk.paths": [...roots, dir].join(",") } });
	} catch {
		return false;
	}
	log(`allowed ${dir} as a disk source in project ${client.project}`);
	return true;
}

function explainDiskError(e: unknown, dir: string): unknown {
	if (e instanceof IncusError && /disk|path|restrict/i.test(e.message)) {
		return new Error(
			`Incus refused to share ${dir}: ${e.message}. pi adds the directory it starts in to the project's allowed paths when its ` +
				`credentials may edit the project; these can't (a restricted certificate?). Ask the Incus admin to allow it: ` +
				`/incus-setup --allow <dir> (or node extension/setup.ts create --allow <dir>).`,
		);
	}
	return e;
}
