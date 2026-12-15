/**
 * pi's real read/write/edit/bash tools on the pi-env backend: daemon deployed into the (mock) guest
 * through the Incus files API, started as the agent user over the in-process Incus transport.
 * Also compares behaviour and speed with the REST backend.
 *
 *   PI_ENV_DAEMON=/path/to/pi-env node --test test/pienv-ops.test.ts
 */

import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { createBashTool, createEditTool, createReadTool, createWriteTool } from "@earendil-works/pi-coding-agent";
import { Connection, RemoteExecutionEnv } from "@earendil-works/pi-env";
import { IncusClient } from "../extension/incus-client.ts";
import {
	baseEnvironment,
	createIncusBashOps,
	createIncusEditOps,
	createIncusReadOps,
	createIncusWriteOps,
	type IncusTarget,
	toGuestPath,
} from "../extension/incus-ops.ts";
import { createEnvOps, deployPiEnv, guestArch, incusTransport } from "../extension/pi-env-incus.ts";
import { type MockIncus, startMockIncus } from "./mock-incus.ts";

const DAEMON = process.env.PI_ENV_DAEMON as string;
const text = (r: { content: Array<{ type: string; text?: string }> }) =>
	r.content
		.filter((c) => c.type === "text")
		.map((c) => c.text)
		.join("\n");

let mock: MockIncus;
let client: IncusClient;
let t: IncusTarget;
let connection: Connection;
let ops: ReturnType<typeof createEnvOps>;
let daemonPath: string;

before(async () => {
	assert.ok(DAEMON && fs.existsSync(DAEMON), "set PI_ENV_DAEMON to a built pi-env binary");
	mock = await startMockIncus();
	client = new IncusClient({ endpoint: mock.socketPath });
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pienv-guest-"));
	fs.chmodSync(root, 0o755);
	t = {
		client,
		instance: "pi-sandbox",
		guestCwd: path.join(root, "workspace"),
		hostCwd: "/home/me/project",
		uid: 1000,
		gid: 1000,
		user: "agent",
		home: path.join(root, "home"),
		environment: {},
		shell: "/bin/bash",
	};
	await client.mkdirp(t.instance, t.guestCwd, { uid: 1000, gid: 1000 });
	await client.mkdirp(t.instance, path.join(t.home, "tmp"), { uid: 1000, gid: 1000 });

	daemonPath = await deployPiEnv(client, t.instance, () => DAEMON, t);
	const account = { uid: 1000, gid: 1000, home: t.home, environment: { ...baseEnvironment(t), TMPDIR: path.join(t.home, "tmp") } };
	connection = new Connection({ transport: incusTransport(client, t.instance, async () => daemonPath, account) });
	const env = new RemoteExecutionEnv({ connection, id: "pi-env:incus", cwd: t.guestCwd });
	ops = createEnvOps(env, { toGuest: (p) => toGuestPath(t, p), forwardEnv: (k) => /^PI_(SESSION_ID|MODEL)$/.test(k) });
});

after(async () => {
	await connection.close();
	client.close();
	await mock.close();
});

describe("deploy through the files API", () => {
	test("content-addressed, executable, owned by the agent, reused on the next deploy", async () => {
		assert.equal(await guestArch(client, t.instance), os.arch() === "arm64" ? "aarch64" : "x86_64");
		assert.match(daemonPath, /\/\.local\/share\/pi\/tools\/pi-env-[0-9a-f]{32}$/);
		const st = fs.statSync(daemonPath);
		assert.equal(st.uid, 1000);
		assert.equal(st.mode & 0o777, 0o755);
		const posts = mock.requests.filter((r) => r.startsWith("POST /1.0/instances/pi-sandbox/files")).length;
		assert.equal(await deployPiEnv(client, t.instance, () => DAEMON, t), daemonPath);
		assert.equal(mock.requests.filter((r) => r.startsWith("POST /1.0/instances/pi-sandbox/files")).length, posts, "no re-upload");
	});
});

