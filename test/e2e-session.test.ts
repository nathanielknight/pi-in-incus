/**
 * End-to-end: a real pi AgentSession (pi's own test harness + scripted "faux" model) with the
 * pi-incus extension loaded, talking to the mock incusd. The session's cwd is the project: the
 * extension clones the template into a per-project VM, mounts the cwd at the same path in it
 * (real bind mount + real bindfs), and the model's write → edit → read → bash run there.
 *
 * pi's harness lives in the pi test tree, so run via ./run-e2e.sh, which copies this file there
 * and runs vitest. PI_INCUS_TOOLS_DIR points back at this project. Needs root, bindfs, /dev/fuse.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createHarness, createTestUiContext, getToolResult } from "./suite/harness.ts";

const projectDir = process.env.PI_INCUS_TOOLS_DIR as string;
const { startMockIncus } = await import(path.join(projectDir, "test/mock-incus.ts"));
const { default: incusExtension } = await import(path.join(projectDir, "extension/index.ts"));
const { projectVmName } = await import(path.join(projectDir, "extension/project-vm.ts"));
const { discoverAndLoadExtensions } = await import("../src/core/extensions/loader.ts");

const text = (m: { content: Array<{ type: string; text?: string }> }) =>
	m.content
		.filter((c) => c.type === "text")
		.map((c) => c.text)
		.join("\n");

const HOST_UID = 1234; // the user who owns the project on the host (not the agent's 1000)

describe("pi + pi-incus extension (mock incusd)", () => {
	let mock: Awaited<ReturnType<typeof startMockIncus>>;
	let shareMount: string;
	let savedEnv: NodeJS.ProcessEnv;
	const views: string[] = []; // project dirs with a bindfs view to unmount

	/** A pi session whose cwd is a fresh project directory owned by HOST_UID. */
	async function projectHarness(files: Record<string, string> = {}) {
		const harness = await createHarness({ extensionFactories: [incusExtension] });
		for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(harness.tempDir, f), c);
		spawnSync("chown", ["-R", `${HOST_UID}:${HOST_UID}`, harness.tempDir]);
		views.push(harness.tempDir);
		return harness;
	}

	beforeEach(async () => {
		savedEnv = { ...process.env };
		mock = await startMockIncus({ name: "pi-template", status: "Stopped", mountDisks: true });
		mock.instance.snapshots.push("clean-base");
		const guestRoot = fs.mkdtempSync(path.join(os.tmpdir(), "e2e-guest-"));
		fs.chmodSync(guestRoot, 0o755);
		shareMount = path.join(guestRoot, "mnt-pi-share"); // the guest's /mnt/pi-share
		const home = path.join(guestRoot, "home");
		// Fake devbox in the guest user's PATH ($HOME/.local/bin is on the PATH the extension sets).
		fs.mkdirSync(path.join(home, ".local/bin"), { recursive: true });
		fs.writeFileSync(
			path.join(home, ".local/bin/devbox"),
			'#!/bin/sh\ncase "$1" in\n  install) echo "installing" ;;\n  shellenv) echo "export DEVBOX_PROJECT_ROOT=$PWD"; echo "export FROM_DEVBOX=go1.23-from-devbox" ;;\nesac\n',
			{ mode: 0o755 },
		);
		for (const p of [home, path.join(home, ".local"), path.join(home, ".local/bin")]) fs.chownSync(p, 1000, 1000);
		delete process.env.PI_INCUS_INSTANCE;
		delete process.env.PI_INCUS_PROJECT;
		Object.assign(process.env, {
			PI_INCUS_ENDPOINT: mock.socketPath,
			PI_INCUS_HOME: home,
			PI_INCUS_SHARE_MOUNT: shareMount,
		});
	});

	afterEach(async () => {
		for (const v of views.splice(0)) spawnSync("umount", [v]);
		await mock.close();
		process.env = savedEnv;
	});

	test("the real extension loader accepts the extension and it overrides the four tools", async () => {
		const result = await discoverAndLoadExtensions([path.join(projectDir, "extension")], process.cwd());
		expect(result.errors).toEqual([]);
		const ext = result.extensions.find((e: { path: string }) => e.path.includes("pi-incus-tools"));
		expect(ext).toBeDefined();
		expect([...ext.tools.keys()].sort()).toEqual(["bash", "edit", "read", "write"]);
		expect([...ext.commands.keys()].sort()).toEqual(["devbox-refresh", "incus", "incus-restore", "incus-setup", "incus-snapshot"]);
	});

	test("like stock pi, the model edits the project in the cwd, but every tool runs in the project's VM", async () => {
		process.env.PI_INCUS_SNAPSHOT_ON_START = "1";
		const harness = await projectHarness({ "devbox.json": JSON.stringify({ packages: ["go@1.23"] }) });
		const cwd = harness.tempDir;
		const vmName = projectVmName(cwd);
		const requests: TranscriptContext[] = [];
		try {
			await harness.session.bindExtensions({});
			harness.setResponses([
				(ctx: TranscriptContext) => {
					requests.push(ctx);
					return fauxAssistantMessage(
						[fauxToolCall("write", { path: "app/main.go", content: "package main\n\nfunc main() { println(\"hi\") }\n" })],
						{ stopReason: "toolUse" },
					);
				},
				fauxAssistantMessage([fauxToolCall("edit", { path: "app/main.go", edits: [{ oldText: '"hi"', newText: '"hello from the VM"' }] })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage([fauxToolCall("read", { path: `${cwd}/app/main.go` })], { stopReason: "toolUse" }),
				fauxAssistantMessage([fauxToolCall("bash", { command: "pwd; id -u; echo devbox=$FROM_DEVBOX; mkdir -p out && touch out/bin; ls app" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("make a hello world");

			// A VM was cloned for this directory; the template stayed stopped.
			const vm = mock.instances.get(vmName);
			expect(vm?.devices.project).toEqual({ type: "disk", source: cwd, path: shareMount });
			expect(mock.instance.status).toBe("Stopped");
			expect(vm?.snapshots[0]).toBe("clean-base");
			expect(vm?.snapshots.some((s: string) => s.startsWith("pi-"))).toBe(true); // snapshot on start

			// The files are in the project directory, at the same path, like stock pi...
			expect(fs.readFileSync(path.join(cwd, "app/main.go"), "utf8")).toContain('println("hello from the VM")');
			// ...and on the host they belong to the project's owner, not to the agent or root.
			for (const p of ["app", "app/main.go", "out", "out/bin"]) {
				expect(fs.statSync(path.join(shareMount, p)).uid, p).toBe(HOST_UID);
			}

			expect(text(getToolResult(harness, "read"))).toContain("hello from the VM");
			const bashOut = text(getToolResult(harness, "bash"));
			expect(bashOut).toMatch(new RegExp(`^${cwd}$`, "m"));
			expect(bashOut).toMatch(/^1000$/m);
			expect(bashOut).toContain("devbox=go1.23-from-devbox");
			expect(bashOut).toContain("main.go");
			// Every exec went to the project's VM.
			const execs = mock.requests.filter((r: string) => r.includes("/exec"));
			expect(execs.length).toBeGreaterThan(0);
			expect(execs.every((r: string) => r.startsWith(`POST /1.0/instances/${vmName}/exec?project=pi-agents`))).toBe(true);

			// The prompt's cwd is the real project path, and it describes the VM.
			const prompt = JSON.stringify(requests[0]?.messages.find((m) => m.role === "system"));
			expect(prompt).toContain(`<cwd>\\n${cwd}\\n</cwd>`);
			expect(prompt).toContain(`Incus virtual machine \\"${vmName}\\"`);
			expect(prompt).toContain("passwordless sudo");
			expect(prompt).toContain("shared from their computer at the same path");
			expect(prompt).toContain("devbox.json");
		} finally {
			spawnSync("umount", [harness.tempDir]); // the bindfs view, before deleting the dir
			harness.cleanup();
		}
	});

	test("/incus-setup on a host with nothing set up: fails closed, builds the template, clones the project VM", async () => {
		await mock.close();
		mock = await startMockIncus({ name: "pi-template", status: "Stopped", exists: false, mountDisks: true });
		process.env.PI_INCUS_ENDPOINT = mock.socketPath;
		process.env.PI_INCUS_DEVBOX = "off";
		const marker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "e2e-ready-")), "ready");
		mock.instance.onStart = () => setTimeout(() => fs.writeFileSync(marker, ""), 200);
		const notes: string[] = [];
		const confirms: string[] = [];
		const harness = await projectHarness();
		try {
			await harness.session.bindExtensions({
				uiContext: createTestUiContext({
					notify: (m: string) => void notes.push(m),
					confirm: async (title: string, message: string) => {
						confirms.push(`${title} ${message}`);
						return true;
					},
				}),
			});
			// No template yet: the tools refuse to run and point at the setup command.
			expect(notes.join("\n")).toMatch(/no template VM "pi-template".*Run \/incus-setup/);

			await harness.session.prompt(`/incus-setup --ready-marker ${marker} --allow ${os.tmpdir()}`);
			const all = notes.join("\n");
			expect(all).toContain("✓ virtual machines");
			expect(confirms[0]).toContain("Create project pi-agents, ACL pi-egress, profile pi-agent, template pi-template");
			expect(mock.instance.snapshots).toContain("clean-base");
			expect(mock.instance.status).toBe("Stopped");
			expect(mock.host.projects["pi-agents"]?.config["restricted.devices.disk.paths"]).toBe(os.tmpdir());
			expect(all).toContain("created VM");

			harness.setResponses([
				fauxAssistantMessage([fauxToolCall("bash", { command: "id -u; pwd" })], { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("who am i");
			const out = text(getToolResult(harness, "bash"));
			expect(out).toMatch(/^1000$/m);
			expect(out).toContain(harness.tempDir);
			const vmName = projectVmName(harness.tempDir);
			expect(mock.requests).toContain(`POST /1.0/instances/${vmName}/exec?project=pi-agents`);
		} finally {
			spawnSync("umount", [harness.tempDir]); // the bindfs view, before deleting the dir
			harness.cleanup();
		}
	});
});
