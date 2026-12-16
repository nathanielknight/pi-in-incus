/**
 * Drives pi's real read/write/edit/bash tools (built dist of @earendil-works/pi-coding-agent)
 * through the Incus-backed operations against the mock incusd.
 *
 *   node --test test/ops.test.ts
 */

import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { createBashTool, createEditTool, createReadTool, createWriteTool } from "@earendil-works/pi-coding-agent";
import { IncusClient } from "../extension/incus-client.ts";
import {
	createIncusBashOps,
	createIncusEditOps,
	createIncusReadOps,
	createIncusWriteOps,
	type IncusTarget,
	toGuestPath,
} from "../extension/incus-ops.ts";
import { type MockIncus, startMockIncus } from "./mock-incus.ts";

const UID = 1000;
const GID = 1000;

let mock: MockIncus;
let t: IncusTarget;
let guestRoot: string;
let hostCwd: string;

const text = (r: { content: Array<{ type: string; text?: string }> }) =>
	r.content
		.filter((c) => c.type === "text")
		.map((c) => c.text)
		.join("\n");

before(async () => {
	mock = await startMockIncus();
	guestRoot = fs.mkdtempSync(path.join(os.tmpdir(), "guest-"));
	fs.chmodSync(guestRoot, 0o755);
	hostCwd = fs.mkdtempSync(path.join(os.tmpdir(), "host-"));
	const client = new IncusClient({ endpoint: mock.socketPath });
	t = {
		client,
		instance: "pi-sandbox",
		guestCwd: path.join(guestRoot, "workspace"),
		hostCwd,
		uid: UID,
		gid: GID,
		user: "agent",
		home: path.join(guestRoot, "home"),
		environment: { EXTRA: "from-config" },
		shell: "/bin/bash",
	};
	await client.mkdirp(t.instance, t.guestCwd, { uid: UID, gid: GID });
	await client.mkdirp(t.instance, t.home, { uid: UID, gid: GID });
});

after(async () => {
	t.client.close();
	await mock.close();
});

describe("path mapping", () => {
	test("relative, guest-absolute and host-absolute paths", () => {
		const m = { guestCwd: "/workspace", hostCwd: "/home/me/proj" };
		assert.equal(toGuestPath(m, "src/a.ts"), "/workspace/src/a.ts");
		assert.equal(toGuestPath(m, "/workspace/b"), "/workspace/b");
		assert.equal(toGuestPath(m, "/home/me/proj/src/c.ts"), "/workspace/src/c.ts");
		assert.equal(toGuestPath(m, "/etc/os-release"), "/etc/os-release");
		assert.equal(toGuestPath(m, "../etc/passwd"), "/etc/passwd");
	});
});

