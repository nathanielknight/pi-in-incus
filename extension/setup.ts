/**
 * Host checks and idempotent provisioning of a pi agent VM, over the Incus REST API.
 *
 * Used by the `/incus-setup` slash command and runnable on its own:
 *
 *   node extension/setup.ts check  [--allow DIR,...] [--project pi-agents] [--template pi-template]
 *   node extension/setup.ts create [--allow DIR,...] [--project pi-agents] [--template pi-template]
 *                                  [--pool NAME] [--network pibr0] [--image ubuntu/24.04/cloud]
 *                                  [--cloud-init FILE --ready-marker PATH]   (custom provisioning)
 *
 * The connection comes from the same variables as the extension (PI_INCUS_ENDPOINT, PI_INCUS_TLS_*).
 *
 * `create` makes whatever is missing, and leaves existing objects alone (apart from adding
 * --allow directories to an existing project):
 *   - network  pibr0        NAT bridge for these VMs only, without IPv6 (--network uses an existing one)
 *   - project  pi-agents    restricted; host directories under --allow (default: your home
 *                           directory) may be mounted into VMs; snapshots allowed
 *   - ACL      pi-egress    egress: reject private/link-local/CGNAT ranges, allow DNS, HTTP(S), SSH
 *   - profile  pi-agent     4 CPU, 8 GiB, 40 GiB root, filtered NIC with the ACL, cloud-init.yaml
 *   - VM       pi-template  images:ubuntu/24.04/cloud, provisioned by cloud-init, snapshot
 *                           `clean-base`, then stopped
 * Project VMs are cloned from pi-template/clean-base by the extension (see project-vm.ts) the first
 * time pi runs in a directory.
 *
 * No dependency on pi, so it also works before pi is installed.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { IncusClient, type IncusConnectionOptions, IncusError } from "./incus-client.ts";
import os from "node:os";
import { TEMPLATE_NAME } from "./project-vm.ts";

export interface SetupOptions {
	/** Name of the template VM that project VMs are cloned from. */
	template: string;
	project: string;
	/** Host directories under which project directories may be mounted. Default: the home directory. */
	allow: string[];
	/** Storage pool for the root disk. Default: "default" if it exists, else the first pool. */
	pool?: string;
	network: string;
	image: string;
	imageServer: string;
	cloudInit: string;
	/** File cloud-init touches when provisioning is done. */
	readyMarker: string;
	readyTimeoutMs: number;
	snapshot: string;
	/** The bridge netfilter sysctls, which exist only while br_netfilter is loaded (tests change it). */
	bridgeSysctls: string;
}

export const DEFAULT_CLOUD_INIT = fileURLToPath(new URL("./cloud-init.yaml", import.meta.url));

export const ACL_NAME = "pi-egress";
const ACL_CONFIG = {
	"security.acls": ACL_NAME,
	"security.acls.default.egress.action": "reject",
	"security.acls.default.ingress.action": "reject",
};
/** The bridge setup creates. Any other --network must already exist. */
export const NETWORK_NAME = "pibr0";

export function defaultSetupOptions(overrides: Partial<SetupOptions> = {}): SetupOptions {
	const opts: SetupOptions = {
		template: TEMPLATE_NAME,
		project: "pi-agents",
		allow: [],
		network: NETWORK_NAME,
		image: "ubuntu/24.04/cloud",
		imageServer: "https://images.linuxcontainers.org",
		cloudInit: "",
		readyMarker: "/var/lib/pi-agent-ready",
		readyTimeoutMs: 30 * 60_000,
		snapshot: "clean-base",
		bridgeSysctls: "/proc/sys/net/bridge",
	};
	for (const [k, v] of Object.entries(overrides)) if (v !== undefined) (opts as unknown as Record<string, unknown>)[k] = v;
	if (!opts.cloudInit) opts.cloudInit = fs.readFileSync(DEFAULT_CLOUD_INIT, "utf8");
	if (!opts.allow?.length) opts.allow = [os.homedir()];
	opts.allow = opts.allow.map((d) => path.resolve(d));
	return opts;
}

