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
import { checkHost, createSandbox, defaultSetupOptions, parseSetupArgs } from "../extension/setup.ts";
import { type MockIncus, startMockIncus } from "./mock-incus.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const setupCli = path.join(here, "../extension/setup.ts");

async function withMock(fn: (mock: MockIncus, marker: string) => Promise<void>, opts: { exists?: boolean } = {}) {
	const mock = await startMockIncus({ name: "pi-sandbox", status: "Stopped", exists: opts.exists ?? false });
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
		for (const k of ["connection", "version", "api extensions", "virtual machines", "firewall", "storage pool", "network"]) {
			assert.equal(c[k]?.status, "ok", `${k}: ${c[k]?.detail}`);
		}
		assert.equal(c["project pi-agents"]?.detail, "will be created");
		assert.equal(c["instance pi-sandbox"]?.detail, "will be created");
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
		const report = await checkHost({ endpoint: mock.socketPath }, defaultSetupOptions());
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

test("create: provisions project, ACL, profile and VM, waits for cloud-init, snapshots", async () => {
	await withMock(async (mock, marker) => {
		const log: string[] = [];
		const opts = defaultSetupOptions({ readyMarker: marker });
		const result = await createSandbox({ endpoint: mock.socketPath }, opts, (m) => log.push(m));
		assert.deepEqual(result.created, ["project pi-agents", "ACL pi-egress", "profile pi-agent", "VM pi-sandbox", "snapshot clean-base"]);
		assert.deepEqual(result.kept, []);

		const project = mock.host.projects["pi-agents"]!.config;
		assert.equal(project.restricted, "true");
		assert.equal(project["restricted.devices.disk"], "managed");
		assert.equal(project["restricted.snapshots"], "allow");
		assert.equal(project["restricted.networks.access"], "incusbr0");

		const acl = mock.host.acls["pi-egress"] as { egress: Record<string, string>[] };
		assert.ok(acl.egress.every((r) => r.state === "enabled"));
		assert.deepEqual(
			acl.egress.filter((r) => r.action === "reject").map((r) => r.destination),
			["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "100.64.0.0/10"],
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
		assert.equal(profile.devices.eth0?.["security.acls"], "pi-egress");
		assert.equal(profile.devices.eth0?.["security.port_isolation"], "true");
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

		assert.equal(mock.instance.status, "Running");
		assert.deepEqual(mock.instance.snapshots, ["clean-base"]);
		// The snapshot was taken only after cloud-init's marker existed.
		const snapAt = mock.requests.findIndex((r) => r.startsWith("POST /1.0/instances/pi-sandbox/snapshots"));
		const execs = mock.requests.slice(0, snapAt).filter((r) => r.startsWith("POST /1.0/instances/pi-sandbox/exec"));
		assert.ok(execs.length >= 2, "waited for the agent and for the marker");
		assert.ok(log.some((l) => l.includes("waiting for cloud-init")));

		// Second run: nothing new, nothing re-posted.
		const before = mock.host.bodies.length;
		const again = await createSandbox({ endpoint: mock.socketPath }, opts);
		assert.deepEqual(again.created, []);
		assert.equal(again.kept.length, 5);
		assert.equal(mock.host.bodies.length, before);
		assert.deepEqual(mock.instance.snapshots, ["clean-base"]);
	});
});

test("create --share on existing objects: only the share is added", async () => {
	await withMock(async (mock, marker) => {
		await createSandbox({ endpoint: mock.socketPath }, defaultSetupOptions({ readyMarker: marker }));
		const share = fs.mkdtempSync(path.join(os.tmpdir(), "share-"));
		const result = await createSandbox({ endpoint: mock.socketPath }, defaultSetupOptions({ readyMarker: marker, share }));
		assert.deepEqual(result.created, []);
		const project = mock.host.projects["pi-agents"]!.config;
		assert.equal(project["restricted.devices.disk"], "allow");
		assert.equal(project["restricted.devices.disk.paths"], share);
		assert.deepEqual(mock.instance.devices.workspace, { type: "disk", source: share, path: "/workspace" });
	});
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
	assert.deepEqual(parseSetupArgs(["my-vm", "--project=p", "--share", "/src"]).options, { instance: "my-vm", project: "p", share: "/src" });
	assert.throws(() => parseSetupArgs(["--share"]), /needs a value/);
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
