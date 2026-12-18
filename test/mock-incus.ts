/**
 * A tiny stand-in for incusd, for testing without KVM. Implements the subset of the Incus REST API
 * the extension uses, with the same envelopes, headers and exec websocket framing as incusd
 * (binary frames = data, close/empty text frame = EOF, control socket {"command":"signal"}).
 *
 * Guest paths map 1:1 to host paths and commands run as local processes, so this checks the
 * protocol/client code and pi integration, NOT isolation.
 */

import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import { WebSocket, WebSocketServer } from "ws";

interface Op {
	id: string;
	status: "Running" | "Success" | "Failure";
	statusCode: number;
	metadata: Record<string, unknown>;
	err: string;
	done: Promise<void>;
	finish: () => void;
}

export interface MockInstance {
	name: string;
	status: string;
	type: string;
	snapshots: string[];
	restored: string[];
	/** false until created with POST /1.0/instances. */
	exists: boolean;
	config: Record<string, string>;
	devices: Record<string, Record<string, string>>;
	/** Host paths bind-mounted for disk devices while running (with mountDisks). */
	mounts: string[];
	/** Called on every start (e.g. to simulate cloud-init writing its marker). */
	onStart?: () => void;
}

/** Host-level state for the setup endpoints (server info, pools, networks, projects, ACLs, profiles). */
export interface MockHost {
	server: { auth: string; api_extensions: string[]; environment: Record<string, string> };
	pools: { name: string; driver: string; space: { used: number; total: number } }[];
	networks: Record<string, { managed: boolean; type: string; config?: Record<string, string> }>;
	projects: Record<string, { name: string; description?: string; config: Record<string, string> }>;
	acls: Record<string, Record<string, unknown>>;
	profiles: Record<string, Record<string, unknown>>;
	/** Refuse project edits, as Incus does for a restricted client certificate. */
	projectsReadOnly?: boolean;
	/** JSON bodies of mutating requests, keyed "METHOD path?query". */
	bodies: { request: string; body: unknown }[];
}

export interface MockIncus {
	socketPath: string;
	requests: string[];
	/** Every exec request's command and user/group, in order. */
	execs: { command: string[]; user: number; group: number }[];
	/** The instance named in startMockIncus (pre-created unless exists: false). */
	instance: MockInstance;
	/** Every instance, by name, including ones created later (clones). */
	instances: Map<string, MockInstance>;
	host: MockHost;
	close: () => Promise<void>;
}

const sync = (metadata: unknown) => ({ type: "sync", status: "Success", status_code: 200, error_code: 0, error: "", operation: "", metadata });
const errorBody = (code: number, error: string) => ({ type: "error", status: "", status_code: 0, error_code: code, error, metadata: null });

function newOp(metadata: Record<string, unknown> = {}): Op {
	let finish!: () => void;
	const done = new Promise<void>((r) => {
		finish = r;
	});
	return { id: randomUUID(), status: "Running", statusCode: 103, metadata, err: "", done, finish };
}

function opJson(op: Op) {
	return { id: op.id, class: "websocket", status: op.status, status_code: op.statusCode, err: op.err, metadata: op.metadata };
}

export interface MockOptions {
	name?: string;
	status?: string;
	exists?: boolean;
	/**
	 * Bind-mount each disk device's source at its path while the instance runs, like incus-agent's
	 * virtiofs mounts (needs root). Guest paths are host paths in this mock.
	 */
	mountDisks?: boolean;
}

