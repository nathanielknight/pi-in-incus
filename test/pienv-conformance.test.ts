/**
 * pi-env's own conformance suite (Durable's `registerEnvConformance`, the contract
 * RemoteExecutionEnv must meet to behave like NodeExecutionEnv) run over the two Incus transports:
 *   1. in-process: Connection({ transport: incusTransport(...) })  — Incus REST exec websockets
 *   2. CLI:        Connection({ command: incusCliCommand(...) })   — `incus exec -T ... -- pi-env`
 * against the mock incusd. Copied into packages/env/test of a pi checkout by run-pienv.sh.
 *
 * The suite creates its working directories on the host and checks them from the host, which only
 * the mock's 1:1 path mapping allows, so the daemon runs as root here; the uid-1000 behaviour is
 * covered by pienv-ops.test.ts.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerEnvConformance } from "@earendil-works/pi-durable/testing";
import { afterAll, describe, expect, it } from "vitest";
import { Connection } from "../src/connection.ts";
import { RemoteExecutionEnv } from "../src/remote-env.ts";
import { daemon } from "./daemon.ts";

const projectDir = process.env.PI_INCUS_TOOLS_DIR as string;
const { startMockIncus } = await import(join(projectDir, "test/mock-incus.ts"));
const { IncusClient } = await import(join(projectDir, "extension/incus-client.ts"));
const { incusTransport, incusCliCommand } = await import(join(projectDir, "extension/pi-env-incus.ts"));

const mock = await startMockIncus({ name: "pi-sandbox" });
process.env.INCUS_SOCKET = mock.socketPath; // for the CLI shim
const client = new IncusClient({ endpoint: mock.socketPath });
const account = {
	uid: 0,
	gid: 0,
	home: "/root",
	environment: { PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", HOME: "/root", LANG: "C.UTF-8" },
};

const restConnection = new Connection({ transport: incusTransport(client, "pi-sandbox", async () => daemon, account) });
const cliConnection = new Connection({
	command: [
		process.execPath,
		join(projectDir, "test/incus-cli-shim.ts"),
		...incusCliCommand({ instance: "pi-sandbox", daemonPath: daemon, account }).slice(1),
	],
});

afterAll(async () => {
	await restConnection.close();
	await cliConnection.close();
	client.close();
	await mock.close();
});

for (const [name, connection] of [
	["RemoteExecutionEnv over Incus REST exec (in-process transport)", restConnection],
	["RemoteExecutionEnv over `incus exec` (CLI command)", cliConnection],
] as const) {
	registerEnvConformance(
		{ describe, expect, it },
		name,
		async (use) => {
			const cwd = mkdtempSync(join(tmpdir(), "pi-env-incus-"));
			try {
				await use(new RemoteExecutionEnv({ connection, id: "pi-env:incus", cwd, watch: { pollIntervalMs: 100 } }));
			} finally {
				rmSync(cwd, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 });
			}
		},
		{ listFiles: true },
	);
}