describe("pi tools on pi-env", () => {
	test("write/read/edit as the agent user", async () => {
		const w = createWriteTool(t.guestCwd, { operations: ops.write });
		assert.match(text(await w.execute("1", { path: "a/b/c.txt", content: "one\ntwo\nthree\n" })), /Successfully wrote/);
		const file = path.join(t.guestCwd, "a/b/c.txt");
		assert.equal(fs.statSync(file).uid, 1000, "created by the daemon running as uid 1000");
		const r = createReadTool(t.guestCwd, { operations: ops.read });
		assert.match(text(await r.execute("2", { path: "a/b/c.txt", offset: 2, limit: 1 })), /two/);
		assert.match(text(await r.execute("3", { path: "/home/me/project/a/b/c.txt" })), /three/, "host path mapped");
		await assert.rejects(r.execute("4", { path: "missing.txt" }), /missing\.txt|ENOENT|not found/i);
		const e = createEditTool(t.guestCwd, { operations: ops.edit });
		await e.execute("5", { path: "a/b/c.txt", edits: [{ oldText: "two", newText: "TWO" }] });
		assert.equal(fs.readFileSync(file, "utf8"), "one\nTWO\nthree\n");
	});

	test("permission errors are the guest kernel's own (no client-side mode-bit check)", async () => {
		const locked = path.join(t.guestCwd, "root-only.txt");
		fs.writeFileSync(locked, "secret\n");
		fs.chmodSync(locked, 0o600); // root-owned
		const r = createReadTool(t.guestCwd, { operations: ops.read });
		await assert.rejects(r.execute("6", { path: "root-only.txt" }), /EACCES|permission/i);
	});

	test("images are detected", async () => {
		const png = Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
			"base64",
		);
		fs.writeFileSync(path.join(t.guestCwd, "p.bin"), png);
		assert.equal(await ops.read.detectImageMimeType?.(path.join(t.guestCwd, "p.bin")), "image/png");
	});

	test("bash: guest cwd, uid 1000, no host env, exit codes, streaming", async () => {
		process.env.SUPER_SECRET_HOST_TOKEN = "leak-me";
		const b = createBashTool(t.guestCwd, { operations: ops.bash });
		const out = text(await b.execute("7", { command: 'pwd; id -u; echo "s=${SUPER_SECRET_HOST_TOKEN:-unset}"; cat </dev/stdin; echo ok' }));
		assert.ok(out.includes(t.guestCwd));
		assert.match(out, /^1000$/m);
		assert.match(out, /s=unset/);
		assert.match(text(await b.execute("8", { command: "echo x; exit 3" })), /exited with code 3/);
		const updates: string[] = [];
		await b.execute("9", { command: "for i in 1 2 3; do echo tick$i; sleep 0.3; done" }, undefined, (u) => updates.push(text(u as never)));
		assert.ok(updates.some((u) => /tick1/.test(u)));
	});

	test("timeout kills the command's whole process group; a setsid'd child escapes", async () => {
		const m = `pg-${Date.now()}`;
		const b = createBashTool(t.guestCwd, { operations: ops.bash });
		await assert.rejects(
			b.execute("10", { command: `(exec -a ${m}-group sleep 60) & setsid bash -c 'exec -a ${m}-setsid sleep 60' & sleep 60`, timeout: 1 }),
			/timed out|timeout/i,
		);
		await new Promise((r) => setTimeout(r, 300));
		assert.equal(execSync(`pgrep -f '^${m}-group' || true`).toString().trim(), "", "same-group child killed");
		const escaped = execSync(`pgrep -f '^${m}-setsid' || true`).toString().trim();
		assert.notEqual(escaped, "", "setsid child survives (documented pi-env semantics)");
		execSync(`pkill -f '^${m}-setsid' || true`);
	});

	test("the REST backend's /proc sweep catches the setsid'd child too", async () => {
		const m = `sw-${Date.now()}`;
		const b = createBashTool(t.guestCwd, { operations: createIncusBashOps(t) });
		await assert.rejects(b.execute("11", { command: `setsid bash -c 'exec -a ${m} sleep 60' & sleep 60`, timeout: 1 }), /timeout|timed out/i);
		await new Promise((r) => setTimeout(r, 300));
		assert.equal(execSync(`pgrep -f '^${m}' || true`).toString().trim(), "");
	});

	test("closing the connection stops running commands (daemon exits on stdin EOF)", async () => {
		const m = `conn-${Date.now()}`;
		const account = { uid: 1000, gid: 1000, home: t.home, environment: { ...baseEnvironment(t), TMPDIR: path.join(t.home, "tmp") } };
		const c2 = new Connection({ transport: incusTransport(client, t.instance, async () => daemonPath, account) });
		const env2 = new RemoteExecutionEnv({ connection: c2, id: "pi-env:incus2", cwd: t.guestCwd });
		const ops2 = createEnvOps(env2, { toGuest: (p) => p, forwardEnv: () => false });
		const running = ops2.bash.exec(`exec -a ${m} sleep 60`, t.guestCwd, { onData: () => {} }).catch((e) => e);
		await new Promise((r) => setTimeout(r, 500));
		assert.notEqual(execSync(`pgrep -f '^${m}' || true`).toString().trim(), "");
		await c2.close();
		await new Promise((r) => setTimeout(r, 500));
		assert.equal(execSync(`pgrep -f '^${m}' || true`).toString().trim(), "");
		assert.ok((await running) instanceof Error);
	});
});