export async function startMockIncus(opts: MockOptions = {}): Promise<MockIncus> {
	const socketPath = `${fs.mkdtempSync(`${os.tmpdir()}/mock-incus-`)}/unix.socket`;
	const requests: string[] = [];
	const execs: MockIncus["execs"] = [];
	const ops = new Map<string, Op>();
	const instance: MockInstance = {
		name: opts.name ?? "pi-sandbox",
		status: opts.status ?? "Running",
		type: "virtual-machine",
		snapshots: [],
		restored: [],
		exists: opts.exists ?? true,
		config: {},
		devices: {},
		mounts: [],
	};
	const instances = new Map<string, MockInstance>([[instance.name, instance]]);
	const mountDevices = (inst: MockInstance) => {
		if (!opts.mountDisks || inst.status !== "Running") return;
		for (const dev of Object.values(inst.devices)) {
			if (dev.type !== "disk" || !dev.source || !dev.path || dev.path === "/" || inst.mounts.includes(dev.path)) continue;
			fs.mkdirSync(dev.path, { recursive: true });
			const r = spawnSync("mount", ["--bind", dev.source, dev.path]);
			if (r.status !== 0) throw new Error(`mock mount ${dev.source} on ${dev.path}: ${r.stderr}`);
			inst.mounts.push(dev.path);
		}
	};
	const unmountDevices = (inst: MockInstance) => {
		for (const p of inst.mounts.reverse()) spawnSync("umount", ["-l", p]);
		inst.mounts = [];
	};
	const host: MockHost = {
		server: {
			auth: "trusted",
			api_extensions: ["instances", "projects", "network_acl", "instance_file_head", "container_exec_user_group_cwd", "container_exec_signal_handling"],
			environment: { driver: "lxc | qemu", firewall: "nftables", server_version: "6.0.4" },
		},
		pools: [{ name: "default", driver: "zfs", space: { used: 10 * 1024 ** 3, total: 200 * 1024 ** 3 } }],
		networks: { incusbr0: { managed: true, type: "bridge", config: { "ipv6.address": "fd42::1/64" } } },
		projects: { default: { name: "default", config: {} } },
		acls: {},
		profiles: {},
		bodies: [],
	};
	const doneOp = () => {
		const op = newOp();
		op.status = "Success";
		op.statusCode = 200;
		op.finish();
		ops.set(op.id, op);
		return { type: "async", status_code: 100, operation: `/1.0/operations/${op.id}`, metadata: opJson(op) };
	};
	const execSessions = new Map<string, { secrets: Record<string, string>; conns: Record<string, WebSocket>; start: () => void }>();
	/** systemd stand-in: one process group per transient scope plays the part of its cgroup. */
	const scopes = new Map<string, number>(); // unit -> process group id

	const send = (res: http.ServerResponse, code: number, body: unknown, headers: Record<string, string> = {}) => {
		const data = Buffer.from(JSON.stringify(body));
		res.writeHead(code, { "Content-Type": "application/json", "Content-Length": data.length, ...headers });
		res.end(data);
	};
	const notFound = (res: http.ServerResponse, what = "Not Found") => send(res, 404, errorBody(404, what));

	const readBody = async (req: http.IncomingMessage) => {
		const chunks: Buffer[] = [];
		for await (const c of req) chunks.push(c as Buffer);
		return Buffer.concat(chunks);
	};

	const fileHeaders = (st: fs.Stats, type: string) => ({
		"X-Incus-uid": String(st.uid),
		"X-Incus-gid": String(st.gid),
		"X-Incus-mode": (st.mode & 0o7777).toString(8).padStart(4, "0"),
		"X-Incus-type": type,
	});

	async function handleFiles(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
		const p = url.searchParams.get("path") ?? "";
		if (!p.startsWith("/")) return send(res, 400, errorBody(400, "Path must be absolute"));
		if (req.method === "GET" || req.method === "HEAD") {
			let st: fs.Stats;
			try {
				st = fs.lstatSync(p);
			} catch {
				return notFound(res);
			}
			if (st.isSymbolicLink()) {
				const target = Buffer.from(fs.readlinkSync(p));
				res.writeHead(200, { ...fileHeaders(st, "symlink"), "Content-Type": "application/octet-stream", "Content-Length": target.length });
				return res.end(req.method === "HEAD" ? undefined : target);
			}
			if (st.isDirectory()) {
				const body = Buffer.from(JSON.stringify(sync(fs.readdirSync(p))));
				res.writeHead(200, { ...fileHeaders(st, "directory"), "Content-Type": "application/json", "Content-Length": body.length });
				return res.end(req.method === "HEAD" ? undefined : body);
			}
			res.writeHead(200, { ...fileHeaders(st, "file"), "Content-Type": "application/octet-stream", "Content-Length": st.size });
			if (req.method === "HEAD") return res.end();
			return fs.createReadStream(p).pipe(res);
		}
		if (req.method === "POST") {
			const body = await readBody(req);
			const type = (req.headers["x-incus-type"] as string) || "file";
			const write = (req.headers["x-incus-write"] as string) || "overwrite";
			const mode = req.headers["x-incus-mode"] ? Number.parseInt(req.headers["x-incus-mode"] as string, 8) : undefined;
			const uid = req.headers["x-incus-uid"] ? Number(req.headers["x-incus-uid"]) : undefined;
			const gid = req.headers["x-incus-gid"] ? Number(req.headers["x-incus-gid"]) : undefined;
			if (!["overwrite", "append"].includes(write)) return send(res, 400, errorBody(400, `Bad file write mode: ${write}`));
			try {
				if (type === "directory") {
					if (!fs.existsSync(p)) fs.mkdirSync(p, { mode: mode ?? 0o755 }); // not recursive, like incusd
				} else {
					const existed = fs.existsSync(p);
					if (write === "append") fs.appendFileSync(p, body);
					else fs.writeFileSync(p, body);
					if (mode !== undefined) fs.chmodSync(p, mode);
					else if (!existed) fs.chmodSync(p, 0o644);
				}
				if (uid !== undefined || gid !== undefined) fs.chownSync(p, uid ?? -1, gid ?? -1);
			} catch (e) {
				const code = (e as NodeJS.ErrnoException).code === "ENOENT" ? 404 : 500;
				return send(res, code, errorBody(code, String((e as Error).message)));
			}
			return send(res, 200, sync({}));
		}
		return send(res, 405, errorBody(405, "method not allowed"));
	}

	async function handleExec(req: http.IncomingMessage, res: http.ServerResponse) {
		const post = JSON.parse((await readBody(req)).toString("utf8")) as {
			command: string[];
			environment: Record<string, string>;
			"wait-for-websocket": boolean;
			interactive: boolean;
			"record-output": boolean;
			user: number;
			group: number;
			cwd: string;
		};
		execs.push({ command: post.command, user: post.user, group: post.group });
		if (post["record-output"] && post["wait-for-websocket"]) {
			return send(res, 400, errorBody(400, `Cannot use "record-output" in combination with "wait-for-websocket"`));
		}
		const secrets = { "0": randomUUID(), "1": randomUUID(), "2": randomUUID(), control: randomUUID() };
		const op = newOp({ fds: secrets });
		ops.set(op.id, op);
		const conns: Record<string, WebSocket> = {};
		let started = false;
		const start = () => {
			if (started || !["0", "1", "2"].every((k) => conns[k])) return;
			started = true;
			let child: ChildProcess;
			let command = post.command;
			let user = post.user;
			let group = post.group;
			let unit: string | undefined;
			if (command[0] === "/usr/bin/systemctl" && command[1] === "kill") {
				// `systemctl kill --signal=SIGKILL <unit>`: kill the scope's process group.
				const pgid = scopes.get(command.at(-1) as string);
				if (pgid !== undefined) {
					try {
						process.kill(-pgid, "SIGKILL");
					} catch {
						/* already empty */
					}
					scopes.delete(command.at(-1) as string);
				}
				command = ["/bin/sh", "-c", `exit ${pgid === undefined ? 5 : 0}`];
			} else if (command[0] === "/usr/bin/systemd-run") {
				// `systemd-run --scope … --unit=U --uid=N --gid=N -- cmd…`: run cmd as that user, in a new
				// process group recorded under U.
				const end = command.indexOf("--");
				for (const opt of command.slice(1, end)) {
					const [k, v] = opt.split("=");
					if (k === "--unit") unit = v;
					if (k === "--uid") user = Number(v);
					if (k === "--gid") group = Number(v);
				}
				command = command.slice(end + 1);
			}
			try {
				child = spawn(command[0] as string, command.slice(1), {
					cwd: post.cwd || "/",
					env: post.environment,
					// Without root we can't switch users: run guest-root commands as ourselves.
					...(process.getuid?.() !== 0 && user === 0 ? {} : { uid: user, gid: group }),
					detached: unit !== undefined,
					stdio: ["pipe", "pipe", "pipe"],
				});
				if (unit !== undefined && child.pid !== undefined) scopes.set(unit, child.pid);
			} catch (e) {
				op.status = "Failure";
				op.statusCode = 400;
				op.err = String(e);
				op.finish();
				return;
			}
			child.on("error", (e) => {
				op.status = "Failure";
				op.statusCode = 400;
				op.err = String(e);
				op.finish();
			});
			// stdin: binary frames = data; text frame or close = EOF
			conns["0"]?.on("message", (data: Buffer, isBinary: boolean) => {
				if (isBinary) child.stdin?.write(data);
				else child.stdin?.end();
			});
			conns["0"]?.on("close", () => child.stdin?.end());
			child.stdin?.on("error", () => {});
			// Like incusd: writing to the stdout socket kills the command.
			conns["1"]?.on("message", () => child.kill("SIGKILL"));
			const mirror = (stream: NodeJS.ReadableStream | null, ws: WebSocket | undefined) =>
				new Promise<void>((resolve) => {
					stream?.on("data", (d: Buffer) => ws?.send(d, { binary: true }));
					stream?.on("end", () => {
						ws?.close(1000);
						resolve();
					});
				});
			const mirrored = Promise.all([mirror(child.stdout, conns["1"]), mirror(child.stderr, conns["2"])]);
			conns.control?.on("message", (data: Buffer) => {
				const msg = JSON.parse(data.toString("utf8")) as { command: string; signal: number };
				if (msg.command === "signal") {
					try {
						process.kill(child.pid as number, msg.signal);
					} catch {
						/* gone */
					}
				}
			});
			child.on("exit", async (code, sig) => {
				const ret = code ?? 128 + (sig ? os.constants.signals[sig] : 0);
				// incusd waits (bounded) for output to drain before completing the op
				await Promise.race([mirrored, new Promise((r) => setTimeout(r, 1000))]);
				op.metadata = { ...op.metadata, return: ret };
				op.status = "Success";
				op.statusCode = 200;
				conns.control?.close(1000);
				op.finish();
			});
		};
		execSessions.set(op.id, { secrets, conns, start });
		send(res, 202, { type: "async", status: "Operation created", status_code: 100, error_code: 0, error: "", operation: `/1.0/operations/${op.id}`, metadata: opJson(op) });
	}

	const server = http.createServer(async (req, res) => {
		const url = new URL(req.url ?? "/", "http://incus");
		requests.push(`${req.method} ${url.pathname}${url.search}`);
		const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent); // ["1.0","instances",name,...]
		try {
			if (parts[0] !== "1.0") return notFound(res);
			const route = `${req.method} ${url.pathname}${url.search}`;
			const jsonBody = async () => {
				const body = JSON.parse((await readBody(req)).toString("utf8") || "null");
				host.bodies.push({ request: route, body });
				return body;
			};
			if (parts.length === 1 && req.method === "GET") return send(res, 200, sync(host.server));
			if (parts[1] === "storage-pools") {
				if (!parts[2]) return send(res, 200, sync(host.pools.map(({ name, driver }) => ({ name, driver }))));
				const pool = host.pools.find((p) => p.name === parts[2]);
				if (!pool) return notFound(res, "Storage pool not found");
				if (parts[3] === "resources") return send(res, 200, sync({ space: pool.space }));
				return send(res, 200, sync({ name: pool.name, driver: pool.driver }));
			}
			if (parts[1] === "networks" && !parts[2] && req.method === "POST") {
				const body = await jsonBody();
				host.networks[body.name] = { managed: true, type: body.type, config: body.config };
				return send(res, 200, sync({}));
			}
			if (parts[1] === "networks" && parts[2]) {
				const net = host.networks[parts[2]];
				return net ? send(res, 200, sync({ name: parts[2], ...net })) : notFound(res, "Network not found");
			}
			if (parts[1] === "projects") {
				if (!parts[2] && req.method === "POST") {
					const body = await jsonBody();
					host.projects[body.name] = { name: body.name, description: body.description, config: body.config ?? {} };
					return send(res, 200, sync({}));
				}
				const p = parts[2] ? host.projects[parts[2]] : undefined;
				if (!p) return notFound(res, "Project not found");
				const etag = `"${createHash("sha256").update(JSON.stringify(p)).digest("hex")}"`;
				if (req.method === "PATCH" || req.method === "PUT") {
					if (host.projectsReadOnly) return send(res, 403, errorBody(403, "Forbidden"));
					const ifMatch = req.headers["if-match"];
					if (ifMatch && ifMatch !== etag) return send(res, 412, errorBody(412, `ETag doesn't match: ${etag} vs ${ifMatch}`));
					const body = await jsonBody();
					const config: Record<string, string> = body.config ?? {};
					// Like Incus 6.0: the request's config is validated as the whole new config, so a
					// PATCH that leaves out a features.* key "changes" it, which a project with instances refuses.
					const nonEmpty = [...instances.values()].some((i) => i.exists);
					const featureKeys = new Set([...Object.keys(p.config), ...Object.keys(config)].filter((k) => k.startsWith("features.")));
					for (const k of featureKeys) {
						if (nonEmpty && p.config[k] !== config[k]) {
							return send(res, 400, errorBody(400, `Project feature "${k}" cannot be enabled on non-empty projects`));
						}
					}
					if (req.method === "PUT") {
						p.config = { ...config };
						p.description = body.description ?? "";
					}
					else Object.assign(p.config, config);
					return send(res, 200, sync({}));
				}
				return send(res, 200, sync(p), { ETag: etag });
			}
			if (parts[1] === "network-acls") {
				if (!parts[2] && req.method === "POST") {
					const body = await jsonBody();
					host.acls[body.name] = body;
					return send(res, 200, sync({}));
				}
				const acl = parts[2] ? host.acls[parts[2]] : undefined;
				return acl ? send(res, 200, sync(acl)) : notFound(res, "Network ACL not found");
			}
			if (parts[1] === "profiles") {
				if (!parts[2] && req.method === "POST") {
					const body = await jsonBody();
					host.profiles[body.name] = body;
					return send(res, 200, sync({}));
				}
				const prof = parts[2] ? host.profiles[parts[2]] : undefined;
				return prof ? send(res, 200, sync(prof)) : notFound(res, "Profile not found");
			}
			if (parts[1] === "instances" && !parts[2] && req.method === "POST") {
				const body = await jsonBody();
				const existing = instances.get(body.name);
				if (existing?.exists) return send(res, 409, errorBody(409, "Instance already exists"));
				let type = body.type;
				if (body.source?.type === "copy") {
					const [srcName, snap] = String(body.source.source).split("/");
					const src = instances.get(srcName as string);
					if (!src?.exists || (snap && !src.snapshots.includes(snap))) return notFound(res, "Source instance not found");
					type = src.type;
				}
				const inst: MockInstance = existing ?? { name: body.name, status: "Stopped", type, snapshots: [], restored: [], exists: false, config: {}, devices: {}, mounts: [] };
				Object.assign(inst, { type, exists: true, status: "Stopped", config: body.config ?? {}, devices: body.devices ?? {} });
				instances.set(inst.name, inst);
				return send(res, 202, doneOp());
			}
			if (parts[1] === "operations" && parts[2]) {
				const op = ops.get(parts[2]);
				if (!op) return notFound(res, "Operation not found");
				if (parts[3] === "wait") {
					await op.done;
					// Like incusd: a failed operation is an error envelope, with HTTP status 200.
					if (op.err) return send(res, 200, errorBody(op.statusCode, op.err));
					return send(res, 200, sync(opJson(op)));
				}
				return send(res, 200, sync(opJson(op)));
			}
			if (parts[1] === "instances" && parts[2]) {
				const inst = instances.get(parts[2]);
				if (!inst?.exists) return notFound(res, "Instance not found");
				const sub = parts[3];
				if (!sub && req.method === "GET") {
					return send(res, 200, sync({ name: inst.name, status: inst.status, type: inst.type, config: inst.config, devices: inst.devices }));
				}
				if (!sub && req.method === "PATCH") {
					const body = await jsonBody();
					Object.assign(inst.config, body.config ?? {});
					Object.assign(inst.devices, body.devices ?? {});
					mountDevices(inst); // virtiofs hotplug
					return send(res, 202, doneOp());
				}
				if (!sub && req.method === "PUT") {
					const body = JSON.parse((await readBody(req)).toString("utf8")) as { restore?: string };
					if (body.restore) {
						if (!inst.snapshots.includes(body.restore)) return notFound(res, "Snapshot not found");
						inst.restored.push(body.restore);
					}
					return send(res, 202, doneOp());
				}
				if (sub === "state" && req.method === "PUT") {
					const body = JSON.parse((await readBody(req)).toString("utf8")) as { action: string };
					if (body.action === "stop") {
						unmountDevices(inst);
						inst.status = "Stopped";
					} else {
						inst.status = "Running";
						mountDevices(inst);
						if (body.action === "start") inst.onStart?.();
					}
					return send(res, 202, doneOp());
				}
				if (sub === "snapshots") {
					if (parts[4]) return inst.snapshots.includes(parts[4]) ? send(res, 200, sync({ name: parts[4] })) : notFound(res, "Snapshot not found");
					if (req.method === "GET") {
						const project = url.searchParams.get("project");
						const query = project && project !== "default" ? `?project=${encodeURIComponent(project)}` : "";
						return send(res, 200, sync(inst.snapshots.map((s) => `/1.0/instances/${inst.name}/snapshots/${encodeURIComponent(s)}${query}`)));
					}
					const body = JSON.parse((await readBody(req)).toString("utf8")) as { name: string };
					if (inst.snapshots.includes(body.name)) return send(res, 409, errorBody(409, "Snapshot already exists"));
					inst.snapshots.push(body.name);
					return send(res, 202, doneOp());
				}
				if (inst.status !== "Running") return send(res, 400, errorBody(400, "Instance is not running"));
				if (sub === "files") return handleFiles(req, res, url);
				if (sub === "exec" && req.method === "POST") return handleExec(req, res);
			}
			return notFound(res);
		} catch (e) {
			send(res, 500, errorBody(500, String(e)));
		}
	});

	const wss = new WebSocketServer({ noServer: true });
	server.on("upgrade", (req, socket, head) => {
		const url = new URL(req.url ?? "/", "http://incus");
		requests.push(`WS ${url.pathname}`);
		const m = url.pathname.match(/^\/1\.0\/operations\/([^/]+)\/websocket$/);
		const session = m ? execSessions.get(m[1] as string) : undefined;
		const secret = url.searchParams.get("secret");
		const fd = session && Object.entries(session.secrets).find(([, s]) => s === secret)?.[0];
		if (!session || !fd || session.conns[fd]) {
			socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
			socket.destroy();
			return;
		}
		wss.handleUpgrade(req, socket, head, (ws) => {
			session.conns[fd] = ws;
			session.start();
		});
	});

	await new Promise<void>((r) => server.listen(socketPath, r));
	return {
		socketPath,
		requests,
		execs,
		instance,
		instances,
		host,
		close: () =>
			new Promise<void>((r) => {
				for (const inst of instances.values()) unmountDevices(inst);
				for (const ws of wss.clients) ws.terminate();
				wss.close();
				server.closeAllConnections();
				server.close(() => r());
			}),
	};
}
