/**
 * pi's real tools against a real Incus VM. Opt-in; needs `node extension/setup.ts create` first.
 *
 *   PI_INCUS_REAL_DIR=<host dir under an --allow root> node --test test/real-incus.test.ts
 *
 * Creates (or reuses) the project VM for that directory and leaves it running. Files the tests
 * make are kept in a fresh subdirectory, which is removed at the end.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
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
} from "../extension/incus-ops.ts";
import { ensureProjectVm } from "../extension/project-vm.ts";
import { connectionFromEnv } from "../extension/setup.ts";
import { ensureWorkspaceView, SHARE_MOUNT } from "../extension/workspace-share.ts";

const DIR = process.env.PI_INCUS_REAL_DIR;
const agent = { uid: 1000, gid: 1000, home: "/home/agent" };

const text = (r: { content: Array<{ type: string; text?: string }> }) =>
	r.content.map((c) => c.text ?? "").join("\n");

describe("real Incus VM", { skip: !DIR && "set PI_INCUS_REAL_DIR" }, () => {
	let t: IncusTarget;
	let dir: string;
	let work: string; // scratch subdirectory, same path on host and guest
	let owner: fs.Stats;
	const bash = (command: string, timeout = 60) =>
		createBashTool(dir, { operations: createIncusBashOps(t) }).execute("b", { command, timeout });
	const sh = async (command: string, timeout?: number) => text(await bash(command, timeout)).trim();

	before(async () => {
		dir = fs.realpathSync(DIR as string);
		owner = fs.statSync(dir);
		const client = new IncusClient({ ...connectionFromEnv(), project: process.env.PI_INCUS_PROJECT || "pi-agents" });
		const start = Date.now();
		const vm = await ensureProjectVm(client, { dir, agent, log: (m) => console.log(`${Date.now() - start}ms ${m}`) });
		console.log(`${Date.now() - start}ms ready (created: ${vm.created})`);
		t = { client, instance: vm.name, guestCwd: dir, hostCwd: dir, user: "agent", ...agent, environment: {}, shell: "/bin/bash" };
		work = fs.mkdtempSync(path.join(dir, "real-test-"));
	});

	after(() => {
		if (work) fs.rmSync(work, { recursive: true, force: true });
		t?.client.close();
	});

	test("bash runs in the VM, as the agent, in the project directory", async () => {
		const out = (await sh("id -un; pwd; systemd-detect-virt; sudo -n id -un")).split("\n");
		assert.deepEqual(out, ["agent", dir, "kvm", "root"]);
	});

	test("write, read and edit act on the host's files", async () => {
		const file = path.join(work, "a/b/hello.txt");
		await createWriteTool(dir, { operations: createIncusWriteOps(t) }).execute("w", { path: file, content: "one\ntwo\n" });
		assert.equal(fs.readFileSync(file, "utf8"), "one\ntwo\n");
		fs.chmodSync(file, 0o755);
		await createEditTool(dir, { operations: createIncusEditOps(t) }).execute("e", {
			path: file,
			edits: [{ oldText: "two", newText: "2" }],
		});
		assert.equal(fs.readFileSync(file, "utf8"), "one\n2\n");
		assert.equal(fs.statSync(file).mode & 0o777, 0o755, "edit keeps the mode");
		const read = await createReadTool(dir, { operations: createIncusReadOps(t) }).execute("r", { path: file });
		assert.match(text(read), /one\n2/);
		for (const p of [file, path.dirname(file)]) assert.equal(fs.statSync(p).uid, owner.uid, p);
	});

	test("overwriting with shorter content truncates", async () => {
		const file = path.join(work, "shrink.txt");
		fs.writeFileSync(file, "x".repeat(10_000));
		await createWriteTool(dir, { operations: createIncusWriteOps(t) }).execute("w", { path: file, content: "short" });
		assert.equal(fs.readFileSync(file, "utf8"), "short");
	});

	test("read: missing files, directories and symlinks", async () => {
		const read = createReadTool(dir, { operations: createIncusReadOps(t) });
		await assert.rejects(read.execute("r", { path: path.join(work, "nope") }));
		await assert.rejects(read.execute("r", { path: work }), /EISDIR/);
		fs.writeFileSync(path.join(work, "target.txt"), "via link");
		fs.symlinkSync("target.txt", path.join(work, "link.txt"));
		assert.match(text(await read.execute("r", { path: path.join(work, "link.txt") })), /via link/);
		assert.match(text(await read.execute("r", { path: "/etc/os-release" })), /Ubuntu/);
	});

	test("files created with sudo belong to the host owner", async () => {
		await sh(`sudo mkdir -p '${work}/root/x' && echo 1 | sudo tee '${work}/root/x/f' && sudo chown -R root:root '${work}/root'`);
		for (const p of ["root", "root/x", "root/x/f"]) {
			const st = fs.statSync(path.join(work, p));
			assert.deepEqual([st.uid, st.gid], [owner.uid, owner.gid], p);
		}
		await sh(`rm -r '${work}/root'`);
		assert.equal(fs.existsSync(path.join(work, "root")), false);
	});

	test("exit codes, stderr and large output", async () => {
		assert.match(await sh("echo oops >&2; exit 7"), /oops[\s\S]*exited with code 7/);
		assert.equal(await sh("head -c 5000000 /dev/zero | wc -c"), "5000000");
		assert.match(await sh("seq 1 200000"), /200000/);
	});

	test("timeout kills the command and its background children", async () => {
		const start = Date.now();
		await assert.rejects(bash("sleep 4242 & sleep 4242", 2), /timed out|timeout/i);
		assert.ok(Date.now() - start < 15_000, `took ${Date.now() - start}ms`);
		assert.equal(await sh("pgrep -xc sleep || true"), "0");
	});

	test("each command runs in its own systemd scope", async () => {
		const [a, b] = [await sh("cat /proc/self/cgroup"), await sh("cat /proc/self/cgroup")];
		assert.match(a, /\/pi-exec-[0-9a-f-]{36}\.scope$/);
		assert.notEqual(a, b);
	});

	test("timeout also kills children that cleared their environment", async () => {
		await assert.rejects(bash("env -i sleep 4343 & setsid sleep 4343 & sleep 4343", 2), /timed out|timeout/i);
		assert.equal(await sh("pgrep -xc sleep || true"), "0");
	});

	test("a background process does not hold the command open", async () => {
		const start = Date.now();
		assert.equal(await sh("python3 -m http.server 8123 & echo started"), "started");
		const took = Date.now() - start;
		assert.ok(took < 3000, `took ${took}ms`);
		// ...and it keeps running, like a dev server under stock pi.
		await new Promise((r) => setTimeout(r, 1000));
		assert.equal(await sh("curl -s -o /dev/null -w '%{http_code}' http://localhost:8123; pkill -f '[h]ttp.server'"), "200");
	});

	test("the host outside the project is not visible", async () => {
		assert.deepEqual((await sh(`ls -A '${path.dirname(dir)}'`)).split("\n"), [path.basename(dir)]);
	});

	test("egress: the internet works, private ranges do not", async () => {
		assert.match(await sh("curl -sS -m 20 -o /dev/null -w '%{http_code}' https://github.com"), /^[23]/);
		const gateway = await sh("ip -4 route show default | awk '{print $3}'");
		// 7 = refused, 28 = timed out. A refusal may come from the ACL or from a closed port, so the
		// nft rules are the authority; this catches an open path.
		for (const url of [`http://${gateway}:22`, "http://192.168.1.1", "http://169.254.169.254"]) {
			const code = await sh(`curl -s -m 5 -o /dev/null '${url}'; echo $?`);
			assert.match(code, /^(7|28)$/, `${url}: curl exit ${code}`);
		}
	});

	test("restore resets the VM, keeps the project files and can be re-mounted", async (ctx) => {
		fs.writeFileSync(path.join(work, "keep.txt"), "kept");
		await sh("sudo touch /etc/dirty");
		try {
			await t.client.restoreSnapshot(t.instance, "clean-base");
		} catch (e) {
			if (!/only the first restore works/.test((e as Error).message)) throw e;
			return ctx.skip("this VM was restored before (Incus bug); delete it to run this test");
		}
		await t.client.waitForAgent(t.instance);
		assert.equal(await ensureWorkspaceView(t.client, t.instance, agent, { share: SHARE_MOUNT, view: dir }), true);
		assert.equal(await sh(`test -e /etc/dirty || echo clean; cat '${work}/keep.txt'`), "clean\nkept");
	});
});
