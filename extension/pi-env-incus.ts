/**
 * Alternative backend: pi's own remote-execution daemon (`pi-env`, packages/env) running inside the
 * Incus instance, reached over an Incus exec instead of ssh.
 *
 *   pi tools ──*Operations──▶ ExecutionEnv adapter ──▶ RemoteExecutionEnv (pi-env client)
 *            ──Connection──▶ { transport: Incus REST exec websockets }   (in-process, no CLI)
 *                         or { command: ["incus","exec",…,"--",daemon] }  (the incus CLI)
 *            ──▶ `pi-env serve --token …` in the guest, as the agent user
 *
 * One long-lived daemon per session multiplexes every file operation and command over a single
 * exec's stdin/stdout, instead of one HTTP request (or one exec) per operation.
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { BACKGROUND_CONTEXT, type Context, withAbortSignal } from "@earendil-works/chord/context";
import type { BashOperations, EditOperations, ReadOperations, WriteOperations } from "@earendil-works/pi-coding-agent";
import type { ExecutionEnv, FileError } from "@earendil-works/pi-durable/env";
import { type ConnectionOptions, RemoteError, type Transport } from "@earendil-works/pi-env";
import type { IncusClient } from "./incus-client.ts";

export interface GuestAccount {
	uid: number;
	gid: number;
	home: string;
	/** The daemon's whole environment (Incus replaces, not merges, the exec environment). */
	environment: Record<string, string>;
}

// ------------------------------------------------------------------ deploy

const ARCHS: Record<string, string> = { x86_64: "x86_64", amd64: "x86_64", aarch64: "aarch64", arm64: "aarch64" };

/** The guest's architecture in pi-env's naming (`x86_64`, `aarch64`). */
export async function guestArch(client: IncusClient, instance: string): Promise<string> {
	const res = await client.execCapture(instance, ["uname", "-m"], { environment: { PATH: "/usr/bin:/bin" } });
	const machine = res.stdout.trim();
	const arch = ARCHS[machine];
	if (res.exitCode !== 0 || !arch) throw new Error(`pi-incus: unsupported guest architecture "${machine}"`);
	return arch;
}

/**
 * Put the daemon into the guest the way pi-env's ssh deploy does: content-addressed name under the
 * user's Tools folder (`~/.local/share/pi/tools/pi-env-<sha256[:32]>`), uploaded to a temporary
 * name, hash-verified, then renamed. A present, verified copy is reused.
 */
export async function deployPiEnv(
	client: IncusClient,
	instance: string,
	binaryFor: (arch: string) => string,
	account: Pick<GuestAccount, "uid" | "gid" | "home">,
): Promise<string> {
	const binary = binaryFor(await guestArch(client, instance));
	const bytes = await readFile(binary);
	const sha256 = createHash("sha256").update(bytes).digest("hex");
	const dir = path.posix.join(account.home, ".local/share/pi/tools");
	const file = path.posix.join(dir, `pi-env-${sha256.slice(0, 32)}`);
	const hashOf = async (p: string) =>
		(
			await client.execCapture(instance, ["/bin/sh", "-c", `test -x "$1" && sha256sum "$1" | cut -d' ' -f1`, "sh", p], {
				environment: { PATH: "/usr/bin:/bin" },
			})
		).stdout.trim();
	if ((await hashOf(file)) === sha256) return file;

	await client.mkdirp(instance, dir, { uid: account.uid, gid: account.gid });
	const tmp = `${file}.tmp-${process.pid}`;
	await client.writeFile(instance, tmp, bytes, { mode: 0o755, uid: account.uid, gid: account.gid });
	if ((await hashOf(tmp)) !== sha256) throw new Error("pi-incus: pi-env daemon upload failed verification");
	const mv = await client.execCapture(instance, ["mv", "-f", tmp, file], { environment: { PATH: "/usr/bin:/bin" } });
	if (mv.exitCode !== 0) throw new Error(`pi-incus: could not install pi-env: ${mv.stderr}`);
	return file;
}

// ------------------------------------------------------------------ connection

/**
 * Connection transport over the Incus REST API: the daemon's stdin/stdout are the exec's websockets.
 * No `incus` binary or ssh needed on the host; works over the unix socket or a restricted TLS cert.
 */
export function incusTransport(
	client: IncusClient,
	instance: string,
	daemon: (signal: AbortSignal) => Promise<string>,
	account: GuestAccount,
): NonNullable<Extract<ConnectionOptions, { transport: unknown }>["transport"]> {
	return async (token, events, signal) => {
		const daemonPath = await daemon(signal);
		let ended = false;
		const end = (reason: string | RemoteError) => {
			if (ended) return;
			ended = true;
			events.end(reason);
		};
		const stream = await client.openExec(instance, [daemonPath, "serve", "--token", token], {
			cwd: account.home,
			user: account.uid,
			group: account.gid,
			environment: account.environment,
			onStdout: (d) => events.data(d),
			onStderr: (d) => events.log(d.toString("utf8")),
		});
		stream.exit.then(
			(code) => end(`pi-env exited with code ${code}`),
			(error) => end(new RemoteError({ code: "spawn_error", message: String(error), lost: true })),
		);
		const transport: Transport = {
			write: (data) => stream.write(data),
			// The end of its input stops the daemon (it then kills every process group it started).
			close: async () => {
				stream.closeStdin();
				const timer = setTimeout(() => stream.signal(15), 2000);
				await stream.exit.catch(() => {});
				clearTimeout(timer);
			},
		};
		signal.addEventListener("abort", () => void transport.close(), { once: true });
		return transport;
	};
}