describe("write / read / edit tools", () => {
	test("write creates parent directories and owns the file as the agent user", async () => {
		const tool = createWriteTool(t.guestCwd, { operations: createIncusWriteOps(t) });
		const r = await tool.execute("1", { path: "src/deep/hello.txt", content: "line one\nline two\nline three\n" });
		assert.match(text(r), /Successfully wrote/);
		const file = path.join(t.guestCwd, "src/deep/hello.txt");
		const st = fs.statSync(file);
		assert.equal(fs.readFileSync(file, "utf8"), "line one\nline two\nline three\n");
		assert.equal(st.uid, UID);
		assert.equal(st.mode & 0o777, 0o644);
		assert.equal(fs.statSync(path.dirname(file)).uid, UID);
	});

	test("read returns content (offset/limit honoured)", async () => {
		const tool = createReadTool(t.guestCwd, { operations: createIncusReadOps(t) });
		const all = text(await tool.execute("2", { path: "src/deep/hello.txt" }));
		assert.match(all, /line one/);
		assert.match(all, /line three/);
		const part = text(await tool.execute("3", { path: "src/deep/hello.txt", offset: 2, limit: 1 }));
		assert.match(part, /line two/);
		assert.doesNotMatch(part, /line one/);
	});

	test("read accepts a host-absolute path and maps it into the guest", async () => {
		const tool = createReadTool(t.guestCwd, { operations: createIncusReadOps(t) });
		const out = text(await tool.execute("4", { path: path.join(hostCwd, "src/deep/hello.txt") }));
		assert.match(out, /line two/);
	});

	test("read of a directory fails", async () => {
		await assert.rejects(createReadTool(t.guestCwd, { operations: createIncusReadOps(t) }).execute("6b", { path: "." }), /EISDIR/);
	});

	test("read of a missing file fails", async () => {
		const tool = createReadTool(t.guestCwd, { operations: createIncusReadOps(t) });
		await assert.rejects(tool.execute("5", { path: "nope.txt" }), /nope\.txt|ENOENT|not found/i);
	});

	test("read follows symlinks", async () => {
		fs.symlinkSync("src/deep/hello.txt", path.join(t.guestCwd, "link.txt"));
		const tool = createReadTool(t.guestCwd, { operations: createIncusReadOps(t) });
		assert.match(text(await tool.execute("5b", { path: "link.txt" })), /line three/);
	});

	test("read detects images by magic bytes", async () => {
		// 1x1 transparent PNG
		const png = Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
			"base64",
		);
		await t.client.writeFile(t.instance, path.join(t.guestCwd, "pixel.dat"), png);
		const ops = createIncusReadOps(t);
		assert.equal(await ops.detectImageMimeType?.(path.join(t.guestCwd, "pixel.dat")), "image/png");
		assert.equal(await ops.detectImageMimeType?.(path.join(t.guestCwd, "src/deep/hello.txt")), null);
		const tool = createReadTool(t.guestCwd, { operations: ops });
		const r = await tool.execute("6", { path: "pixel.dat" });
		assert.ok(r.content.some((c) => c.type === "image"), "expected an image block");
	});

	test("edit replaces text and keeps the file's mode", async () => {
		const file = path.join(t.guestCwd, "src/deep/hello.txt");
		fs.chmodSync(file, 0o640);
		const tool = createEditTool(t.guestCwd, { operations: createIncusEditOps(t) });
		const r = await tool.execute("7", {
			path: "src/deep/hello.txt",
			edits: [{ oldText: "line two", newText: "LINE 2" }],
		});
		assert.match(text(r), /Successfully replaced/);
		assert.equal(fs.readFileSync(file, "utf8"), "line one\nLINE 2\nline three\n");
		assert.equal(fs.statSync(file).mode & 0o777, 0o640);
	});

	test("edit refuses a file the agent user cannot write", { skip: process.getuid?.() !== 0 && "needs root" }, async () => {
		const file = path.join(t.guestCwd, "root-owned.txt");
		fs.writeFileSync(file, "locked\n");
		fs.chmodSync(file, 0o644); // owned by root (uid 0), agent is 1000
		const tool = createEditTool(t.guestCwd, { operations: createIncusEditOps(t) });
		await assert.rejects(
			tool.execute("8", { path: "root-owned.txt", edits: [{ oldText: "locked", newText: "open" }] }),
			/EACCES|permission/i,
		);
		assert.equal(fs.readFileSync(file, "utf8"), "locked\n");
	});
});

