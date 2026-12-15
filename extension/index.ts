/**
 * pi-incus: run pi's four core tools (read, write, edit, bash) inside an Incus VM.
 *
 * The tools keep their names, schemas, prompts and TUI renderers; only their backends
 * (pi's pluggable *Operations) are swapped for implementations that call the Incus REST API.
 * Nothing the model does touches the host filesystem or spawns host processes.
 *
 * Usage:
 *   pi -e /path/to/pi-incus-tools/extension --incus pi-sandbox
 *   PI_INCUS_INSTANCE=pi-sandbox pi -e /path/to/pi-incus-tools/extension
 *
 * Configuration (flag > environment variable > default):
 *   --incus / PI_INCUS_INSTANCE        instance name                      (required)
 *   PI_INCUS_ENDPOINT                  unix socket path or https://host:8443
 *                                      (default $INCUS_SOCKET or /var/lib/incus/unix.socket)
 *   PI_INCUS_PROJECT                   Incus project                      (default "default")
 *   PI_INCUS_TLS_CERT / _KEY / _SERVER_CERT   client cert, key, pinned server cert (https only)
 *   PI_INCUS_WORKDIR                   working directory in the guest     (default /workspace)
 *   PI_INCUS_USER / _UID / _GID / _HOME  guest account for commands/files  (default agent/1000/1000/home/agent)
 *   PI_INCUS_AUTOSTART                 start a stopped instance           (default 1)
 *   PI_INCUS_SNAPSHOT_ON_START         take a "pi-<timestamp>" snapshot   (default 0)
 *   PI_INCUS_DEVBOX                    auto | off: load devbox env when devbox.json exists (default auto)
 *   PI_INCUS_ENV                       extra guest env, "K=V,K2=V2"
 *   PI_INCUS_BACKEND                   rest | pi-env                       (default rest)
 *                                      pi-env: deploy pi's own daemon (packages/env) into the guest and
 *                                      run every operation over one long-lived Incus exec (see pi-env-incus.ts)
 *   PI_INCUS_PI_ENV_DAEMON             local pi-env binary to deploy       (default: the one @earendil-works/pi-env ships)
 *
 * The other built-in tools (grep/find/ls) are not active by default in pi; if enabled they still
 * run on the host. They can be routed the same way (see the upstream gondolin example).
 */

import { createHash } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createBashTool, createEditTool, createReadTool, createWriteTool } from "@earendil-works/pi-coding-agent";
import { IncusClient } from "./incus-client.ts";
import {
	baseEnvironment,
	createIncusBashOps,
	createIncusEditOps,
	createIncusReadOps,
	createIncusWriteOps,
	type IncusTarget,
	toGuestPath,
} from "./incus-ops.ts";

const STATUS_KEY = "incus";

function parseEnvList(value: string | undefined): Record<string, string> {
	const out: Record<string, string> = {};
	for (const pair of (value ?? "").split(",")) {
		const i = pair.indexOf("=");
		if (i > 0) out[pair.slice(0, i).trim()] = pair.slice(i + 1);
	}
	return out;
}

const truthy = (v: string | undefined, dflt: boolean) => (v === undefined || v === "" ? dflt : /^(1|true|yes|on)$/i.test(v));

