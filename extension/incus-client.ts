/**
 * Minimal Incus REST API client: just enough for pi's four core tools.
 *
 * Speaks to incusd over its local unix socket (default) or over HTTPS with a
 * TLS client certificate (remote host / restricted certificate). Only uses
 * Node built-ins plus the `ws` package for the exec websockets.
 *
 * Endpoints used (see https://linuxcontainers.org/incus/docs/main/rest-api/):
 *   GET    /1.0/instances/<name>                    instance status
 *   PUT    /1.0/instances/<name>/state              start
 *   GET    /1.0/instances/<name>/files?path=        read file / list dir
 *   HEAD   /1.0/instances/<name>/files?path=        stat
 *   POST   /1.0/instances/<name>/files?path=        write file / mkdir
 *   POST   /1.0/instances/<name>/exec               run a command (async op)
 *   GET    /1.0/operations/<id>/websocket?secret=   exec stdio / control
 *   GET    /1.0/operations/<id>/wait                exit status
 *   POST   /1.0/instances/<name>/snapshots          snapshot
 *   PUT    /1.0/instances/<name>                    restore snapshot
 */

import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";

export interface IncusConnectionOptions {
	/**
	 * Where incusd listens: an absolute unix socket path, or an https:// URL.
	 * Default: $INCUS_SOCKET, else /var/lib/incus/unix.socket.
	 */
	endpoint?: string;
	/** Incus project (sent as ?project=). Default: "default". */
	project?: string;
	/** TLS client certificate/key (PEM) for https endpoints. Default: ~/.config/incus/client.{crt,key}. */
	tlsClientCert?: string;
	tlsClientKey?: string;
	/** Pinned server certificate (PEM) for https endpoints. When set, hostname checks are skipped. */
	tlsServerCert?: string;
}

/** Error from the Incus API. `code` is "ENOENT" for 404s so pi's read/edit tools recognise missing files. */
export class IncusError extends Error {
	readonly status: number;
	readonly code: string | undefined;
	constructor(message: string, status: number) {
		super(message);
		this.name = "IncusError";
		this.status = status;
		this.code = status === 404 ? "ENOENT" : status === 403 ? "EACCES" : undefined;
	}
}

export interface FileInfo {
	type: "file" | "directory" | "symlink";
	mode: number;
	uid: number;
	gid: number;
}

export interface ExecOptions {
	cwd?: string;
	environment?: Record<string, string>;
	user?: number;
	group?: number;
	onStdout?: (data: Buffer) => void;
	onStderr?: (data: Buffer) => void;
	/** Data written to the command's stdin, then EOF. Default: immediate EOF. */
	stdin?: Buffer;
	/** Aborting sends the given signal (default SIGKILL) through the control socket. */
	signal?: AbortSignal;
	killSignal?: number;
}

/** A running command with an open stdin (see IncusClient.openExec). */
export interface ExecStream {
	write(data: Uint8Array): void;
	/** Send EOF on stdin. */
	closeStdin(): void;
	/** Deliver a signal to the command through the control websocket. */
	signal(sig: number): void;
	/** The exit code, once the operation completed. */
	exit: Promise<number>;
}

interface RawResponse {
	status: number;
	headers: http.IncomingHttpHeaders;
	body: Buffer;
}

interface IncusEnvelope<T = unknown> {
	type: "sync" | "async" | "error";
	status_code: number;
	error_code: number;
	error: string;
	operation: string;
	metadata: T;
}

interface OperationMetadata {
	id: string;
	status: string;
	status_code: number;
	err: string;
	metadata: Record<string, unknown> | null;
}

function defaultSocketPath(): string {
	if (process.env.INCUS_SOCKET) return process.env.INCUS_SOCKET;
	if (process.env.INCUS_DIR) return path.join(process.env.INCUS_DIR, "unix.socket");
	return "/var/lib/incus/unix.socket";
}

function readIfExists(file: string | undefined): Buffer | undefined {
	if (!file) return undefined;
	try {
		return fs.readFileSync(file);
	} catch {
		return undefined;
	}
}