export const PROFILE_NAME = "pi-agent";
const MIN_VERSION = [6, 0];
const MIN_FREE_BYTES = 50 * 1024 ** 3;
/** API extensions the extension and this setup rely on. */
export const REQUIRED_EXTENSIONS = [
	"instances",
	"projects",
	"network_acl",
	"instance_file_head",
	"container_exec_user_group_cwd",
	"container_exec_signal_handling",
];

// ---------------------------------------------------------------- checks

export type CheckStatus = "ok" | "warn" | "fail" | "info";
export interface Check {
	name: string;
	status: CheckStatus;
	detail: string;
}

interface ServerInfo {
	auth: string;
	api_extensions: string[];
	environment?: { driver?: string; firewall?: string; server_version?: string; kernel_version?: string };
}

const describeConnectError = (e: unknown, endpoint: string): string => {
	const code = (e as NodeJS.ErrnoException).code;
	if (code === "ENOENT" || code === "ECONNREFUSED") {
		return `no Incus daemon at ${endpoint}. Install Incus (>= 6.0 LTS), run \`incus admin init\`, or set PI_INCUS_ENDPOINT.`;
	}
	if (code === "EACCES") {
		return `permission denied on ${endpoint}. Add your user to the incus-admin group (then log in again), or use a TLS endpoint.`;
	}
	return `cannot reach Incus at ${endpoint}: ${(e as Error).message ?? e}`;
};

async function exists(fn: () => Promise<unknown>): Promise<boolean> {
	try {
		await fn();
		return true;
	} catch (e) {
		if (e instanceof IncusError && e.status === 404) return false;
		throw e;
	}
}

