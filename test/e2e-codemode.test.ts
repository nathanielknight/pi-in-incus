/**
 * Does pi's codemode make the Incus tools unnecessary? Run the same codemode script twice:
 *   1. codemode only: the script's QuickJS sandbox has no fs/network, but its nested
 *      tools.write/tools.bash calls run the *host* tools: side effects land on the host.
 *   2. codemode + pi-incus: the identical script's nested calls go through ctx.executeTool to the
 *      overridden tools, so they land in the (mock) VM.
 *
 * Run via ./run-e2e.sh (copied into a pi checkout's test dir, like e2e-session.test.ts).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createCodemodeExtension } from "../src/extensions/codemode/index.ts";
import { createHarness, getToolResult } from "./suite/harness.ts";

const projectDir = process.env.PI_INCUS_TOOLS_DIR as string;
const { startMockIncus } = await import(path.join(projectDir, "test/mock-incus.ts"));
const { default: incusExtension } = await import(path.join(projectDir, "extension/index.ts"));

const text = (m: { content: Array<{ type: string; text?: string }> }) =>
	m.content
		.filter((c) => c.type === "text")
		.map((c) => c.text)
		.join("\n");

// The script the "model" writes. It probes its own sandbox, then writes a file and runs a command
// through pi's tools, returning what it saw.
const SCRIPT = `
const sandbox = {
  require: typeof require,
  process: typeof process,
  fetch: typeof fetch,
  setTimeout: typeof setTimeout,
};
await tools.write({ path: "from-codemode.txt", content: "written by a codemode script\\n" });
const r = await tools.bash({ command: "pwd; id -u; cat from-codemode.txt; echo secret=\${SUPER_SECRET_HOST_TOKEN:-unset}" });
return { sandbox, exit_code: r.exit_code, output: r.output };
`;

async function runScript(extensionFactories: unknown[]) {
	const harness = await createHarness({ extensionFactories: extensionFactories as never });
	await harness.session.bindExtensions({});
	harness.session.setActiveToolsByName(["read", "bash", "edit", "write", "codemode"]);
	const nested: string[] = [];
	harness.session.subscribe((e) => {
		if (e.type === "tool_execution_start") nested.push(`${e.toolName}`);
	});
	harness.setResponses([
		fauxAssistantMessage([fauxToolCall("codemode", { code: SCRIPT })], { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
	]);
	await harness.session.prompt("go");
	return { harness, result: text(getToolResult(harness, "codemode")), nested };
}

describe("codemode vs pi-incus", () => {
	let mock: Awaited<ReturnType<typeof startMockIncus>>;
	let guestCwd: string;

	beforeAll(async () => {
		process.env.SUPER_SECRET_HOST_TOKEN = "leak-me";
		mock = await startMockIncus({ name: "pi-sandbox" });
		const guestRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cm-guest-"));
		fs.chmodSync(guestRoot, 0o755);
		guestCwd = path.join(guestRoot, "workspace");
		Object.assign(process.env, {
			PI_INCUS_INSTANCE: "pi-sandbox",
			PI_INCUS_ENDPOINT: mock.socketPath,
			PI_INCUS_WORKDIR: guestCwd,
			PI_INCUS_HOME: path.join(guestRoot, "home"),
			PI_INCUS_DEVBOX: "off",
		});
	});

	afterAll(async () => {
		await mock.close();
	});

	test("codemode alone: script is sandboxed, its tool calls are not", async () => {
		const { harness, result, nested } = await runScript([createCodemodeExtension()]);
		try {
			if (process.env.E2E_DEBUG) console.log(result);
			expect(result).toContain("Script completed");
			// The QuickJS sandbox itself has none of these...
			expect(result).toMatch(/"require":\s*"undefined"/);
			expect(result).toMatch(/"process":\s*"undefined"/);
			expect(result).toMatch(/"fetch":\s*"undefined"/);
			// ...but tools.write / tools.bash acted on the HOST: file in the host cwd, host uid,
			// and the host environment (with its secrets) reached the command.
			expect(fs.readFileSync(path.join(harness.tempDir, "from-codemode.txt"), "utf8")).toContain("codemode script");
			expect(result).toContain(harness.tempDir);
			expect(result).toMatch(new RegExp(`\\\\n${process.getuid?.()}\\\\n`));
			expect(result).toContain("secret=leak-me");
			expect(nested).toEqual(expect.arrayContaining(["codemode", "write", "bash"]));
		} finally {
			harness.cleanup();
		}
	});

	test("codemode + pi-incus: the same script's tool calls run in the VM", async () => {
		const { harness, result } = await runScript([createCodemodeExtension(), incusExtension]);
		try {
			if (process.env.E2E_DEBUG) console.log(result);
			expect(result).toContain("Script completed");
			expect(fs.existsSync(path.join(harness.tempDir, "from-codemode.txt"))).toBe(false);
			const guestFile = path.join(guestCwd, "from-codemode.txt");
			expect(fs.readFileSync(guestFile, "utf8")).toContain("codemode script");
			expect(fs.statSync(guestFile).uid).toBe(1000);
			expect(result).toContain(guestCwd);
			expect(result).toMatch(/\\n1000\\n/);
			expect(result).toContain("secret=unset");
			// bash's structured output (exit_code etc.) still reaches the script through the override.
			expect(result).toMatch(/"exit_code":\s*0/);
		} finally {
			harness.cleanup();
		}
	});
});