export class IncusClient {
	readonly endpoint: string;
	readonly project: string;
	private readonly isUnix: boolean;
	private readonly baseUrl: URL | undefined;
	private readonly agent: http.Agent;
	private readonly tls: { cert?: Buffer; key?: Buffer; ca?: Buffer } = {};

	constructor(options: IncusConnectionOptions = {}) {
		this.endpoint = options.endpoint || defaultSocketPath();
		this.project = options.project || "default";
		this.isUnix = !/^https?:\/\//.test(this.endpoint);
		if (this.isUnix) {
			this.agent = new http.Agent({ keepAlive: true });
		} else {
			this.baseUrl = new URL(this.endpoint);
			const configDir = path.join(os.homedir(), ".config", "incus");
			this.tls.cert = readIfExists(options.tlsClientCert ?? path.join(configDir, "client.crt"));
			this.tls.key = readIfExists(options.tlsClientKey ?? path.join(configDir, "client.key"));
			this.tls.ca = readIfExists(options.tlsServerCert);
			this.agent = new https.Agent({
				keepAlive: true,
				cert: this.tls.cert,
				key: this.tls.key,
				ca: this.tls.ca,
				// A pinned self-signed server cert won't match the hostname; trust the pin instead.
				checkServerIdentity: this.tls.ca ? () => undefined : undefined,
			});
		}
	}

	close(): void {
		this.agent.destroy();
	}

	// ---------------------------------------------------------------- HTTP

	private withProject(apiPath: string): string {
		if (this.project === "default") return apiPath;
		const sep = apiPath.includes("?") ? "&" : "?";
		return `${apiPath}${sep}project=${encodeURIComponent(this.project)}`;
	}

	private requestOptions(method: string, apiPath: string, headers: Record<string, string>): http.RequestOptions {
		const fullPath = this.withProject(apiPath);
		if (this.isUnix) {
			return { socketPath: this.endpoint, path: fullPath, method, headers, agent: this.agent };
		}
		const url = this.baseUrl as URL;
		return {
			protocol: url.protocol,
			hostname: url.hostname,
			port: url.port,
			path: fullPath,
			method,
			headers,
			agent: this.agent,
		};
	}

	/** Open a request and resolve with the response stream (caller consumes it). */
	private open(
		method: string,
		apiPath: string,
		init: { headers?: Record<string, string>; body?: Buffer | string; signal?: AbortSignal } = {},
	): Promise<http.IncomingMessage> {
		return new Promise((resolve, reject) => {
			const headers = { ...(init.headers ?? {}) };
			if (init.body !== undefined) headers["Content-Length"] = String(Buffer.byteLength(init.body));
			const opts = this.requestOptions(method, apiPath, headers);
			const mod = this.isUnix || this.baseUrl?.protocol === "http:" ? http : https;
			const req = mod.request({ ...opts, signal: init.signal }, resolve);
			req.on("error", reject);
			if (init.body !== undefined) req.write(init.body);
			req.end();
		});
	}