const parseVersion = (v: string) => v.split(".").map((n) => Number.parseInt(n, 10) || 0);
const versionAtLeast = (v: string, min: number[]) => {
	const p = parseVersion(v);
	for (let i = 0; i < min.length; i++) {
		if ((p[i] ?? 0) !== min[i]) return (p[i] ?? 0) > (min[i] as number);
	}
	return true;
};
const gib = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(0)} GiB`;

/**
 * Check that the host can run a pi agent VM, and report which setup objects already exist.
 * `ok` is false if any check failed; `pool` is the storage pool `create` would use,
 * and `ipv6` says whether the network has IPv6.
 */
export async function checkHost(
	conn: IncusConnectionOptions,
	opts: SetupOptions,
): Promise<{ ok: boolean; checks: Check[]; pool?: string; ipv6: boolean }> {
	const checks: Check[] = [];
	const add = (name: string, status: CheckStatus, detail: string) => checks.push({ name, status, detail });
	const admin = new IncusClient({ ...conn, project: "default" });
	const proj = new IncusClient({ ...conn, project: opts.project });
	let pool: string | undefined;
	let ipv6 = false;
	try {
		let server: ServerInfo;
		try {
			server = (await admin.json<ServerInfo>("GET", "/1.0")).metadata;
		} catch (e) {
			add("connection", "fail", e instanceof IncusError ? e.message : describeConnectError(e, admin.endpoint));
			return { ok: false, checks, ipv6 };
		}
		if (server.auth !== "trusted") {
			add("connection", "fail", `connected to ${admin.endpoint} but not trusted. Add this client: \`incus config trust add\`.`);
			return { ok: false, checks, ipv6 };
		}
		add("connection", "ok", admin.endpoint);

		const version = server.environment?.server_version ?? "0";
		add("version", versionAtLeast(version, MIN_VERSION) ? "ok" : "fail", `Incus ${version} (need >= ${MIN_VERSION.join(".")})`);

		const missing = REQUIRED_EXTENSIONS.filter((x) => !server.api_extensions?.includes(x));
		add("api extensions", missing.length ? "fail" : "ok", missing.length ? `missing: ${missing.join(", ")}` : "all present");

		const driver = server.environment?.driver ?? "";
		add(
			"virtual machines",
			/qemu/.test(driver) ? "ok" : "fail",
			/qemu/.test(driver)
				? `drivers: ${driver}`
				: `no QEMU driver (drivers: ${driver || "none"}). Needs /dev/kvm and Incus built with VM support.`,
		);

		const firewall = server.environment?.firewall ?? "unknown";
		add(
			"firewall",
			firewall === "nftables" ? "ok" : "fail",
			firewall === "nftables" ? "nftables (network ACLs supported on bridges)" : `${firewall}: bridge network ACLs need nftables`,
		);

		const pools = (await admin.json<{ name: string; driver: string }[]>("GET", "/1.0/storage-pools?recursion=1")).metadata;
		pool = opts.pool ?? (pools.find((p) => p.name === "default") ?? pools[0])?.name;
		const poolInfo = pools.find((p) => p.name === pool);
		if (!poolInfo) {
			add("storage pool", "fail", pools.length ? `pool ${opts.pool} not found` : "no storage pool. Run `incus admin init`.");
		} else {
			try {
				const res = (await admin.json<{ space: { used: number; total: number } }>("GET", `/1.0/storage-pools/${encodeURIComponent(poolInfo.name)}/resources`))
					.metadata;
				const free = res.space.total - res.space.used;
				add(
					"storage pool",
					free < MIN_FREE_BYTES ? "warn" : "ok",
					`${poolInfo.name} (${poolInfo.driver}), ${gib(free)} free${free < MIN_FREE_BYTES ? `; a VM wants ~${gib(MIN_FREE_BYTES)}` : ""}`,
				);
			} catch {
				add("storage pool", "ok", `${poolInfo.name} (${poolInfo.driver}), free space unknown`);
			}
		}

		try {
			const net = (await admin.json<{ managed: boolean; type: string; config?: Record<string, string> }>("GET", `/1.0/networks/${encodeURIComponent(opts.network)}`)).metadata;
			ipv6 = (net.config?.["ipv6.address"] ?? "none") !== "none";
			const good = net.managed && net.type === "bridge";
			add("network", good ? "ok" : "fail", good ? `${opts.network} (managed bridge)` : `${opts.network} is not a managed bridge (${net.type})`);
		} catch (e) {
			if (!(e instanceof IncusError && e.status === 404)) throw e;
			if (opts.network === NETWORK_NAME) add(`network ${NETWORK_NAME}`, "info", "will be created");
			else add("network", "fail", `${opts.network} not found. Create it, or leave out --network to use ${NETWORK_NAME}.`);
		}
		// On a bridge with IPv6 the NIC gets security.ipv6_filtering, and Incus refuses to start it without
		// br_netfilter. A warning, not a
		// failure: it looks at this machine, and a forwarded socket may lead to another one.
		if (ipv6 && !/^https?:/.test(admin.endpoint)) {
			let value: string | undefined;
			try {
				value = fs.readFileSync(path.join(opts.bridgeSysctls, "bridge-nf-call-ip6tables"), "utf8").trim();
			} catch {
				/* module not loaded */
			}
			add(
				"bridge netfilter",
				value === "1" ? "ok" : "warn",
				value === "1"
					? "br_netfilter loaded (needed for IPv6 filtering)"
					: value === undefined
						? "br_netfilter is not loaded, so VMs won't start. Run `sudo modprobe br_netfilter`, and " +
							"`echo br_netfilter | sudo tee /etc/modules-load.d/br_netfilter.conf` to keep it after a reboot."
						: "VMs won't start: run `sudo sysctl net.bridge.bridge-nf-call-ip6tables=1`.",
			);
		}

		const missingDirs = opts.allow.filter((d) => !(fs.existsSync(d) && fs.statSync(d).isDirectory()));
		add(
			"allowed directories",
			missingDirs.length ? "fail" : "ok",
			missingDirs.length
				? `not directories (on the machine running this check): ${missingDirs.join(", ")}`
				: `project directories under ${opts.allow.join(", ")} can be mounted into their VMs`,
		);

		// What already exists. Informational: create skips these.
		const have = async (label: string, fn: () => Promise<unknown>) =>
			add(label, "info", (await exists(fn)) ? "exists, kept as is" : "will be created");
		const projectExists = await exists(() => admin.json("GET", `/1.0/projects/${encodeURIComponent(opts.project)}`));
		add(`project ${opts.project}`, "info", projectExists ? "exists, kept as is" : "will be created");
		await have(`ACL ${ACL_NAME}`, () => admin.json("GET", `/1.0/network-acls/${ACL_NAME}`));
		if (projectExists) {
			await have(`profile ${PROFILE_NAME}`, () => proj.json("GET", `/1.0/profiles/${PROFILE_NAME}`));
			try {
				const inst = await proj.getInstance(opts.template);
				add(
					`template ${opts.template}`,
					inst.type === "virtual-machine" ? "info" : "fail",
					inst.type === "virtual-machine" ? `exists (${inst.status})` : `exists but is a ${inst.type}, not a virtual machine`,
				);
			} catch (e) {
				if (!(e instanceof IncusError && e.status === 404)) throw e;
				add(`template ${opts.template}`, "info", "will be created");
			}
		} else {
			add(`profile ${PROFILE_NAME}`, "info", "will be created");
			add(`template ${opts.template}`, "info", "will be created");
		}
	} catch (e) {
		add("check", "fail", String((e as Error).message ?? e));
	} finally {
		admin.close();
		proj.close();
	}
	return { ok: !checks.some((c) => c.status === "fail"), checks, pool, ipv6 };
}