describe("bash tool", () => {
	const bash = () => createBashTool(t.guestCwd, { operations: createIncusBashOps(t) });

	test("runs in the guest cwd as the agent user with a clean environment", async () => {
		process.env.SUPER_SECRET_HOST_TOKEN = "leak-me";
		const r = await bash().execute("9", {
			command: 'pwd; id -u; id -g; echo "home=$HOME extra=$EXTRA secret=${SUPER_SECRET_HOST_TOKEN:-unset}"; echo err >&2',
		});
		const out = text(r);
		assert.match(out, new RegExp(t.guestCwd.replace(/[/.]/g, "\\$&")));
		assert.match(out, /^1000$/m);
		assert.match(out, /home=.*\/home extra=from-config secret=unset/);
		assert.match(out, /err/);
	});

	test("non-zero exit codes are reported as errors with output", async () => {
		const r = await bash().execute("10", { command: "echo before; exit 7" });
		assert.match(text(r), /before[\s\S]*exited with code 7/);
	});

	test("stdin is closed (commands reading stdin do not hang)", async () => {
		const r = await bash().execute("11", { command: "cat; echo done-reading" });
		assert.match(text(r), /done-reading/);
	});

	test("a background child does not hold the command open", async () => {
		const start = Date.now();
		const r = await bash().execute("11b", { command: "sleep 5 & echo started; exit 3" });
		assert.match(text(r), /^started[\s\S]*exited with code 3/);
		assert.ok(Date.now() - start < 900, `took ${Date.now() - start}ms`);
	});

	test("streams output updates while running", async () => {
		const updates: string[] = [];
		await bash().execute("12", { command: "for i in 1 2 3; do echo tick$i; sleep 0.3; done" }, undefined, (u) =>
			updates.push(text(u as never)),
		);
		assert.ok(updates.length >= 1, "expected streamed updates");
		assert.ok(updates.some((u) => /tick1/.test(u)));
	});

	test("timeout kills the command and its background children", async () => {
		const marker = `sleeper-${Date.now()}`;
		const started = Date.now();
		await assert.rejects(
			bash().execute("13", { command: `(exec -a ${marker} sleep 60) & sleep 60`, timeout: 1 }),
			/timed out|timeout/i,
		);
		assert.ok(Date.now() - started < 10_000, "should return promptly");
		await new Promise((r) => setTimeout(r, 300));
		const left = execSync(`pgrep -f '^${marker}' || true`).toString().trim();
		assert.equal(left, "", "background child should have been swept");
	});

	test("commands start in their own scope, through systemd-run as root", async () => {
		await bash().execute("14s", { command: "true" });
		const post = mock.execs.slice(-1)[0];
		assert.ok(post, "expected an exec");
		assert.deepEqual(post.command.slice(0, 4), ["/usr/bin/systemd-run", "--scope", "--quiet", "--collect"]);
		assert.match(post.command[4] as string, /^--unit=pi-exec-[0-9a-f-]{36}\.scope$/);
		assert.deepEqual(post.command.slice(5, 8), [`--uid=${UID}`, `--gid=${GID}`, "--"]);
		assert.equal(post.user, 0);
	});

	test("abort signal stops the command", async () => {
		const ac = new AbortController();
		setTimeout(() => ac.abort(), 300);
		const started = Date.now();
		await assert.rejects(bash().execute("14", { command: "sleep 30" }, ac.signal), /abort/i);
		assert.ok(Date.now() - started < 10_000);
	});

	test("large output is truncated by pi, not lost", async () => {
		const r = await bash().execute("15", { command: "seq 1 50000" });
		const out = text(r);
		assert.match(out, /50000/);
		assert.match(out, /Truncated|truncated|Full output/);
	});
});

describe("protocol details", () => {
	test("a failed operation reports the server's error", async () => {
		await assert.rejects(t.client.exec(t.instance, ["/no/such/command"]), /ENOENT/);
	});

	test("exec uses wait-for-websocket and the operations wait endpoint", async () => {
		const res = await t.client.execCapture(t.instance, ["/bin/sh", "-c", "printf hi; printf oops >&2; exit 3"]);
		assert.deepEqual(res, { exitCode: 3, stdout: "hi", stderr: "oops" });
		assert.ok(mock.requests.some((r) => r.startsWith("POST /1.0/instances/pi-sandbox/exec")));
		assert.ok(mock.requests.some((r) => /^GET \/1\.0\/operations\/[^/]+\/wait/.test(r)));
		assert.ok(mock.requests.some((r) => /^WS \/1\.0\/operations\/[^/]+\/websocket/.test(r)));
	});

	test("stdin data is delivered before EOF", async () => {
		const res = await t.client.execCapture(t.instance, ["/bin/sh", "-c", "wc -c"], { stdin: Buffer.from("12345") });
		assert.equal(res.stdout.trim(), "5");
	});

	test("snapshots", async () => {
		await t.client.createSnapshot(t.instance, "before-agent");
		assert.deepEqual(await t.client.listSnapshots(t.instance), ["before-agent"]);
		await t.client.restoreSnapshot(t.instance, "before-agent");
		assert.deepEqual(mock.instance.restored, ["before-agent"]);
	});

	test("missing instance gives a clear error", async () => {
		await assert.rejects(t.client.getInstance("nope"), /Instance not found/);
	});
});
