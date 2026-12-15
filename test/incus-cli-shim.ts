/**
 * A stand-in for the `incus` binary's `exec` subcommand (non-interactive mode), for hosts without
 * Incus: `node incus-cli-shim.ts exec [--project P] [-T|--force-noninteractive] [--user N]
 * [--group N] [--cwd D] [--env K=V]... <instance> -- <argv...>`. Talks to $INCUS_SOCKET like the
 * real CLI: pipes this process's stdin/stdout/stderr through the exec websockets, sends EOF when stdin
 * ends, forwards SIGTERM/SIGINT/SIGHUP through the control socket, exits with the remote exit code.
 */

import { IncusClient } from "../extension/incus-client.ts";

const args = process.argv.slice(2);
if (args.shift() !== "exec") {
	process.stderr.write("only `exec` is implemented\n");
	process.exit(2);
}
const opts: { project?: string; user?: number; group?: number; cwd?: string; env: Record<string, string> } = { env: {} };
let instance: string | undefined;
while (args.length > 0) {
	const a = args.shift() as string;
	if (a === "--") break;
	if (a === "-T" || a === "--force-noninteractive") continue;
	if (a === "--project") opts.project = args.shift();
	else if (a === "--user") opts.user = Number(args.shift());
	else if (a === "--group") opts.group = Number(args.shift());
	else if (a === "--cwd") opts.cwd = args.shift();
	else if (a === "--env") {
		const kv = args.shift() as string;
		const i = kv.indexOf("=");
		opts.env[kv.slice(0, i)] = kv.slice(i + 1);
	} else instance = a;
}
if (!instance || args.length === 0) {
	process.stderr.write("usage: exec <instance> -- <command>\n");
	process.exit(2);
}

const client = new IncusClient({ project: opts.project });
const stream = await client.openExec(instance, args, {
	user: opts.user,
	group: opts.group,
	cwd: opts.cwd,
	environment: opts.env,
	onStdout: (d) => process.stdout.write(d),
	onStderr: (d) => process.stderr.write(d),
});
process.stdin.on("data", (d: Buffer) => stream.write(d));
process.stdin.on("end", () => stream.closeStdin());
for (const [sig, num] of [
	["SIGTERM", 15],
	["SIGINT", 2],
	["SIGHUP", 1],
] as const) {
	process.on(sig, () => stream.signal(num));
}
const code = await stream.exit;
client.close();
process.stdout.write("", () => process.exit(code < 0 ? 255 : code));