export function formatChecks(checks: Check[]): string {
	const mark: Record<CheckStatus, string> = { ok: "✓", warn: "!", fail: "✗", info: "·" };
	return checks.map((c) => `${mark[c.status]} ${c.name}: ${c.detail}`).join("\n");
}

// ---------------------------------------------------------------- definitions

export function projectConfig(opts: SetupOptions): Record<string, string> {
	return {
		"features.images": "false",
		"features.profiles": "true",
		"features.storage.volumes": "true",
		"features.networks": "false",
		// One VM per project directory, plus the template. Project-wide CPU/memory/disk limits would
		// count stopped VMs too (Incus sums configured limits), so the per-VM limits live in the profile.
		"limits.instances": "20",
		restricted: "true",
		"restricted.virtual-machines.lowlevel": "block",
		"restricted.containers.privilege": "unprivileged",
		// Pool-backed disks, plus host directories under the allowed roots (the project mounts).
		"restricted.devices.disk": "allow",
		"restricted.devices.disk.paths": opts.allow.join(","),
		"restricted.devices.nic": "managed",
		"restricted.networks.access": opts.network,
		// Restricted projects block snapshots by default; rollback is the point of the VM.
		"restricted.snapshots": "allow",
	};
}

/** Egress: reject the LAN, link-local (cloud metadata) and CGNAT; allow DNS, HTTP(S) and git over SSH. */
export function aclRules() {
	const rule = (r: Record<string, string>) => ({ state: "enabled", ...r });
	return [
		...["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "100.64.0.0/10", "fc00::/7", "fe80::/10"].map((destination) =>
			rule({ action: "reject", destination, description: "no LAN / metadata" }),
		),
		rule({ action: "allow", protocol: "udp", destination_port: "53", description: "DNS" }),
		rule({ action: "allow", protocol: "tcp", destination_port: "53", description: "DNS" }),
		rule({ action: "allow", protocol: "tcp", destination_port: "80,443", description: "HTTP(S)" }),
		rule({ action: "allow", protocol: "tcp", destination_port: "22", description: "git over SSH" }),
	];
	// Incus applies drop > reject > allow, so the range rejects win over the port allows. The bridge's
	// own DHCP/DNS are baseline rules applied before ACLs, so name resolution keeps working.
}

/**
 * A bridge of our own: port isolation doesn't separate a VM from non-isolated instances on a shared
 * bridge, and without IPv6 there is nothing for security.ipv6_filtering (which needs the host-wide
 * br_netfilter module) to protect.
 *
 * It carries the ACL itself. Incus 6.0 looks up a NIC's ACL in the instance's project, so in a project
 * with features.networks=false (ours) a VM with the ACL on its NIC doesn't start.
 */
export function networkDefinition() {
	return {
		name: NETWORK_NAME,
		type: "bridge",
		description: "pi agent VMs",
		config: { "ipv4.address": "auto", "ipv4.nat": "true", "ipv6.address": "none", ...ACL_CONFIG },
	};
}

