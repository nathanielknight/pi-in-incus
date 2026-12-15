/**
 * End-to-end: a real pi AgentSession (pi's own test harness + scripted "faux" model) with the
 * pi-incus extension loaded, talking to the mock incusd. The model calls write → edit → read → bash;
 * we check the files land in the "guest" tree (not the host cwd), the system prompt was rewritten,
 * and devbox's environment reaches bash commands.
 *
 * pi's harness lives in the pi-mono test tree, so run via ./run-e2e.sh, which copies this file
 * there and runs vitest. PI_INCUS_TOOLS_DIR points back at this project.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createHarness, getToolResult } from "./suite/harness.ts";

const projectDir = process.env.PI_INCUS_TOOLS_DIR as string;
const { startMockIncus } = await import(path.join(projectDir, "test/mock-incus.ts"));
const { default: incusExtension } = await import(path.join(projectDir, "extension/index.ts"));
const { discoverAndLoadExtensions } = await import("../src/core/extensions/loader.ts");

const text = (m: { content: Array<{ type: string; text?: string }> }) =>
	m.content
		.filter((c) => c.type === "text")
		.map((c) => c.text)
		.join("\n");

describe("pi + pi-incus extension (mock incusd)", () => {
	let mock: Awaited<ReturnType<typeof startMockIncus>>;
	let guestRoot: string;
	let guestCwd: string;

	beforeAll(async () => {
		mock = await startMockIncus({ name: "pi-sandbox", status: "Stopped" }); // exercise autostart
		guestRoot = fs.mkdtempSync(path.join(os.tmpdir(), "e2e-guest-"));
		fs.chmodSync(guestRoot, 0o755);
		guestCwd = path.join(guestRoot, "workspace");
		const home = path.join(guestRoot, "home");
		// Fake devbox in the guest user's PATH ($HOME/.local/bin is on the PATH the extension sets).
		fs.mkdirSync(path.join(home, ".local/bin"), { recursive: true });
		fs.writeFileSync(
			path.join(home, ".local/bin/devbox"),
			'#!/bin/sh\ncase "$1" in\n  install) echo "installing" ;;\n  shellenv) echo "export DEVBOX_PROJECT_ROOT=$PWD"; echo "export FROM_DEVBOX=go1.23-from-devbox" ;;\nesac\n',
			{ mode: 0o755 },
		);
		fs.mkdirSync(guestCwd, { recursive: true });
		fs.writeFileSync(path.join(guestCwd, "devbox.json"), JSON.stringify({ packages: ["go@1.23"] }));
		fs.chownSync(guestCwd, 1000, 1000);
		for (const p of [home, path.join(home, ".local"), path.join(home, ".local/bin")]) fs.chownSync(p, 1000, 1000);

		Object.assign(process.env, {
			PI_INCUS_INSTANCE: "pi-sandbox",
			PI_INCUS_ENDPOINT: mock.socketPath,
			PI_INCUS_WORKDIR: guestCwd,
			PI_INCUS_HOME: home,
			PI_INCUS_SNAPSHOT_ON_START: "1",
		});
	});

	afterAll(async () => {
		await mock.close();
	});

	test("the real extension loader accepts the extension and it overrides the four tools", async () => {
		const result = await discoverAndLoadExtensions([path.join(projectDir, "extension")], process.cwd());
		expect(result.errors).toEqual([]);
		const ext = result.extensions.find((e: { path: string }) => e.path.includes("pi-incus-tools"));
		expect(ext).toBeDefined();
		expect([...ext.tools.keys()].sort()).toEqual(["bash", "edit", "read", "write"]);
		expect([...ext.commands.keys()].sort()).toEqual(["devbox-refresh", "incus", "incus-restore", "incus-snapshot"]);
	});

	test("model tool calls run in the guest", async () => {
		const harness = await createHarness({ extensionFactories: [incusExtension] });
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
				fauxAssistantMessage([fauxToolCall("read", { path: "app/main.go" })], { stopReason: "toolUse" }),
				fauxAssistantMessage([fauxToolCall("bash", { command: "pwd; id -u; echo devbox=$FROM_DEVBOX; ls app" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("make a hello world");

			// Files are in the guest tree, not in the host cwd.
			const guestFile = path.join(guestCwd, "app/main.go");
			expect(fs.readFileSync(guestFile, "utf8")).toContain('println("hello from the VM")');
			expect(fs.statSync(guestFile).uid).toBe(1000);
			expect(fs.existsSync(path.join(harness.tempDir, "app"))).toBe(false);

			expect(text(getToolResult(harness, "read"))).toContain("hello from the VM");
			const bashOut = text(getToolResult(harness, "bash"));
			expect(bashOut).toContain(guestCwd);
			expect(bashOut).toMatch(/^1000$/m);
			expect(bashOut).toContain("devbox=go1.23-from-devbox");
			expect(bashOut).toContain("main.go");

			// System prompt now describes the VM.
			const system = requests[0]?.messages.find((m) => m.role === "system");
			const prompt = JSON.stringify(system);
			expect(prompt).toContain(`<cwd>\\n${guestCwd}\\n</cwd>`);
			expect(prompt).not.toContain(harness.tempDir);
			expect(prompt).toContain(`Incus virtual machine \\"pi-sandbox\\"`);
			expect(prompt).toContain("devbox.json");

			// Autostart + snapshot-on-start happened through the API.
			expect(mock.requests.some((r: string) => r.startsWith("PUT /1.0/instances/pi-sandbox/state"))).toBe(true);
			expect(mock.instance.snapshots.length).toBe(1);
		} finally {
			harness.cleanup();
		}
	});
});
