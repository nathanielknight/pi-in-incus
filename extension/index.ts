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
 *
 * The other built-in tools (grep/find/ls) are not active by default in pi; if enabled they still
 * run on the host. They can be routed the same way (see the upstream gondolin example).
 */

import { createHash } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createBashTool, createEditTool, createReadTool, createWriteTool } from "@earendil-works/pi-coding-agent";
import { IncusClient } from "./incus-client.ts";
import { ensureWorkspaceView } from "./workspace-share.ts";
import { checkHost, connectionFromEnv, createSandbox, defaultSetupOptions, formatChecks, parseSetupArgs, usageHint } from "./setup.ts";
import {
	baseEnvironment,
	createIncusBashOps,
	createIncusEditOps,
	createIncusReadOps,
	createIncusWriteOps,
	type IncusTarget,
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
	let ready: Promise<IncusTarget> | undefined;
	let devboxEnvFile: string | undefined; // guest path of cached `devbox shellenv` output
	let devboxRefresh: Promise<void> | undefined;
	let instanceType = "instance"; // "virtual-machine" or "container"
	let sharedFolder = false; // /workspace is a bindfs view of a shared host folder
	// Set by /incus-setup: the VM it created, used for the rest of this session.
	let override: { instance: string; project: string } | undefined;

	function config(): Omit<IncusTarget, "client" | "shell"> & { endpoint?: string; project?: string } {
		const env = process.env;
		const instance = override?.instance || (pi.getFlag("incus") as string | undefined) || env.PI_INCUS_INSTANCE;
		if (!instance) {
			// Fail closed: without a VM the tools refuse to run rather than fall back to the host.
			throw new Error(
				"pi-incus: no instance configured. Pass --incus <name>, set PI_INCUS_INSTANCE, or run /incus-setup to create a VM.",
			);
		}
		const user = env.PI_INCUS_USER || "agent";
		return {
			instance,
			endpoint: env.PI_INCUS_ENDPOINT,
			project: override?.project || env.PI_INCUS_PROJECT,
			guestCwd: env.PI_INCUS_WORKDIR || "/workspace",
			hostCwd,
			user,
			uid: Number(env.PI_INCUS_UID ?? 1000),
			gid: Number(env.PI_INCUS_GID ?? 1000),
			home: env.PI_INCUS_HOME || (user === "root" ? "/root" : `/home/${user}`),
			environment: parseEnvList(env.PI_INCUS_ENV),
		};
	}

	async function connect(ctx?: ExtensionContext): Promise<IncusTarget> {
		if (ctx?.cwd) hostCwd = ctx.cwd;
		const cfg = config();
		const client = new IncusClient({ ...connectionFromEnv(), endpoint: cfg.endpoint, project: cfg.project });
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
		await client.waitForAgent(cfg.instance);
		await mountView(client, cfg.instance, cfg);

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

		target = t;
		status(`${cfg.instance}:${cfg.guestCwd} (${inst.type})`);
		ctx?.ui.notify(`Incus: tools run in ${inst.type} "${cfg.instance}" at ${cfg.guestCwd} as ${cfg.user}`, "info");
		if (process.env.PI_INCUS_DEVBOX !== "off") devboxRefresh = refreshDevbox(t, ctx);
		return t;
	}

	/** Mount the /workspace view of a shared host folder (after boot or restore); fail closed if it can't be. */
	async function mountView(client: IncusClient, instance: string, agent: { uid: number; gid: number }): Promise<void> {
		try {
			sharedFolder = await ensureWorkspaceView(client, instance, agent);
		} catch (e) {
			throw new Error(`pi-incus: ${(e as Error).message}`);
		}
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
			operations: createIncusBashOps(t),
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
			return createReadTool(t.guestCwd, { operations: createIncusReadOps(t) }).execute(id, params, signal, onUpdate);
		},
	});
	pi.registerTool({
		...templates.write,
		async execute(id, params, signal, onUpdate, ctx) {
			const t = await ensure(ctx);
			return createWriteTool(t.guestCwd, { operations: createIncusWriteOps(t) }).execute(id, params, signal, onUpdate);
		},
	});
	pi.registerTool({
		...templates.edit,
		async execute(id, params, signal, onUpdate, ctx) {
			const t = await ensure(ctx);
			return createEditTool(t.guestCwd, { operations: createIncusEditOps(t) }).execute(id, params, signal, onUpdate);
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
		return { operations: createIncusBashOps(t) };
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
			(t.uid === 0 ? "" : "You have passwordless sudo for system changes (apt install, /etc, services). ") +
			(sharedFolder
				? "/workspace is a folder shared from the user's computer: files created there belong to the user's own account even with sudo, and only /workspace is shared. "
				: "") +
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
			await t.client.waitForAgent(t.instance);
			await mountView(t.client, t.instance, t);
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
	pi.registerCommand("incus-setup", {
		description: "Check the host for Incus and create the agent VM: /incus-setup [check] [name] [--share DIR] [--project P]",
		handler: async (args, ctx) => {
			let parsed: ReturnType<typeof parseSetupArgs>;
			try {
				parsed = parseSetupArgs(args.trim() ? args.trim().split(/\s+/) : []);
			} catch (e) {
				ctx.ui.notify(`incus-setup: ${(e as Error).message}`, "error");
				return;
			}
			const opts = defaultSetupOptions({
				instance: (pi.getFlag("incus") as string | undefined) || process.env.PI_INCUS_INSTANCE,
				project: process.env.PI_INCUS_PROJECT,
				...parsed.options,
			});
			const conn = connectionFromEnv();
			const report = await checkHost(conn, opts);
			ctx.ui.notify(`Incus host check:\n${formatChecks(report.checks)}`, report.ok ? "info" : "error");
			if (parsed.command === "check" || !report.ok) return;

			const toCreate = report.checks.filter((c) => c.detail === "will be created").map((c) => c.name);
			const ok = await ctx.ui.confirm(
				"Set up the Incus VM?",
				(toCreate.length ? `Create ${toCreate.join(", ")}` : "Everything exists; start it, wait for provisioning") +
					`, then snapshot ${opts.snapshot}. A new VM downloads an image and installs Nix and devbox (several minutes).`,
			);
			if (!ok) return;

			setStatus(ctx, "Incus: setting up…");
			let result: Awaited<ReturnType<typeof createSandbox>>;
			try {
				result = await createSandbox(conn, opts, (m) => setStatus(ctx, `Incus setup: ${m}`));
			} catch (e) {
				setStatus(ctx, "Incus: setup failed", "error");
				ctx.ui.notify(`incus-setup failed: ${(e as Error).message ?? e}`, "error");
				return;
			}
			ctx.ui.notify(
				`Incus: created ${result.created.join(", ") || "nothing"}; kept ${result.kept.join(", ") || "nothing"}.`,
				"info",
			);

			// Switch this session's tools to the new VM.
			override = { instance: result.instance, project: result.project };
			target?.client.close();
			target = undefined;
			ready = undefined;
			devboxEnvFile = undefined;
			devboxRefresh = undefined;
			await ensure(ctx);
			ctx.ui.notify(`For later sessions:\n${usageHint(result)}`, "info");
		},
	});
}