/** The same through the `incus` CLI: argv for `new Connection({ command })` (it appends `serve --token …`). */
export function incusCliCommand(opts: {
	instance: string;
	daemonPath: string;
	account: GuestAccount;
	project?: string;
	remote?: string;
	incus?: string;
}): string[] {
	const env = Object.entries(opts.account.environment).flatMap(([k, v]) => ["--env", `${k}=${v}`]);
	return [
		opts.incus ?? "incus",
		"exec",
		...(opts.project ? ["--project", opts.project] : []),
		"--force-noninteractive",
		"--user",
		String(opts.account.uid),
		"--group",
		String(opts.account.gid),
		"--cwd",
		opts.account.home,
		...env,
		opts.remote ? `${opts.remote}:${opts.instance}` : opts.instance,
		"--",
		opts.daemonPath,
	];
}

// ------------------------------------------------------------------ ExecutionEnv → pi *Operations

const CODES: Record<string, string> = {
	not_found: "ENOENT",
	permission_denied: "EACCES",
	is_directory: "EISDIR",
	not_directory: "ENOTDIR",
	aborted: "ABORT_ERR",
};

function unwrap<T>(result: { ok: true; value: T } | { ok: false; error: FileError }): T {
	if (result.ok) return result.value;
	const error = result.error;
	throw Object.assign(new Error(error.message), { code: CODES[error.code] ?? error.code, cause: error });
}

function contextFor(signal?: AbortSignal): Context {
	return signal ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT;
}

const IMAGE_MAGIC: Array<[string, number[]]> = [
	["image/png", [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
	["image/jpeg", [0xff, 0xd8, 0xff]],
	["image/gif", [0x47, 0x49, 0x46, 0x38]],
];

export interface EnvOpsOptions {
	/** Host path → guest path (see incus-ops toGuestPath). */
	toGuest: (p: string) => string;
	/** Which variables of pi's command environment may reach the guest. */
	forwardEnv: (key: string) => boolean;
}

export function createEnvOps(env: ExecutionEnv, opts: EnvOpsOptions) {
	const ctx = BACKGROUND_CONTEXT;
	const read: ReadOperations = {
		// The daemon runs as the agent user, so permission errors are the guest's own; `access` only
		// needs to tell missing paths (ENOENT) apart.
		access: async (p) => {
			unwrap(await env.fileInfo(opts.toGuest(p), ctx));
		},
		readFile: async (p) => Buffer.from(unwrap(await env.readBinaryFile(opts.toGuest(p), ctx))),
		detectImageMimeType: async (p) => {
			const opened = await env.openBinaryReader(opts.toGuest(p), undefined, ctx);
			if (!opened.ok) return null;
			try {
				const head = await opened.value.read(0, 16, ctx);
				if (!head.ok) return null;
				const bytes = head.value;
				for (const [mime, magic] of IMAGE_MAGIC) {
					if (bytes.length >= magic.length && magic.every((b, i) => bytes[i] === b)) return mime;
				}
				const s = Buffer.from(bytes).toString("latin1");
				return s.startsWith("RIFF") && s.slice(8, 12) === "WEBP" ? "image/webp" : null;
			} finally {
				await opened.value.close(ctx);
			}
		},
	};
	const write: WriteOperations = {
		writeFile: async (p, content) => unwrap(await env.writeFile(opts.toGuest(p), content, ctx)),
		mkdir: async (dir) => unwrap(await env.createDir(opts.toGuest(dir), { recursive: true }, ctx)),
	};
	const edit: EditOperations = { access: read.access, readFile: read.readFile, writeFile: write.writeFile };
	const bash: BashOperations = {
		exec: async (command, cwd, { onData, signal, timeout, env: commandEnv }) => {
			if (signal?.aborted) throw new Error("aborted");
			const forwarded: Record<string, string> = {};
			for (const [k, v] of Object.entries(commandEnv ?? {})) if (typeof v === "string" && opts.forwardEnv(k)) forwarded[k] = v;
			const result = await env.exec(
				command,
				{
					cwd: opts.toGuest(cwd),
					env: forwarded,
					// The daemon's environment is the clean guest environment it was started with.
					inheritEnv: true,
					timeout: timeout && timeout > 0 ? timeout : undefined,
					onOutput: (text) => onData(Buffer.from(text, "utf8")),
				},
				contextFor(signal),
			);
			if (result.ok) return { exitCode: result.value.exitCode };
			if (result.error.code === "timeout") throw new Error(`timeout:${timeout}`);
			if (result.error.code === "aborted" || signal?.aborted) throw new Error("aborted");
			throw result.error;
		},
	};
	return { read, write, edit, bash };
}
