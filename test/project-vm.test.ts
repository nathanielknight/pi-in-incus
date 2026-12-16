/**
 * Per-project VMs (extension/project-vm.ts) against the mock incusd, with real bind mounts standing
 * in for virtiofs and real bindfs for the project view.
 *   node --test test/project-vm.test.ts      (as root; the mount tests need bindfs and /dev/fuse)
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { IncusClient } from "../extension/incus-client.ts";
import { allowProjectDir, checkProjectDir, ensureProjectVm, PROJECT_DIR_KEY, projectVmName } from "../extension/project-vm.ts";
import { startMockIncus } from "./mock-incus.ts";

const haveBindfs = spawnSync("sh", ["-c", "command -v bindfs && test -c /dev/fuse"]).status === 0;
const agent = { uid: 1000, gid: 1000, home: "/home/agent" };

test("VM names: stable per path, valid Incus names, distinct for same-named directories", () => {
	const a = projectVmName("/home/u/code/My Project!");
	assert.equal(a, projectVmName("/home/u/code/My Project!/"));
	assert.match(a, /^pi-my-project-[0-9a-f]{8}$/);
	assert.notEqual(projectVmName("/home/u/a/app"), projectVmName("/home/u/b/app"));
	const long = projectVmName(`/x/${"a".repeat(200)}`);
	assert.ok(long.length <= 63 && /^[a-z][a-z0-9-]*[a-z0-9]$/.test(long), long);
	assert.match(projectVmName("/home/u/___"), /^pi-root-[0-9a-f]{8}$/);
});

test("project directories that would cover guest system paths are refused", () => {
	for (const bad of ["/", "/tmp", "/home", "/etc/foo", "/usr/src/linux", "/var/www/site", "/home/agent/proj", "/mnt/pi-share/x"]) {
		assert.throws(() => checkProjectDir(bad, agent.home), /can't be mounted at the same path/, bad);
	}
	for (const good of ["/home/u/code/proj", "/tmp/scratch", "/srv/app", "/Users/me/p"]) checkProjectDir(good, agent.home);
});

test("the directory pi starts in is added to the project's allowed disk paths, if the client may", async () => {
	const mock = await startMockIncus({ name: "pi-template", exists: false });
	const client = new IncusClient({ endpoint: mock.socketPath, project: "pi-agents" });
	const restricted = { restricted: "true", "restricted.devices.disk": "allow", "restricted.devices.disk.paths": "/home/u" };
	mock.host.projects["pi-agents"] = { name: "pi-agents", config: { ...restricted } };
	const paths = () => mock.host.projects["pi-agents"].config["restricted.devices.disk.paths"];
	try {
		// Already covered (including the root itself): nothing to do.
		assert.equal(await allowProjectDir(client, "/home/u/code/p"), false);
		assert.equal(await allowProjectDir(client, "/home/u"), false);
		assert.equal(await allowProjectDir(client, "/home/user2/p"), true, "a sibling sharing a string prefix is not covered");
		// Outside the roots: the directory itself is added, not its parent; once.
		const log: string[] = [];
		assert.equal(await allowProjectDir(client, "/srv/app", (m) => log.push(m)), true);
		assert.equal(paths(), "/home/u,/home/user2/p,/srv/app");
		assert.equal(await allowProjectDir(client, "/srv/app"), false);
		assert.equal(await allowProjectDir(client, "/srv/other"), true);
		assert.match(log[0], /allowed \/srv\/app/);

		// A client that can't edit the project (restricted certificate) changes nothing.
		mock.host.projectsReadOnly = true;
		assert.equal(await allowProjectDir(client, "/data/x"), false);
		assert.equal(paths(), "/home/u,/home/user2/p,/srv/app,/srv/other");
		mock.host.projectsReadOnly = false;

		// Stricter or absent disk policies are left alone.
		for (const config of [{ ...restricted, "restricted.devices.disk": "managed" }, { ...restricted, restricted: "false" }, { ...restricted, "restricted.devices.disk.paths": "" }]) {
			mock.host.projects["pi-agents"].config = { ...config };
			assert.equal(await allowProjectDir(client, "/data/x"), false);
			assert.deepEqual(mock.host.projects["pi-agents"].config, config);
		}
		delete mock.host.projects["pi-agents"];
		assert.equal(await allowProjectDir(client, "/data/x"), false, "project not readable");
	} finally {
		client.close();
		await mock.close();
	}
});

test("widening the allowed paths keeps the rest of the config, on a project that has instances", async () => {
	// The template exists, so Incus refuses any request that would change a features.* key.
	const mock = await startMockIncus({ name: "pi-template" });
	const client = new IncusClient({ endpoint: mock.socketPath, project: "pi-agents" });
	const config = {
		"features.networks": "false",
		"features.profiles": "true",
		restricted: "true",
		"restricted.devices.disk": "allow",
		"restricted.devices.disk.paths": "/home/u",
	};
	mock.host.projects["pi-agents"] = { name: "pi-agents", description: "pi", config: { ...config } };
	try {
		const log: string[] = [];
		assert.equal(await allowProjectDir(client, "/srv/app", (m) => log.push(m)), true, log.join("\n"));
		assert.deepEqual(mock.host.projects["pi-agents"].config, { ...config, "restricted.devices.disk.paths": "/home/u,/srv/app" });
		assert.equal(mock.host.projects["pi-agents"].description, "pi");

		// Someone else edits the project between the read and the write: the write is refused, and said so.
		await assert.rejects(
			client.updateProjectConfig("pi-agents", () => {
				mock.host.projects["pi-agents"].config["limits.instances"] = "5";
				return { "restricted.devices.disk.paths": "/x" };
			}),
			/ETag/,
		);
		assert.equal(mock.host.projects["pi-agents"].config["restricted.devices.disk.paths"], "/home/u,/srv/app");

		// A failed write is logged, not just dropped.
		mock.host.projectsReadOnly = true;
		log.length = 0;
		assert.equal(await allowProjectDir(client, "/data/x", (m) => log.push(m)), false);
		assert.match(log[0], /could not add \/data\/x .*Forbidden/);
	} finally {
		client.close();
		await mock.close();
	}
});

test("no template yet: a clear error pointing at /incus-setup", async () => {
	const mock = await startMockIncus({ name: "pi-template", exists: false });
	const client = new IncusClient({ endpoint: mock.socketPath, project: "pi-agents" });
	try {
		await assert.rejects(ensureProjectVm(client, { dir: "/home/u/code/p", agent }), /no template VM "pi-template".*Run \/incus-setup/);
	} finally {
		client.close();
		await mock.close();
	}
});

test("first session clones the template and mounts the project at its own path; later sessions reuse it", { skip: !haveBindfs && "needs bindfs and /dev/fuse" }, async () => {
	const mock = await startMockIncus({ name: "pi-template", status: "Stopped", mountDisks: true });
	mock.instance.snapshots.push("clean-base");
	const client = new IncusClient({ endpoint: mock.socketPath, project: "pi-agents" });
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pvm-"));
	fs.chmodSync(root, 0o755);
	const dir = path.join(root, "myproj"); // the user's project, owned by the host user (1234)
	const shareMount = path.join(root, "mnt-pi-share"); // stands in for /mnt/pi-share in the guest
	fs.mkdirSync(dir);
	fs.writeFileSync(path.join(dir, "README.md"), "hello\n");
	fs.chownSync(dir, 1234, 1234);
	const log: string[] = [];
	try {
		const vm = await ensureProjectVm(client, { dir, agent, shareMount, log: (m) => log.push(m) });
		assert.equal(vm.name, projectVmName(dir));
		assert.equal(vm.created, true);

		const clone = mock.instances.get(vm.name)!;
		const post = mock.host.bodies.find((b) => b.request === "POST /1.0/instances?project=pi-agents")?.body as Record<string, unknown>;
		assert.deepEqual(post.source, { type: "copy", source: "pi-template/clean-base" });
		assert.deepEqual(clone.devices.project, { type: "disk", source: dir, path: shareMount });
		assert.equal(clone.config[PROJECT_DIR_KEY], dir);
		assert.equal(clone.status, "Running");
		assert.deepEqual(clone.snapshots, ["clean-base"], "the clone gets its own pristine snapshot");
		assert.equal(mock.instance.status, "Stopped", "the template is not started");
		assert.ok(log.some((l) => l.includes("clone of pi-template/clean-base")));

		// The project is visible at its own path, as the agent's...
		assert.equal(spawnSync("mountpoint", ["-q", dir]).status, 0);
		assert.equal(fs.readFileSync(path.join(dir, "README.md"), "utf8"), "hello\n");
		assert.equal(fs.statSync(path.join(dir, "README.md")).uid, 1000);
		// ...and what guest root creates there lands as the host user's.
		const r = await client.execCapture(vm.name, ["/bin/sh", "-c", `mkdir -p ${dir}/build/out && touch ${dir}/build/out/a.o`], {
			environment: { PATH: "/usr/bin:/bin" },
		});
		assert.equal(r.exitCode, 0, r.stderr);
		assert.equal(fs.statSync(path.join(shareMount, "build/out/a.o")).uid, 1234);

		// Second session: same VM, nothing re-created, no second snapshot.
		const posts = mock.host.bodies.length;
		const again = await ensureProjectVm(client, { dir, agent, shareMount });
		assert.deepEqual(again, { name: vm.name, type: "virtual-machine", created: false, allowed: false });
		assert.equal(mock.host.bodies.length, posts);
		assert.deepEqual(clone.snapshots, ["clean-base"]);

		// After a stop (e.g. host reboot) the next session starts it and re-mounts the view.
		spawnSync("umount", [dir]);
		await client.setState(vm.name, "stop");
		await ensureProjectVm(client, { dir, agent, shareMount });
		assert.equal(clone.status, "Running");
		assert.equal(spawnSync("mountpoint", ["-q", dir]).status, 0);

		// The VM can't be pointed at another directory by name.
		const other = path.join(root, "other");
		fs.mkdirSync(other);
		await assert.rejects(ensureProjectVm(client, { dir: other, name: vm.name, agent, shareMount }), /belongs to .*myproj/);
	} finally {
		spawnSync("umount", [dir]);
		client.close();
		await mock.close();
	}
});

test("an existing VM without the project device (named explicitly) gets it attached", { skip: !haveBindfs && "needs bindfs and /dev/fuse" }, async () => {
	const mock = await startMockIncus({ name: "my-vm", status: "Running", mountDisks: true });
	const client = new IncusClient({ endpoint: mock.socketPath, project: "pi-agents" });
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pvm-"));
	const dir = path.join(root, "proj");
	const shareMount = path.join(root, "mnt-pi-share");
	fs.mkdirSync(dir);
	try {
		const vm = await ensureProjectVm(client, { dir, name: "my-vm", agent, shareMount });
		assert.equal(vm.created, false);
		assert.deepEqual(mock.instance.devices.project, { type: "disk", source: dir, path: shareMount });
		assert.equal(mock.instance.config[PROJECT_DIR_KEY], dir);
		assert.equal(spawnSync("mountpoint", ["-q", dir]).status, 0);
	} finally {
		spawnSync("umount", [dir]);
		client.close();
		await mock.close();
	}
});

test("a share that never appears fails closed", async () => {
	const mock = await startMockIncus({ name: "pi-template", status: "Stopped" }); // no mountDisks
	mock.instance.snapshots.push("clean-base");
	const client = new IncusClient({ endpoint: mock.socketPath, project: "pi-agents" });
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pvm-"));
	const dir = path.join(root, "proj");
	fs.mkdirSync(dir);
	try {
		await assert.rejects(
			ensureProjectVm(client, { dir, agent, shareMount: path.join(root, "never-mounted") }),
			/is not mounted in VM .*Check the "project" disk device/,
		);
	} finally {
		client.close();
		await mock.close();
	}
});