/** Status line text; ctx.ui.theme throws without an interactive UI (print/RPC mode, SDK). */
function setStatus(ctx: ExtensionContext | undefined, text: string | undefined, color: "accent" | "error" = "accent"): void {
	if (!ctx?.hasUI) return;
	try {
		ctx.ui.setStatus(STATUS_KEY, text === undefined ? undefined : ctx.ui.theme.fg(color, text));
	} catch {
		/* no theme */
	}
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export default function (pi: ExtensionAPI) {
	pi.registerFlag("incus", { description: "Incus instance to run read/write/edit/bash in", type: "string" });

	// Host directory pi runs in; replaced by the session's cwd once a session starts.
	let hostCwd = process.cwd();
	// Built-in tools, used as templates (name, schema, prompt snippets, renderers).
	const templates = {
		read: createReadTool(hostCwd),
		write: createWriteTool(hostCwd),
		edit: createEditTool(hostCwd),
		bash: createBashTool(hostCwd),
	};

	let target: IncusTarget | undefined;
	type ToolOps = {
		read: ReturnType<typeof createIncusReadOps>;
		write: ReturnType<typeof createIncusWriteOps>;
		edit: ReturnType<typeof createIncusEditOps>;
		bash: ReturnType<typeof createIncusBashOps>;
	};
	/** Operations of the active backend; REST ones unless PI_INCUS_BACKEND=pi-env. */
	let backend: { ops: ToolOps; name: string; close: () => Promise<void> } | undefined;
	const ops = (t: IncusTarget): ToolOps =>
		backend?.ops ?? {
			read: createIncusReadOps(t),
			write: createIncusWriteOps(t),
			edit: createIncusEditOps(t),
			bash: createIncusBashOps(t),
		};

	/** Deploy pi-env into the guest and connect to it over the Incus exec API. Loaded only when asked for. */
	async function connectPiEnv(t: IncusTarget): Promise<NonNullable<typeof backend>> {
		const piEnv = await import("@earendil-works/pi-env");
		const { createEnvOps, deployPiEnv, incusTransport } = await import("./pi-env-incus.ts");
		const binaryFor = (arch: string) =>
			process.env.PI_INCUS_PI_ENV_DAEMON ||
			piEnv.packagedDaemon({ platform: "linux", arch: arch === "aarch64" ? "arm64" : "x64" });
		// Check (and if needed redo) the deploy at every daemon start, like pi-env's own ssh connector: after
		// a lost connection, e.g. an /incus-restore to a snapshot older than the deploy, the binary may be gone.
		const deploy = () => deployPiEnv(t.client, t.instance, binaryFor, t);
		await deploy(); // fail early, at session start
		const account = { uid: t.uid, gid: t.gid, home: t.home, environment: baseEnvironment(t) };
		const connection = new piEnv.Connection({ transport: incusTransport(t.client, t.instance, deploy, account) });
		const env = new piEnv.RemoteExecutionEnv({ connection, id: `pi-incus:${t.instance}`, cwd: t.guestCwd });
		const envOps = createEnvOps(env, {
			toGuest: (p) => toGuestPath(t, p),
			forwardEnv: (k) => /^PI_(SESSION_ID|SESSION_FILE|PROVIDER|MODEL|REASONING_LEVEL)$/.test(k),
		});
		return { ops: envOps, name: "pi-env", close: () => connection.close() };
	}
	let ready: Promise<IncusTarget> | undefined;
	let devboxEnvFile: string | undefined; // guest path of cached `devbox shellenv` output
	let devboxRefresh: Promise<void> | undefined;
	let instanceType = "instance"; // "virtual-machine" or "container"

	function config(): Omit<IncusTarget, "client" | "shell"> & { endpoint?: string; project?: string } {
		const env = process.env;
		const instance = (pi.getFlag("incus") as string | undefined) || env.PI_INCUS_INSTANCE;
		if (!instance) {
			throw new Error("pi-incus: no instance configured. Pass --incus <name> or set PI_INCUS_INSTANCE.");
		}
		const user = env.PI_INCUS_USER || "agent";
		return {
			instance,
			endpoint: env.PI_INCUS_ENDPOINT,
			project: env.PI_INCUS_PROJECT,
			guestCwd: env.PI_INCUS_WORKDIR || "/workspace",
			hostCwd,
			user,
			uid: Number(env.PI_INCUS_UID ?? 1000),
			gid: Number(env.PI_INCUS_GID ?? 1000),
			home: env.PI_INCUS_HOME || (user === "root" ? "/root" : `/home/${user}`),
			environment: parseEnvList(env.PI_INCUS_ENV),
		};
	}

	/** Wait until incus-agent in the VM answers exec (a VM is "Running" well before that). */
	async function waitForAgent(client: IncusClient, instance: string, timeoutMs = 120_000): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		let lastError: unknown;
		while (Date.now() < deadline) {
			try {
				if ((await client.execCapture(instance, ["/bin/true"])).exitCode === 0) return;
			} catch (e) {
				lastError = e;
			}
			await sleep(1000);
		}
		throw new Error(`pi-incus: incus-agent in ${instance} did not answer: ${String(lastError)}`);
	}

	async function connect(ctx?: ExtensionContext): Promise<IncusTarget> {
		if (ctx?.cwd) hostCwd = ctx.cwd;
		const cfg = config();
		const client = new IncusClient({
			endpoint: cfg.endpoint,
			project: cfg.project,
			tlsClientCert: process.env.PI_INCUS_TLS_CERT,
			tlsClientKey: process.env.PI_INCUS_TLS_KEY,
			tlsServerCert: process.env.PI_INCUS_TLS_SERVER_CERT,
		});
		const status = (s: string) => setStatus(ctx, `Incus: ${s}`);

		status(`connecting to ${cfg.instance}`);
		const inst = await client.getInstance(cfg.instance);
		if (inst.status !== "Running") {
			if (!truthy(process.env.PI_INCUS_AUTOSTART, true)) {
				throw new Error(`pi-incus: instance ${cfg.instance} is ${inst.status} (autostart disabled)`);
			}
			status(`starting ${cfg.instance}`);
			await client.setState(cfg.instance, "start");
		}
		await waitForAgent(client, cfg.instance);

		if (truthy(process.env.PI_INCUS_SNAPSHOT_ON_START, false)) {
			const snap = `pi-${new Date().toISOString().replace(/[:.]/g, "-")}`;
			status(`snapshot ${snap}`);
			await client.createSnapshot(cfg.instance, snap);
		}

		// Prefer bash; fall back to sh on minimal images.
		const probe = await client.execCapture(cfg.instance, ["/bin/sh", "-c", "command -v bash || echo /bin/sh"]);
		const shell = probe.stdout.trim().split("\n")[0] || "/bin/sh";

		instanceType = inst.type === "virtual-machine" ? "virtual machine" : inst.type;
		const t: IncusTarget = { client, shell, ...cfg };
		// Make sure the working directory exists and belongs to the agent.
		await client.mkdirp(cfg.instance, cfg.guestCwd, { uid: cfg.uid, gid: cfg.gid });

		if (process.env.PI_INCUS_BACKEND === "pi-env") {
			status(`deploying pi-env to ${cfg.instance}`);
			backend = await connectPiEnv(t);
		}
		target = t;
		status(`${cfg.instance}:${cfg.guestCwd} (${inst.type})`);
		ctx?.ui.notify(`Incus: tools run in ${inst.type} "${cfg.instance}" at ${cfg.guestCwd} as ${cfg.user}`, "info");
		if (process.env.PI_INCUS_DEVBOX !== "off") devboxRefresh = refreshDevbox(t, ctx);
		return t;
	}

	function ensure(ctx?: ExtensionContext): Promise<IncusTarget> {
		if (target) return Promise.resolve(target);
		ready ??= connect(ctx).catch((e) => {
			ready = undefined;
			throw e;
		});
		return ready;
	}

	/**
	 * If the workspace has a devbox.json, install its packages and cache `devbox shellenv` in the
	 * guest; every bash command then sources it (cheap) instead of `devbox run` (slow).
	 */
	async function refreshDevbox(t: IncusTarget, ctx?: ExtensionContext): Promise<void> {
		const key = createHash("sha256").update(t.guestCwd).digest("hex").slice(0, 12);
		const file = `${t.home}/.cache/pi-incus/devbox-env-${key}.sh`;
		const script = [
			"set -e",
			'[ -f devbox.json ] || { echo "no devbox.json"; exit 3; }',
			'command -v devbox >/dev/null || { echo "devbox not installed in guest" >&2; exit 4; }',
			`mkdir -p "$(dirname '${file}')"`,
			"devbox install >&2",
			`devbox shellenv --init-hook > '${file}.tmp' 2>/dev/null || devbox shellenv > '${file}.tmp'`,
			`mv '${file}.tmp' '${file}'`,
		].join("\n");
		setStatus(ctx, `Incus: devbox install in ${t.instance}…`);
		const res = await t.client.execCapture(t.instance, [t.shell, "-c", script], {
			cwd: t.guestCwd,
			user: t.uid,
			group: t.gid,
			environment: baseEnvironment(t),
		});
		setStatus(ctx, `Incus: ${t.instance}:${t.guestCwd}`);
		if (res.exitCode === 0) {
			devboxEnvFile = file;
			ctx?.ui.notify("Incus: devbox environment loaded for bash commands", "info");
		} else if (res.exitCode === 3) {
			devboxEnvFile = undefined;
		} else {
			devboxEnvFile = undefined;
			ctx?.ui.notify(`Incus: devbox setup failed (${res.exitCode}): ${res.stderr.trim().slice(-500)}`, "warning");
		}
	}

	function commandPrefix(): string | undefined {
		return devboxEnvFile ? `. '${devboxEnvFile}'` : undefined;
	}

	async function bashTool(ctx?: ExtensionContext) {
		const t = await ensure(ctx);
		if (devboxRefresh) await devboxRefresh.catch(() => {});
		return createBashTool(t.guestCwd, {
			operations: ops(t).bash,
			commandPrefix: commandPrefix(),
			// PI_* session variables are still forwarded by the ops layer, nothing else from the host.
			exposeSessionEnvironment: true,
		});
	}

	// Tools: same definitions as the built-ins, VM-backed execute(). ctx is deliberately not forwarded:
	// the built-in bash tool prefers ctx.cwd (the *host* cwd) over the cwd it was created with.
	pi.registerTool({
		...templates.read,
		async execute(id, params, signal, onUpdate, ctx) {
			const t = await ensure(ctx);
			return createReadTool(t.guestCwd, { operations: ops(t).read }).execute(id, params, signal, onUpdate);
		},
	});
	pi.registerTool({
		...templates.write,
		async execute(id, params, signal, onUpdate, ctx) {
			const t = await ensure(ctx);
			return createWriteTool(t.guestCwd, { operations: ops(t).write }).execute(id, params, signal, onUpdate);
		},
	});
	pi.registerTool({
		...templates.edit,
		async execute(id, params, signal, onUpdate, ctx) {
			const t = await ensure(ctx);
			return createEditTool(t.guestCwd, { operations: ops(t).edit }).execute(id, params, signal, onUpdate);
		},
	});
	pi.registerTool({
		...templates.bash,
		async execute(id, params, signal, onUpdate, ctx) {
			return (await bashTool(ctx)).execute(id, params, signal, onUpdate);
		},
	});

	// The user's own `!cmd` also runs in the VM.
	pi.on("user_bash", async (_event, ctx) => {
		const t = await ensure(ctx);
		return { operations: ops(t).bash };
	});

	// Re-run devbox setup when the agent changes devbox.json.
	pi.on("tool_result", async (event, ctx) => {
		if (!target || event.isError) return;
		if (event.toolName !== "write" && event.toolName !== "edit") return;
		const p = String(event.input.path ?? "");
		if (p === "devbox.json" || p.endsWith("/devbox.json")) {
			devboxRefresh = refreshDevbox(target, ctx);
		}
	});

	pi.on("session_start", async (_event, ctx) => {
		try {
			await ensure(ctx);
		} catch (e) {
			setStatus(ctx, "Incus: not connected", "error");
			ctx.ui.notify(String((e as Error).message ?? e), "error");
		}
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		await backend?.close().catch(() => {});
		backend = undefined;
		target?.client.close();
		target = undefined;
		ready = undefined;
		setStatus(ctx, undefined);
	});

	pi.on("before_agent_start", async (event, ctx) => {
		const t = await ensure(ctx);
		if (devboxRefresh) await devboxRefresh.catch(() => {});
		const note =
			`All tools (read, write, edit, bash) run inside the Incus ${instanceType} "${t.instance}" ` +
			`as user ${t.user}, not on the user's computer. Paths refer to the guest filesystem. ` +
			"You may install what you need inside it" +
			(devboxEnvFile
				? "; project tools come from devbox.json in the working directory (add packages there, e.g. `devbox add go@1.23`)."
				: ".");
		// pi renders these options into the <cwd> section and extra XML sections.
		event.systemPromptOptions.cwd = t.guestCwd;
		event.systemPromptOptions.sections.incus = note;
	});

	// ---------------------------------------------------------------- commands

	pi.registerCommand("incus", {
		description: "Show the Incus instance the tools run in",
		handler: async (_args, ctx) => {
			const t = await ensure(ctx);
			const inst = await t.client.getInstance(t.instance);
			ctx.ui.notify(
				[
					`Instance: ${t.instance} (${inst.type}, ${inst.status})`,
					`Endpoint: ${t.client.endpoint}  project: ${t.client.project}`,
					`Guest cwd: ${t.guestCwd}  user: ${t.user} (${t.uid}:${t.gid})  shell: ${t.shell}`,
					`Devbox env: ${devboxEnvFile ?? "none"}`,
					`Backend: ${backend?.name ?? "rest"}`,
				].join("\n"),
				"info",
			);
		},
	});

	pi.registerCommand("incus-snapshot", {
		description: "Snapshot the Incus instance: /incus-snapshot [name]",
		handler: async (args, ctx) => {
			const t = await ensure(ctx);
			const name = args.trim() || `pi-${new Date().toISOString().replace(/[:.]/g, "-")}`;
			await t.client.createSnapshot(t.instance, name);
			ctx.ui.notify(`Incus: snapshot ${name} created`, "info");
		},
	});

	pi.registerCommand("incus-restore", {
		description: "Restore an Incus snapshot: /incus-restore <name> (no name lists snapshots)",
		handler: async (args, ctx) => {
			const t = await ensure(ctx);
			const name = args.trim();
			if (!name) {
				ctx.ui.notify(`Snapshots: ${(await t.client.listSnapshots(t.instance)).join(", ") || "none"}`, "info");
				return;
			}
			await t.client.restoreSnapshot(t.instance, name);
			await waitForAgent(t.client, t.instance);
			ctx.ui.notify(`Incus: restored ${name}`, "info");
		},
	});

	pi.registerCommand("devbox-refresh", {
		description: "Re-run devbox install/shellenv inside the Incus instance",
		handler: async (_args, ctx) => {
			const t = await ensure(ctx);
			devboxRefresh = refreshDevbox(t, ctx);
			await devboxRefresh;
		},
	});
}