describe("recovery", () => {
	test("after the daemon dies and its binary is gone (snapshot restore), the next start redeploys", async () => {
		const account = { uid: 1000, gid: 1000, home: t.home, environment: { ...baseEnvironment(t), TMPDIR: path.join(t.home, "tmp") } };
		const deploy = () => deployPiEnv(client, t.instance, () => DAEMON, t);
		const c3 = new Connection({ transport: incusTransport(client, t.instance, deploy, account) });
		const ops3 = createEnvOps(new RemoteExecutionEnv({ connection: c3, id: "pi-env:incus3", cwd: t.guestCwd }), {
			toGuest: (p) => p,
			forwardEnv: () => false,
		});
		const run = async () => {
			const out: Buffer[] = [];
			const { exitCode } = await ops3.bash.exec("echo $$", t.guestCwd, { onData: (d) => out.push(d) });
			return { exitCode, out: Buffer.concat(out).toString().trim() };
		};
		assert.equal((await run()).exitCode, 0);
		// Simulate a restore: the daemon process is gone and so is its deployed binary.
		fs.rmSync(daemonPath);
		execSync(`pkill -KILL -f '^${daemonPath} serve' || true`);
		await new Promise((r) => setTimeout(r, 300));
		// Requests in flight on the lost connection fail; the next one starts (and redeploys) a daemon.
		let result: { exitCode: number | null } | undefined;
		for (let i = 0; i < 3 && !result; i++) result = await run().catch(() => undefined);
		assert.equal(result?.exitCode, 0);
		assert.ok(fs.existsSync(daemonPath), "redeployed");
		await c3.close();
	});
});

describe("speed: REST backend vs pi-env backend (same mock incusd)", () => {
	test("round trips per operation", async () => {
		const rest = { read: createIncusReadOps(t), write: createIncusWriteOps(t), edit: createIncusEditOps(t), bash: createIncusBashOps(t) };
		const file = path.join(t.guestCwd, "bench.txt");
		fs.writeFileSync(file, "x".repeat(4096));
		fs.chownSync(file, 1000, 1000);
		const time = async (n: number, fn: (i: number) => Promise<unknown>) => {
			const start = performance.now();
			for (let i = 0; i < n; i++) await fn(i);
			return (performance.now() - start) / n;
		};
		const rows: Record<string, { rest: number; pienv: number; restRequests: number }> = {};
		const bench = async (name: string, n: number, r: (i: number) => Promise<unknown>, p: (i: number) => Promise<unknown>) => {
			const before = mock.requests.length;
			const restMs = await time(n, r);
			const restRequests = (mock.requests.length - before) / n;
			const pienvMs = await time(n, p);
			rows[name] = { rest: +restMs.toFixed(2), pienv: +pienvMs.toFixed(2), restRequests };
		};
		await bench("read 4 KiB (access+readFile)", 200,
			async () => { await rest.read.access(file); await rest.read.readFile(file); },
			async () => { await ops.read.access(file); await ops.read.readFile(file); });
		await bench("write 4 KiB", 200,
			(i) => rest.write.writeFile(path.join(t.guestCwd, `w${i}.txt`), "y".repeat(4096)),
			(i) => ops.write.writeFile(path.join(t.guestCwd, `v${i}.txt`), "y".repeat(4096)));
		await bench("bash `true`", 50,
			() => rest.bash.exec("true", t.guestCwd, { onData: () => {} }),
			() => ops.bash.exec("true", t.guestCwd, { onData: () => {} }));
		console.table(rows);
		// pi-env adds no HTTP requests per operation: everything is frames on one exec stream.
		const before = mock.requests.length;
		await ops.read.readFile(file);
		await ops.bash.exec("true", t.guestCwd, { onData: () => {} });
		assert.equal(mock.requests.length, before);
	});
});
