/**
 * Host checks and VM provisioning (extension/setup.ts) against the mock incusd.
 *   node --test test/setup.test.ts
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkHost, createSandbox, defaultSetupOptions, parseSetupArgs, profileDefinition } from "../extension/setup.ts";
import { IncusClient } from "../extension/incus-client.ts";
import { ensureWorkspaceView } from "../extension/workspace-share.ts";
import { type MockIncus, startMockIncus } from "./mock-incus.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const setupCli = path.join(here, "../extension/setup.ts");
// An allowed root that exists (the checks verify it).
const codeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "code-root-"));

async function withMock(fn: (mock: MockIncus, marker: string) => Promise<void>, opts: { exists?: boolean } = {}) {
	const mock = await startMockIncus({ name: "pi-template", status: "Stopped", exists: opts.exists ?? false });
	const marker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "setup-")), "pi-agent-ready");
	// Simulate cloud-init: the ready marker appears a little after the first boot.
	mock.instance.onStart = () => setTimeout(() => fs.writeFileSync(marker, ""), 300);
	try {
		await fn(mock, marker);
	} finally {
		await mock.close();
	}
}

const byName = (checks: { name: string; status: string; detail: string }[]) => Object.fromEntries(checks.map((c) => [c.name, c]));

test("check: a healthy host passes and lists what would be created", async () => {
	await withMock(async (mock) => {
		const report = await checkHost({ endpoint: mock.socketPath }, defaultSetupOptions());
		assert.equal(report.ok, true);
		assert.equal(report.pool, "default");
		const c = byName(report.checks);
		for (const k of ["connection", "version", "api extensions", "virtual machines", "firewall", "storage pool"]) {
			assert.equal(c[k]?.status, "ok", `${k}: ${c[k]?.detail}`);
		}
		assert.equal(c["network pibr0"]?.detail, "will be created");
		assert.equal(c["bridge netfilter"], undefined, "not needed without IPv6");
		assert.equal(c["project pi-agents"]?.detail, "will be created");
		assert.equal(c["template pi-template"]?.detail, "will be created");
		assert.equal(c["allowed directories"]?.status, "ok");
		// Checks never write anything.
		assert.equal(mock.host.bodies.length, 0);
	});
});

test("check: missing socket, old version, no KVM, xtables, no bridge, low disk", async () => {
	const nothing = await checkHost({ endpoint: "/nonexistent/unix.socket" }, defaultSetupOptions());
	assert.equal(nothing.ok, false);
	assert.match(byName(nothing.checks).connection?.detail ?? "", /no Incus daemon.*incus admin init/);

	await withMock(async (mock) => {
		mock.host.server.environment = { driver: "lxc", firewall: "xtables", server_version: "5.21" };
		mock.host.server.api_extensions = mock.host.server.api_extensions.filter((x) => x !== "network_acl");
		mock.host.pools[0]!.space = { used: 90 * 1024 ** 3, total: 100 * 1024 ** 3 };
		delete mock.host.networks.incusbr0;
		const report = await checkHost({ endpoint: mock.socketPath }, defaultSetupOptions({ network: "incusbr0" }));
		const c = byName(report.checks);
		assert.equal(report.ok, false);
		assert.equal(c.version?.status, "fail");
		assert.match(c["api extensions"]?.detail ?? "", /network_acl/);
		assert.match(c["virtual machines"]?.detail ?? "", /no QEMU driver/);
		assert.equal(c.firewall?.status, "fail");
		assert.equal(c["storage pool"]?.status, "warn");
		assert.match(c.network?.detail ?? "", /not found/);
		await assert.rejects(createSandbox({ endpoint: mock.socketPath }, defaultSetupOptions()), /host checks failed/);
		assert.equal(mock.host.bodies.length, 0, "a failed check creates nothing");
	});

	await withMock(async (mock) => {
		mock.host.server.auth = "untrusted";
		const report = await checkHost({ endpoint: mock.socketPath }, defaultSetupOptions());
		assert.match(byName(report.checks).connection?.detail ?? "", /not trusted/);
	});
});

test("check: br_netfilter missing, off and on", async () => {
	await withMock(async (mock) => {
		const bridgeSysctls = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-"));
		const check = async () =>
			byName((await checkHost({ endpoint: mock.socketPath }, defaultSetupOptions({ network: "incusbr0", bridgeSysctls }))).checks)["bridge netfilter"];
		assert.match((await check())?.detail ?? "", /modprobe br_netfilter/);
		fs.writeFileSync(path.join(bridgeSysctls, "bridge-nf-call-ip6tables"), "0\n");
		assert.equal((await check())?.status, "warn");
		fs.writeFileSync(path.join(bridgeSysctls, "bridge-nf-call-ip6tables"), "1\n");
		assert.equal((await check())?.status, "ok");
	});
});

test("create: provisions project, ACL, profile and template VM, waits for cloud-init, snapshots, stops it", async () => {
	await withMock(async (mock, marker) => {
		const log: string[] = [];
		const opts = defaultSetupOptions({ readyMarker: marker, allow: [codeRoot] });
		const result = await createSandbox({ endpoint: mock.socketPath }, opts, (m) => log.push(m));
		assert.deepEqual(result.created, ["project pi-agents", "ACL pi-egress", "network pibr0", "profile pi-agent", "template pi-template", "snapshot clean-base"]);
		assert.deepEqual(result.kept, []);

		const project = mock.host.projects["pi-agents"]!.config;
		assert.equal(project.restricted, "true");
		// Host directories may be mounted only from under the allowed roots.
		assert.equal(project["restricted.devices.disk"], "allow");
		assert.equal(project["restricted.devices.disk.paths"], codeRoot);
		assert.equal(project["limits.cpu"], undefined, "no project-wide caps that count stopped VMs");
		assert.equal(project["restricted.snapshots"], "allow");
		assert.equal(project["restricted.networks.access"], "pibr0");

		const acl = mock.host.acls["pi-egress"] as { egress: Record<string, string>[] };
		assert.ok(acl.egress.every((r) => r.state === "enabled"));
		assert.deepEqual(
			acl.egress.filter((r) => r.action === "reject").map((r) => r.destination),
			["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "100.64.0.0/10", "fc00::/7", "fe80::/10"],
		);

		// The profile and instance live in the project; the ACL in the default project.
		const req = (prefix: string) => mock.host.bodies.find((b) => b.request.startsWith(prefix));
		assert.ok(req("POST /1.0/network-acls")?.request.endsWith("/1.0/network-acls"));
		const profile = req("POST /1.0/profiles?project=pi-agents")?.body as {
			config: Record<string, string>;
			devices: Record<string, Record<string, string>>;
		};
		assert.match(profile.config["cloud-init.user-data"] ?? "", /^#cloud-config/);
		assert.equal(profile.devices.root?.pool, "default");
		assert.equal(profile.devices.eth0?.["security.acls"], undefined, "Incus 6.0 can't find a NIC's ACL from this project");
		const net = mock.host.networks.pibr0?.config;
		assert.equal(net?.["security.acls"], "pi-egress");
		assert.equal(net?.["security.acls.default.egress.action"], "reject");
		assert.equal(profile.devices.eth0?.["security.port_isolation"], "true");
		assert.equal(profile.devices.eth0?.network, "pibr0");
		assert.equal(profile.devices.eth0?.["security.ipv6_filtering"], undefined, "needs br_netfilter; pibr0 has no IPv6");
		assert.equal(mock.host.networks.pibr0?.config?.["ipv6.address"], "none");
		const shared = profileDefinition({ ...opts, network: "incusbr0" }, "default", true).devices.eth0 as Record<string, string>;
		assert.equal(shared["security.ipv6_filtering"], "true");
		assert.equal(shared["security.acls"], "pi-egress", "never without the ACL");
		const inst = req("POST /1.0/instances?project=pi-agents")?.body as Record<string, unknown>;
		assert.equal(inst.type, "virtual-machine");
		assert.deepEqual(inst.profiles, ["pi-agent"]);
		assert.deepEqual(inst.source, {
			type: "image",
			alias: "ubuntu/24.04/cloud",
			server: "https://images.linuxcontainers.org",
			protocol: "simplestreams",
			mode: "pull",
		});

		assert.equal(mock.instance.status, "Stopped", "the template is only for cloning");
		assert.deepEqual(mock.instance.snapshots, ["clean-base"]);
		// The snapshot was taken only after cloud-init's marker existed.
		const snapAt = mock.requests.findIndex((r) => r.startsWith("POST /1.0/instances/pi-template/snapshots"));
		const execs = mock.requests.slice(0, snapAt).filter((r) => r.startsWith("POST /1.0/instances/pi-template/exec"));
		assert.ok(execs.length >= 2, "waited for the agent and for the marker");
		assert.ok(log.some((l) => l.includes("waiting for cloud-init")));

		// Second run: nothing new, nothing re-posted.
		const before = mock.host.bodies.length;
		const requestsBefore = mock.requests.length;
		const again = await createSandbox({ endpoint: mock.socketPath }, opts);
		assert.deepEqual(again.created, []);
		assert.equal(again.kept.length, 6);
		assert.equal(mock.host.bodies.length, before);
		assert.ok(!mock.requests.slice(requestsBefore).some((r) => r.startsWith("PUT /1.0/instances/pi-template/state") || r.startsWith("POST /1.0/instances/pi-template/exec")));
		assert.deepEqual(mock.instance.snapshots, ["clean-base"]);

		// A pibr0 without the ACL would leave egress open.
		delete mock.host.networks.pibr0!.config!["security.acls"];
		await assert.rejects(createSandbox({ endpoint: mock.socketPath }, opts), /does not have the pi-egress ACL/);
	});
});

test("snapshot lists decode names without including project queries", async () => {
	await withMock(async (mock) => {
		mock.instance.snapshots.push("clean-base", "name?with#reserved%characters");
		for (const project of ["default", "pi-agents"]) {
			const client = new IncusClient({ endpoint: mock.socketPath, project });
			try {
				assert.deepEqual(await client.listSnapshots("pi-template"), mock.instance.snapshots);
			} finally {
				client.close();
			}
		}
	}, { exists: true });
});

test("create: shutdown failure preserves baseline and retry only stops the template", async (t) => {
	await withMock(async (mock, marker) => {
		const opts = defaultSetupOptions({ readyMarker: marker, allow: [codeRoot] });
		const original = IncusClient.prototype.setState;
		const patched = t.mock.method(IncusClient.prototype, "setState", async function (this: IncusClient, ...[name, action, force, timeout]: Parameters<IncusClient["setState"]>) {
			if (action === "stop") {
				assert.equal(force, false);
				assert.equal(timeout, 300);
				throw new Error("context deadline exceeded");
			}
			return original.call(this, name, action, force, timeout);
		});
		await assert.rejects(createSandbox({ endpoint: mock.socketPath }, opts), /baseline .* is available, but shutdown failed.*No forced stop/);
		assert.deepEqual(mock.instance.snapshots, ["clean-base"]);
		assert.equal(mock.instance.status, "Running");
		patched.mock.restore();
		const before = mock.requests.length;
		const result = await createSandbox({ endpoint: mock.socketPath }, opts);
		assert.deepEqual(result.created, []);
		assert.equal(mock.instance.status, "Stopped");
		assert.ok(!mock.requests.slice(before).some((r) => r.startsWith("POST /1.0/instances/pi-template/")));
	});
});

test("create --allow on an existing project: only the new directory is added", async () => {
	await withMock(async (mock, marker) => {
		await createSandbox({ endpoint: mock.socketPath }, defaultSetupOptions({ readyMarker: marker, allow: [codeRoot] }));
		const extra = fs.mkdtempSync(path.join(os.tmpdir(), "allow-"));
		const result = await createSandbox({ endpoint: mock.socketPath }, defaultSetupOptions({ readyMarker: marker, allow: [codeRoot, extra] }));
		assert.deepEqual(result.created, []);
		assert.equal(mock.host.projects["pi-agents"]!.config["restricted.devices.disk.paths"], `${codeRoot},${extra}`);
	});
});

test("defaults: the template is pi-template and the home directory is the allowed root", () => {
	const opts = defaultSetupOptions();
	assert.equal(opts.template, "pi-template");
	assert.deepEqual(opts.allow, [os.homedir()]);
});

test("create: an existing container under that name is refused", async () => {
	await withMock(
		async (mock) => {
			mock.instance.type = "container";
			mock.host.projects["pi-agents"] = { name: "pi-agents", config: {} };
			await assert.rejects(createSandbox({ endpoint: mock.socketPath }, defaultSetupOptions()), /is a container/);
		},
		{ exists: true },
	);
});

test("create: cloud-init that never finishes times out with a hint", async () => {
	await withMock(async (mock, marker) => {
		mock.instance.onStart = undefined;
		await assert.rejects(
			createSandbox({ endpoint: mock.socketPath }, defaultSetupOptions({ readyMarker: marker, readyTimeoutMs: 1000 })),
			/cloud-init did not finish.*\n.*cloud-init status --long/s,
		);
		assert.deepEqual(mock.instance.snapshots, [], "no clean-base snapshot of a half-provisioned VM");
	});
});

test("argument parsing (shared by the CLI and /incus-setup)", () => {
	assert.deepEqual(parseSetupArgs([]), { command: "create", options: {} });
	assert.deepEqual(parseSetupArgs(["check"]).command, "check");
	assert.deepEqual(parseSetupArgs(["--template=t", "--project", "p", "--allow", "/a,/b", "--allow=/c"]).options, {
		template: "t",
		project: "p",
		allow: ["/a", "/b", "/c"],
	});
	assert.throws(() => parseSetupArgs(["--allow"]), /needs a value/);
	assert.throws(() => parseSetupArgs(["my-vm"]), /unknown argument/);
	assert.throws(() => parseSetupArgs(["--bogus"]), /unknown argument/);
});

test("CLI: node extension/setup.ts check", async () => {
	await withMock(async (mock) => {
		const run = async (args: string[], env: Record<string, string>) => {
			// Async spawn: the mock incusd runs in this process and must keep serving.
			const { spawn } = await import("node:child_process");
			return new Promise<{ code: number | null; out: string }>((resolve) => {
				const child = spawn(process.execPath, [setupCli, ...args], { env: { ...process.env, ...env } });
				let out = "";
				child.stdout.on("data", (d) => (out += d));
				child.stderr.on("data", (d) => (out += d));
				child.on("close", (code) => resolve({ code, out }));
			});
		};
		const ok = await run(["check"], { PI_INCUS_ENDPOINT: mock.socketPath });
		assert.equal(ok.code, 0, ok.out);
		assert.match(ok.out, /✓ virtual machines: drivers: lxc \| qemu/);
		assert.match(ok.out, /Ready for: node extension\/setup.ts create/);

		const bad = await run(["check"], { PI_INCUS_ENDPOINT: "/nonexistent/unix.socket" });
		assert.equal(bad.code, 1);
		assert.match(bad.out, /✗ connection/);
	});
	const help = spawnSync(process.execPath, [setupCli, "--help"], { encoding: "utf8" });
	assert.equal(help.status, 0);
	assert.match(help.stdout, /node extension\/setup.ts create/);
});

const haveBindfs = spawnSync("sh", ["-c", "command -v bindfs && test -c /dev/fuse"]).status === 0;

test("shared folder view: root-created files belong to the host owner, the agent can delete them", { skip: !haveBindfs && "needs bindfs and /dev/fuse" }, async () => {
	const mock = await startMockIncus({ name: "pi-sandbox" });
	const client = new IncusClient({ endpoint: mock.socketPath });
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "share-view-"));
	fs.chmodSync(dir, 0o755);
	const share = path.join(dir, "share"); // the host folder as the guest sees it (virtiofs mount)
	const view = path.join(dir, "workspace");
	fs.mkdirSync(share);
	fs.chownSync(share, 1234, 1234); // owned by the host user, who is not uid 1000
	const paths = { share, view };
	const sh = (cmd: string, user = 0) => client.execCapture("pi-sandbox", ["/bin/sh", "-c", cmd], { user, group: user, environment: { PATH: "/usr/bin:/bin" } });
	try {
		// Not a mount point: no share, nothing mounted.
		assert.equal(await ensureWorkspaceView(client, "pi-sandbox", { uid: 1000, gid: 1000 }, paths), false);
		assert.equal(spawnSync("mountpoint", ["-q", view]).status, 1);

		assert.equal(spawnSync("mount", ["--bind", share, share]).status, 0);
		assert.equal(await ensureWorkspaceView(client, "pi-sandbox", { uid: 1000, gid: 1000 }, paths), true);
		assert.equal(await ensureWorkspaceView(client, "pi-sandbox", { uid: 1000, gid: 1000 }, paths), true, "idempotent");

		// As guest root (sudo): nested dirs, a file, an attempted chown to root.
		assert.equal((await sh(`mkdir -p ${view}/node_modules/x && echo 1 > ${view}/node_modules/x/f && chown -R 0:0 ${view}/node_modules`)).exitCode, 0);
		// As the agent.
		assert.equal((await sh(`echo 2 > ${view}/notes.txt`, 1000)).exitCode, 0);
		for (const p of ["node_modules", "node_modules/x", "node_modules/x/f", "notes.txt"]) {
			const st = fs.statSync(path.join(share, p));
			assert.deepEqual([st.uid, st.gid], [1234, 1234], `${p} is owned by the host user`);
			assert.equal(fs.statSync(path.join(view, p)).uid, 1000, `${p} looks like the agent's own`);
		}
		// The agent (no sudo) can remove what root created.
		const rm = await sh(`rm -r ${view}/node_modules`, 1000);
		assert.equal(rm.exitCode, 0, rm.stderr);
		assert.equal(fs.existsSync(path.join(share, "node_modules")), false);
	} finally {
		spawnSync("umount", [view]);
		spawnSync("umount", [share]);
		client.close();
		await mock.close();
	}
});

test("shared folder view: fails closed when the view cannot be mounted", { skip: !haveBindfs && "needs bindfs and /dev/fuse" }, async () => {
	const mock = await startMockIncus({ name: "pi-sandbox" });
	const client = new IncusClient({ endpoint: mock.socketPath });
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "share-view-"));
	const share = path.join(dir, "share");
	const view = path.join(dir, "workspace");
	fs.mkdirSync(share);
	fs.writeFileSync(view, "a file where the mount point should be");
	try {
		assert.equal(spawnSync("mount", ["--bind", share, share]).status, 0);
		await assert.rejects(ensureWorkspaceView(client, "pi-sandbox", { uid: 1000, gid: 1000 }, { share, view }), /could not mount/);
	} finally {
		spawnSync("umount", [share]);
		client.close();
		await mock.close();
	}
});
