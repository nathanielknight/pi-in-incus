/**
 * pi-incus: run pi's four core tools (read, write, edit, bash) inside an Incus VM.
 *
 * The tools keep their names, schemas, prompts and TUI renderers; only their backends
 * (pi's pluggable *Operations) are swapped for implementations that call the Incus REST API.
 * Nothing the model does spawns host processes or touches host files outside the project.
 *
 * Each project directory gets its own VM, cloned from a template on the first session there, with
 * the directory mounted at the same path inside it. So pi works as usual: start it in your
 * project, and the agent edits that project, but every command runs in the project's VM.
 *
 * Usage:
 *   pi install git:github.com/nathanielknight/pi-in-incus
 *   cd ~/code/myproject && pi        # then, once per host: /incus-setup
 *
 * Configuration (flag > environment variable > default):
 *   --incus / PI_INCUS_INSTANCE        VM name override       (default: pi-<dirname>-<hash of path>)
 *   PI_INCUS_PROJECT                   Incus project          (default "pi-agents")
 *   PI_INCUS_TEMPLATE                  VM to clone new project VMs from (default "pi-template")
 *   PI_INCUS_ENDPOINT                  unix socket path or https://host:8443
 *                                      (default $INCUS_SOCKET or /var/lib/incus/unix.socket)
 *   PI_INCUS_TLS_CERT / _KEY / _SERVER_CERT   client cert, key, pinned server cert (https only)
 *   PI_INCUS_USER / _UID / _GID / _HOME  guest account for commands  (default agent/1000/1000/home/agent)
 *   PI_INCUS_AUTOSTART                 start a stopped VM            (default 1)
 *   PI_INCUS_SNAPSHOT_ON_START         take a "pi-<timestamp>" snapshot   (default 0)
 *   PI_INCUS_DEVBOX                    auto | off: load devbox env when devbox.json exists (default auto)
 *   PI_INCUS_ENV                       extra guest env, "K=V,K2=V2"
 *
 * The other built-in tools (grep/find/ls) are not active by default in pi; if enabled they still
 * run on the host. They can be routed the same way (see the upstream gondolin example).
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createBashTool, createEditTool, createReadTool, createWriteTool } from "@earendil-works/pi-coding-agent";
import { IncusClient } from "./incus-client.ts";
import { ensureProjectVm } from "./project-vm.ts";
import { ensureWorkspaceView, SHARE_MOUNT } from "./workspace-share.ts";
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
	pi.registerFlag("incus", { description: "Incus VM to run read/write/edit/bash in (default: one per project directory)", type: "string" });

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
	const shareMount = () => process.env.PI_INCUS_SHARE_MOUNT || SHARE_MOUNT; // overridable for tests

	function config() {
		const env = process.env;
		const user = env.PI_INCUS_USER || "agent";
		// The project directory, mounted at the same path in the guest.
		const dir = fs.realpathSync(hostCwd);
		return {
			name: (pi.getFlag("incus") as string | undefined) || env.PI_INCUS_INSTANCE || undefined,
			endpoint: env.PI_INCUS_ENDPOINT,
			project: env.PI_INCUS_PROJECT || "pi-agents",
			template: env.PI_INCUS_TEMPLATE || undefined,
			guestCwd: dir,
			hostCwd: dir,
			user,
			uid: Number(env.PI_INCUS_UID ?? 1000),
			gid: Number(env.PI_INCUS_GID ?? 1000),
			home: env.PI_INCUS_HOME || (user === "root" ? "/root" : `/home/${user}`),
			environment: parseEnvList(env.PI_INCUS_ENV),
		};
	}

	async function connect(ctx?: ExtensionContext): Promise<IncusTarget> {
		if (ctx?.cwd) hostCwd = ctx.cwd;
		const { name, endpoint, project, template, ...cfg } = config();
		const client = new IncusClient({ ...connectionFromEnv(), endpoint, project });
		const status = (s: string) => setStatus(ctx, `Incus: ${s}`);

		status("connecting");
		let vm: Awaited<ReturnType<typeof ensureProjectVm>>;
		try {
			vm = await ensureProjectVm(client, {
				dir: cfg.guestCwd,
				name,
				template,
				agent: cfg,
				autostart: truthy(process.env.PI_INCUS_AUTOSTART, true),
				shareMount: shareMount(),
				log: status,
			});
		} catch (e) {
			client.close();
			// Fail closed: without the project's VM the tools refuse to run rather than fall back to the host.
			throw new Error(`pi-incus: ${(e as Error).message ?? e}`);
		}

		if (truthy(process.env.PI_INCUS_SNAPSHOT_ON_START, false)) {
			const snap = `pi-${new Date().toISOString().replace(/[:.]/g, "-")}`;
			status(`snapshot ${snap}`);
			await client.createSnapshot(vm.name, snap);
		}

		// Prefer bash; fall back to sh on minimal images.
		const probe = await client.execCapture(vm.name, ["/bin/sh", "-c", "command -v bash || echo /bin/sh"]);
		const shell = probe.stdout.trim().split("\n")[0] || "/bin/sh";

		instanceType = vm.type === "virtual-machine" ? "virtual machine" : vm.type;
		const t: IncusTarget = { client, shell, instance: vm.name, ...cfg };
		target = t;
		status(`${vm.name} (${cfg.guestCwd})`);
		ctx?.ui.notify(
			vm.created
				? `Incus: created VM "${vm.name}" for this project (a clone of the template); tools run there as ${cfg.user}`
				: `Incus: tools run in VM "${vm.name}" as ${cfg.user}`,
			"info",
		);
		if (process.env.PI_INCUS_DEVBOX !== "off") devboxRefresh = refreshDevbox(t, ctx);
		return t;
	}

	/** Re-mount the project view (a restore reboots the VM and drops the FUSE mount); fail closed. */
	async function remountProject(t: IncusTarget): Promise<void> {
		const mounted = await ensureWorkspaceView(t.client, t.instance, t, { share: shareMount(), view: t.guestCwd });
		if (!mounted) throw new Error(`pi-incus: ${t.guestCwd} is no longer mounted in ${t.instance}`);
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
			"The working directory is the user's project folder, shared from their computer at the same path: " +
			"changes there are live on their side, and files you create there stay theirs even with sudo. " +
			"Nothing outside it is shared; the rest of the VM is yours. " +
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
					`VM: ${t.instance} (${inst.type}, ${inst.status})  project: ${t.client.project}`,
					`Endpoint: ${t.client.endpoint}`,
					`Mounted: ${t.guestCwd} (same path as on this machine)`,
					`User: ${t.user} (${t.uid}:${t.gid}, passwordless sudo)  shell: ${t.shell}`,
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
			await remountProject(t);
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
		description: "Check the host for Incus and create the VM template: /incus-setup [check] [--allow DIR,...] [--project P]",
		handler: async (args, ctx) => {
			let parsed: ReturnType<typeof parseSetupArgs>;
			try {
				parsed = parseSetupArgs(args.trim() ? args.trim().split(/\s+/) : []);
			} catch (e) {
				ctx.ui.notify(`incus-setup: ${(e as Error).message}`, "error");
				return;
			}
			const opts = defaultSetupOptions({
				template: process.env.PI_INCUS_TEMPLATE,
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
					`, then snapshot ${opts.snapshot}. Building the template downloads an image and installs Nix and devbox ` +
					"(several minutes); each project's VM is then a quick clone of it.",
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

			// Connect this session: clones the template for the current directory.
			if (process.env.PI_INCUS_PROJECT && process.env.PI_INCUS_PROJECT !== result.project) {
				ctx.ui.notify(`Set PI_INCUS_PROJECT=${result.project} to use this template.`, "warning");
				return;
			}
			process.env.PI_INCUS_PROJECT = result.project;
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