export function profileDefinition(opts: SetupOptions, pool: string, ipv6: boolean) {
	return {
		name: PROFILE_NAME,
		description: "pi coding agent VM",
		config: {
			"limits.cpu": "4",
			"limits.memory": "8GiB",
			"security.secureboot": "true",
			"snapshots.schedule": "@hourly",
			"snapshots.expiry": "1d",
			"snapshots.pattern": "auto-%d",
			"boot.autostart": "false",
			"cloud-init.user-data": opts.cloudInit,
		},
		devices: {
			root: { type: "disk", pool, path: "/", size: "40GiB" },
			eth0: {
				type: "nic",
				network: opts.network,
				name: "eth0",
				// On a bridge we don't own, only the NIC may carry the ACL (fails closed on Incus 6.0).
				...(opts.network === NETWORK_NAME ? {} : ACL_CONFIG),
				// Untrusted guest: no spoofing, no talking to other instances on the bridge.
				"security.mac_filtering": "true",
				"security.ipv4_filtering": "true",
				...(ipv6 ? { "security.ipv6_filtering": "true" } : {}),
				"security.port_isolation": "true",
			},
		},
	};
}

// ---------------------------------------------------------------- create

export interface SetupResult {
	template: string;
	project: string;
	created: string[];
	kept: string[];
}

/**
 * Run the checks, then create whatever is missing. Throws (with the check report) if a check fails.
 * Progress goes to `log`.
 */