	async raw(
		method: string,
		apiPath: string,
		init: { headers?: Record<string, string>; body?: Buffer | string; signal?: AbortSignal } = {},
	): Promise<RawResponse> {
		const res = await this.open(method, apiPath, init);
		const chunks: Buffer[] = [];
		for await (const chunk of res) chunks.push(chunk as Buffer);
		return { status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) };
	}

	private static check(res: RawResponse, what: string): void {
		if (res.status >= 200 && res.status < 300) return;
		let message = res.body.toString("utf8");
		try {
			const env = JSON.parse(message) as IncusEnvelope;
			if (env.error) message = env.error;
		} catch {
			/* not JSON (e.g. HEAD) */
		}
		throw new IncusError(`${what}: ${message || `HTTP ${res.status}`}`, res.status);
	}

	async json<T>(method: string, apiPath: string, body?: unknown): Promise<IncusEnvelope<T>> {
		const res = await this.raw(method, apiPath, {
			headers: body === undefined ? {} : { "Content-Type": "application/json" },
			body: body === undefined ? undefined : JSON.stringify(body),
		});
		IncusClient.check(res, `${method} ${apiPath}`);
		return JSON.parse(res.body.toString("utf8")) as IncusEnvelope<T>;
	}

	async waitOperation(operationUrl: string, timeoutSeconds = -1): Promise<OperationMetadata> {
		const env = await this.json<OperationMetadata>("GET", `${operationUrl}/wait?timeout=${timeoutSeconds}`);
		const op = env.metadata;
		if (op.status_code >= 400) throw new IncusError(`operation failed: ${op.err || op.status}`, op.status_code);
		return op;
	}

	// ---------------------------------------------------------------- instances

	private inst(name: string): string {
		return `/1.0/instances/${encodeURIComponent(name)}`;
	}

	async getInstance(name: string): Promise<{ name: string; status: string; type: string }> {
		return (await this.json<{ name: string; status: string; type: string }>("GET", this.inst(name))).metadata;
	}

	async setState(name: string, action: "start" | "stop" | "restart", force = false): Promise<void> {
		const env = await this.json("PUT", `${this.inst(name)}/state`, { action, timeout: 60, force });
		if (env.operation) await this.waitOperation(env.operation);
	}

	async createSnapshot(name: string, snapshot: string): Promise<void> {
		const env = await this.json("POST", `${this.inst(name)}/snapshots`, { name: snapshot, stateful: false });
		if (env.operation) await this.waitOperation(env.operation);
	}

	async restoreSnapshot(name: string, snapshot: string): Promise<void> {
		const env = await this.json("PUT", this.inst(name), { restore: snapshot });
		if (env.operation) await this.waitOperation(env.operation);
	}

	async listSnapshots(name: string): Promise<string[]> {
		const env = await this.json<string[]>("GET", `${this.inst(name)}/snapshots`);
		return env.metadata.map((u) => decodeURIComponent(u.split("/").pop() ?? u));
	}

	// ---------------------------------------------------------------- files

	private filePath(name: string, guestPath: string): string {
		return `${this.inst(name)}/files?path=${encodeURIComponent(guestPath)}`;
	}

	private static parseFileHeaders(headers: http.IncomingHttpHeaders): FileInfo {
		const h = (k: string) => {
			const v = headers[k];
			return Array.isArray(v) ? v[0] : v;
		};
		return {
			type: (h("x-incus-type") as FileInfo["type"]) ?? "file",
			mode: Number.parseInt(h("x-incus-mode") ?? "0644", 8),
			uid: Number.parseInt(h("x-incus-uid") ?? "0", 10),
			gid: Number.parseInt(h("x-incus-gid") ?? "0", 10),
		};
	}

	/** Stat a path; rejects with IncusError code ENOENT if it does not exist. */
	async statFile(name: string, guestPath: string): Promise<FileInfo> {
		const res = await this.raw("HEAD", this.filePath(name, guestPath));
		IncusClient.check(res, `stat ${guestPath}`);
		return IncusClient.parseFileHeaders(res.headers);
	}

	/** Read a whole file. Directories are rejected with EISDIR. */
	async readFile(name: string, guestPath: string): Promise<Buffer> {
		const res = await this.raw("GET", this.filePath(name, guestPath));
		IncusClient.check(res, `read ${guestPath}`);
		const info = IncusClient.parseFileHeaders(res.headers);
		if (info.type === "directory") {
			const err = new IncusError(`EISDIR: illegal operation on a directory, read '${guestPath}'`, 400);
			(err as { code?: string }).code = "EISDIR";
			throw err;
		}
		return res.body;
	}

	/** Stream a file's bytes. */
	async *readFileStream(name: string, guestPath: string, signal?: AbortSignal): AsyncIterable<Uint8Array> {
		const res = await this.open("GET", this.filePath(name, guestPath), { signal });
		if ((res.statusCode ?? 0) >= 300) {
			const chunks: Buffer[] = [];
			for await (const c of res) chunks.push(c as Buffer);
			IncusClient.check({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }, `read ${guestPath}`);
		}
		try {
			for await (const chunk of res) yield chunk as Uint8Array;
		} finally {
			res.destroy();
		}
	}

	async listDir(name: string, guestPath: string): Promise<string[]> {
		const res = await this.raw("GET", this.filePath(name, guestPath));
		IncusClient.check(res, `list ${guestPath}`);
		return (JSON.parse(res.body.toString("utf8")) as IncusEnvelope<string[]>).metadata;
	}

	async writeFile(
		name: string,
		guestPath: string,
		content: Buffer | string,
		opts: { mode?: number; uid?: number; gid?: number; append?: boolean } = {},
	): Promise<void> {
		const headers: Record<string, string> = {
			"Content-Type": "application/octet-stream",
			"X-Incus-type": "file",
			"X-Incus-write": opts.append ? "append" : "overwrite",
		};
		if (opts.mode !== undefined) headers["X-Incus-mode"] = opts.mode.toString(8).padStart(4, "0");
		if (opts.uid !== undefined) headers["X-Incus-uid"] = String(opts.uid);
		if (opts.gid !== undefined) headers["X-Incus-gid"] = String(opts.gid);
		const body = typeof content === "string" ? Buffer.from(content, "utf8") : content;
		IncusClient.check(await this.raw("POST", this.filePath(name, guestPath), { headers, body }), `write ${guestPath}`);
	}

	/** `mkdir -p`: the files API only creates one level at a time. */
	async mkdirp(name: string, guestPath: string, opts: { mode?: number; uid?: number; gid?: number } = {}): Promise<void> {
		const parts = path.posix.resolve("/", guestPath).split("/").filter(Boolean);
		let current = "";
		for (const part of parts) {
			current += `/${part}`;
			try {
				const info = await this.statFile(name, current);
				if (info.type === "directory") continue;
				if (info.type === "symlink") continue; // let the server follow it
				const err = new IncusError(`ENOTDIR: not a directory, mkdir '${current}'`, 400);
				(err as { code?: string }).code = "ENOTDIR";
				throw err;
			} catch (e) {
				if ((e as IncusError).code !== "ENOENT") throw e;
			}
			const headers: Record<string, string> = {
				"X-Incus-type": "directory",
				"X-Incus-mode": (opts.mode ?? 0o755).toString(8).padStart(4, "0"),
			};
			if (opts.uid !== undefined) headers["X-Incus-uid"] = String(opts.uid);
			if (opts.gid !== undefined) headers["X-Incus-gid"] = String(opts.gid);
			IncusClient.check(await this.raw("POST", this.filePath(name, current), { headers }), `mkdir ${current}`);
		}
	}

	// ---------------------------------------------------------------- exec

	private wsUrl(apiPath: string): string {
		const full = this.withProject(apiPath);
		if (this.isUnix) return `ws+unix://${this.endpoint}:${full}`;
		const url = this.baseUrl as URL;
		return `${url.protocol === "http:" ? "ws" : "wss"}://${url.host}${full}`;
	}

	private connectWs(apiPath: string): Promise<WebSocket> {
		return new Promise((resolve, reject) => {
			const ws = new WebSocket(this.wsUrl(apiPath), {
				cert: this.tls.cert,
				key: this.tls.key,
				ca: this.tls.ca,
				checkServerIdentity: this.tls.ca ? () => undefined : undefined,
			} as WebSocket.ClientOptions);
			ws.binaryType = "nodebuffer";
			ws.once("open", () => resolve(ws));
			ws.once("error", reject);
		});
	}

	/**
	 * Run a command non-interactively with separate stdout/stderr streams.
	 * Resolves with the exit code reported by Incus.
	 */
	/**
	 * Start a command and keep its stdin open: a long-lived, bidirectional byte stream (what a protocol
	 * daemon such as pi-env needs). `exit` resolves with the exit code once the operation finished and
	 * stdout/stderr drained (at most 2s after the exit: a background child can hold the pipes open).
	 */
	async openExec(
		name: string,
		command: string[],
		opts: Omit<ExecOptions, "stdin" | "signal" | "killSignal"> = {},
	): Promise<ExecStream> {
		const env = await this.json<OperationMetadata>("POST", `${this.inst(name)}/exec`, {
			command,
			environment: opts.environment ?? {},
			"wait-for-websocket": true,
			interactive: false,
			"record-output": false,
			user: opts.user ?? 0,
			group: opts.group ?? 0,
			cwd: opts.cwd ?? "/",
		});
		const opUrl = env.operation;
		const fds = (env.metadata.metadata?.fds ?? {}) as Record<string, string>;
		const sock = (key: string) =>
			this.connectWs(`${opUrl}/websocket?secret=${encodeURIComponent(fds[key] as string)}`);

		// Incus starts the command only once every stdio websocket has connected.
		const [control, stdin, stdout, stderr] = await Promise.all([sock("control"), sock("0"), sock("1"), sock("2")]);

		const drained = (ws: WebSocket, sink?: (d: Buffer) => void) =>
			new Promise<void>((resolve) => {
				ws.on("message", (data: Buffer, isBinary: boolean) => {
					// A text frame (normally empty) marks EOF; binary frames are data.
					if (!isBinary) {
						ws.close();
						return;
					}
					if (data.length > 0) sink?.(data);
				});
				ws.once("close", () => resolve());
				ws.once("error", () => resolve());
			});
		const outDone = drained(stdout, opts.onStdout);
		const errDone = drained(stderr, opts.onStderr);
		stdin.on("error", () => {});
		control.on("error", () => {});

		let stdinClosed = false;
		const terminateAll = () => {
			for (const ws of [control, stdin, stdout, stderr]) {
				if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.terminate();
			}
		};
		const exit = (async () => {
			try {
				const op = await this.waitOperation(opUrl);
				await Promise.race([Promise.all([outDone, errDone]), new Promise((r) => setTimeout(r, 2000))]);
				const ret = op.metadata?.return;
				return typeof ret === "number" ? ret : -1;
			} finally {
				terminateAll();
			}
		})();

		return {
			write: (data) => {
				if (!stdinClosed && stdin.readyState === WebSocket.OPEN) stdin.send(data, { binary: true });
			},
			closeStdin: () => {
				if (stdinClosed) return;
				stdinClosed = true;
				// EOF on stdin: an empty text message, as the Go client sends (shared/ws/rwc.go).
				if (stdin.readyState === WebSocket.OPEN) stdin.send("", { binary: false }, () => stdin.close());
			},
			signal: (sig) => {
				if (control.readyState === WebSocket.OPEN) control.send(JSON.stringify({ command: "signal", signal: sig }));
			},
			exit,
		};
	}

	/**
	 * Run a command non-interactively with separate stdout/stderr streams.
	 * Resolves with the exit code reported by Incus.
	 */
	async exec(name: string, command: string[], opts: ExecOptions = {}): Promise<number> {
		if (opts.signal?.aborted) throw new Error("aborted");
		const stream = await this.openExec(name, command, opts);
		if (opts.stdin && opts.stdin.length > 0) stream.write(opts.stdin);
		stream.closeStdin();
		const kill = () => stream.signal(opts.killSignal ?? 9);
		opts.signal?.addEventListener("abort", kill, { once: true });
		try {
			return await stream.exit;
		} finally {
			opts.signal?.removeEventListener("abort", kill);
		}
	}

	/** Convenience: run a command and collect its output. */
	async execCapture(
		name: string,
		command: string[],
		opts: Omit<ExecOptions, "onStdout" | "onStderr"> = {},
	): Promise<{ exitCode: number; stdout: string; stderr: string }> {
		const out: Buffer[] = [];
		const err: Buffer[] = [];
		const exitCode = await this.exec(name, command, {
			...opts,
			onStdout: (d) => out.push(d),
			onStderr: (d) => err.push(d),
		});
		return { exitCode, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") };
	}
}