export async function createSandbox(
	conn: IncusConnectionOptions,
	opts: SetupOptions,
	log: (msg: string) => void = () => {},
): Promise<SetupResult> {
	const report = await checkHost(conn, opts);
	if (!report.ok || !report.pool) {
		throw new Error(`host checks failed:\n${formatChecks(report.checks.filter((c) => c.status !== "info"))}`);
	}
	for (const c of report.checks) if (c.status === "warn") log(`warning: ${c.name}: ${c.detail}`);
	const pool = report.pool;
	const admin = new IncusClient({ ...conn, project: "default" });
	const proj = new IncusClient({ ...conn, project: opts.project });
	const result: SetupResult = { template: opts.template, project: opts.project, created: [], kept: [] };
	const done = (what: string, created: boolean) => {
		(created ? result.created : result.kept).push(what);
		log(`${created ? "created" : "exists "} ${what}`);
	};
	const op = async (env: { operation: string }) => {
		if (env.operation) await admin.waitOperation(env.operation);
	};

	try {
		// Project
		const projectPath = `/1.0/projects/${encodeURIComponent(opts.project)}`;
		try {
			await admin.json("GET", projectPath);
			done(`project ${opts.project}`, false);
			await admin.updateProjectConfig(opts.project, (config) => {
				const paths = (config["restricted.devices.disk.paths"] ?? "").split(",").filter(Boolean);
				const add = opts.allow.filter((d) => !paths.includes(d));
				if (config.restricted !== "true" || (config["restricted.devices.disk"] === "allow" && !add.length)) return undefined;
				log(`allowing ${add.join(", ") || "host directories"} as disk sources in project ${opts.project}`);
				return { "restricted.devices.disk": "allow", "restricted.devices.disk.paths": [...paths, ...add].join(",") };
			});
		} catch (e) {
			if (!(e instanceof IncusError && e.status === 404)) throw e;
			await admin.json("POST", "/1.0/projects", {
				name: opts.project,
				description: "Sandboxed VMs for the pi coding agent",
				config: projectConfig(opts),
			});
			done(`project ${opts.project}`, true);
		}

		// Egress ACL (lives in the default project: pi-agents has features.networks=false)
		if (await exists(() => admin.json("GET", `/1.0/network-acls/${ACL_NAME}`))) {
			done(`ACL ${ACL_NAME}`, false);
		} else {
			await admin.json("POST", "/1.0/network-acls", {
				name: ACL_NAME,
				description: "pi agent egress: DNS, HTTP(S), SSH; no private ranges",
				ingress: [],
				egress: aclRules(),
			});
			done(`ACL ${ACL_NAME}`, true);
		}

		// Network (after the ACL it refers to)
		if (opts.network === NETWORK_NAME) {
			const netPath = `/1.0/networks/${NETWORK_NAME}`;
			if (await exists(() => admin.json("GET", netPath))) {
				done(`network ${NETWORK_NAME}`, false);
				const { config } = (await admin.json<{ config?: Record<string, string> }>("GET", netPath)).metadata;
				if (!(config?.["security.acls"] ?? "").split(",").includes(ACL_NAME)) {
					throw new Error(`network ${NETWORK_NAME} does not have the ${ACL_NAME} ACL, so VMs would have open egress. Delete it, or set security.acls=${ACL_NAME}.`);
				}
			} else {
				await admin.json("POST", "/1.0/networks", networkDefinition());
				done(`network ${NETWORK_NAME}`, true);
			}
		}

		// Profile
		if (await exists(() => proj.json("GET", `/1.0/profiles/${PROFILE_NAME}`))) {
			done(`profile ${PROFILE_NAME}`, false);
		} else {
			await proj.json("POST", "/1.0/profiles", profileDefinition(opts, pool, report.ipv6));
			done(`profile ${PROFILE_NAME}`, true);
		}

		// Instance
		const instPath = `/1.0/instances/${encodeURIComponent(opts.template)}`;
		let inst: { status: string; type: string; devices?: Record<string, unknown> } | undefined;
		try {
			inst = (await proj.json<{ status: string; type: string; devices?: Record<string, unknown> }>("GET", instPath)).metadata;
		} catch (e) {
			if (!(e instanceof IncusError && e.status === 404)) throw e;
		}
		if (!inst) {
			log(`creating VM ${opts.template} from ${opts.imageServer} ${opts.image} (the first download takes a while)`);
			await op(
				await proj.json("POST", "/1.0/instances", {
					name: opts.template,
					type: "virtual-machine",
					profiles: [PROFILE_NAME],
					start: false,
					source: { type: "image", alias: opts.image, server: opts.imageServer, protocol: "simplestreams", mode: "pull" },
				}),
			);
			done(`template ${opts.template}`, true);
			inst = { status: "Stopped", type: "virtual-machine" };
		} else {
			done(`template ${opts.template}`, false);
		}

		// A completed baseline is reusable even if a previous setup failed to stop the VM.
		const stopTemplate = async () => {
			if ((await proj.getInstance(opts.template)).status === "Stopped") return;
			log(`stopping ${opts.template}`);
			try {
				await proj.setState(opts.template, "stop", false, 300);
			} catch (e) {
				// Shutdown may complete just after Incus's deadline.
				if ((await proj.getInstance(opts.template)).status === "Stopped") return;
				throw new Error(`Template baseline ${opts.template}/${opts.snapshot} is available, but shutdown failed: ${(e as Error).message}. ` +
					`Inspect the guest and retry: incus --project ${opts.project} stop ${opts.template} --timeout 300. No forced stop was attempted.`);
			}
		};
		if ((await proj.listSnapshots(opts.template)).includes(opts.snapshot)) {
			done(`snapshot ${opts.snapshot}`, false);
			await stopTemplate();
			return result;
		}

		if (inst.status !== "Running") {
			log(`starting ${opts.template}`);
			await proj.setState(opts.template, "start");
		}
		log("waiting for incus-agent");
		await proj.waitForAgent(opts.template, 300_000);

		log(`waiting for cloud-init to finish (${opts.readyMarker}); first boot installs packages, Nix and devbox`);
		const start = Date.now();
		let lastLog = start;
		for (;;) {
			const res = await proj.execCapture(opts.template, ["test", "-e", opts.readyMarker]);
			if (res.exitCode === 0) break;
			// Finished without the marker: waiting longer won't help.
			const state = await proj.execCapture(opts.template, ["cloud-init", "status"]).catch(() => undefined);
			if (
				/^status: (done|error)/m.test(state?.stdout ?? "") &&
				(await proj.execCapture(opts.template, ["test", "-e", opts.readyMarker])).exitCode !== 0
			) {
				throw new Error(
					`cloud-init finished without provisioning ${opts.template}. Incus hands a VM its cloud-init data only on ` +
						"the first start, so if that start failed, delete the template and run setup again: " +
						`incus --project ${opts.project} delete -f ${opts.template}` +
						`\nLog: incus --project ${opts.project} exec ${opts.template} -- tail -50 /var/log/cloud-init-output.log`,
				);
			}
			if (Date.now() - start > opts.readyTimeoutMs) {
				const status = await proj.execCapture(opts.template, ["cloud-init", "status", "--long"]).catch(() => undefined);
				throw new Error(
					`cloud-init did not finish within ${opts.readyTimeoutMs / 60_000} min.` +
						(status ? `\n${(status.stdout + status.stderr).trim()}` : "") +
						`\nInspect with: incus --project ${opts.project} exec ${opts.template} -- cloud-init status --long`,
				);
			}
			if (Date.now() - lastLog >= 30_000) {
				lastLog = Date.now();
				log(`still provisioning (${Math.round((Date.now() - start) / 1000)}s)`);
			}
			await new Promise((r) => setTimeout(r, opts.readyTimeoutMs < 60_000 ? 200 : 5000));
		}

		if ((await proj.listSnapshots(opts.template)).includes(opts.snapshot)) {
			done(`snapshot ${opts.snapshot}`, false);
		} else {
			await proj.createSnapshot(opts.template, opts.snapshot);
			done(`snapshot ${opts.snapshot}`, true);
		}
		// The template only exists to be cloned.
		await stopTemplate();
		return result;
	} finally {
		admin.close();
		proj.close();
	}
}

/** Shell lines that point a later pi session at the result. */
export function usageHint(result: { project: string }): string {
	return [
		`cd <your project> && PI_INCUS_PROJECT=${result.project} pi -e <path-to>/extension`,
		"The first session in a directory clones its own VM from the template (a few seconds plus boot).",
		"Inside pi, /incus-restore clean-base resets that project's VM.",
	].join("\n");
}

/** Connection settings from the same environment variables the extension reads. */
export function connectionFromEnv(env: NodeJS.ProcessEnv = process.env): IncusConnectionOptions {
	return {
		endpoint: env.PI_INCUS_ENDPOINT,
		tlsClientCert: env.PI_INCUS_TLS_CERT,
		tlsClientKey: env.PI_INCUS_TLS_KEY,
		tlsServerCert: env.PI_INCUS_TLS_SERVER_CERT,
	};
}

/** Parse `[check|create] [--allow DIR,...] [--template T] [--project P] ...` (CLI and slash command). */
export function parseSetupArgs(argv: string[]): { command: "check" | "create"; options: Partial<SetupOptions> } {
	const options: Partial<SetupOptions> = {};
	let command: "check" | "create" = "create";
	const flags: Record<string, keyof SetupOptions> = {
		"--template": "template",
		"--project": "project",
		"--allow": "allow",
		"--pool": "pool",
		"--network": "network",
		"--image": "image",
		"--cloud-init": "cloudInit",
		"--ready-marker": "readyMarker",
	};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i] as string;
		const [flag, inline] = a.split("=", 2) as [string, string | undefined];
		if (flags[flag]) {
			const value = inline ?? argv[++i];
			if (!value) throw new Error(`${flag} needs a value`);
			if (flag === "--allow") options.allow = [...(options.allow ?? []), ...value.split(",").filter(Boolean)];
			else (options as Record<string, string>)[flags[flag] as string] = value;
		} else if (a === "check" || a === "create") {
			command = a;
		} else {
			throw new Error(`unknown argument: ${a}`);
		}
	}
	// --cloud-init takes a file; the option holds its contents.
	if (options.cloudInit) options.cloudInit = fs.readFileSync(options.cloudInit, "utf8");
	return { command, options };
}

// ---------------------------------------------------------------- CLI

async function main(argv: string[]): Promise<number> {
	if (argv.includes("-h") || argv.includes("--help") || argv.length === 0) {
		console.log(fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split("*/")[0]?.replace(/^\/\*\*|^ \* ?/gm, "").trim());
		return argv.length === 0 ? 2 : 0;
	}
	const { command, options } = parseSetupArgs(argv);
	const opts = defaultSetupOptions({ project: process.env.PI_INCUS_PROJECT, ...options });
	const conn = connectionFromEnv();
	if (command === "check") {
		const report = await checkHost(conn, opts);
		console.log(formatChecks(report.checks));
		console.log(report.ok ? "\nReady for: node extension/setup.ts create" : "\nFix the ✗ items first.");
		return report.ok ? 0 : 1;
	}
	const result = await createSandbox(conn, opts, (m) => console.log(m));
	console.log(`\nReady. Run pi with the tools inside the VM:\n\n${usageHint(result)}`);
	return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	main(process.argv.slice(2)).then(
		(code) => process.exit(code),
		(e) => {
			console.error(String((e as Error).message ?? e));
			process.exit(1);
		},
	);
}
