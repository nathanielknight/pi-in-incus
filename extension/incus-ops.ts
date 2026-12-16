/**
 * pi tool backends (ReadOperations / WriteOperations / EditOperations / BashOperations)
 * implemented on the Incus REST API, so the four core tools act inside an Incus VM.
 */

import { randomUUID } from "node:crypto";
import path from "node:path";
import type { BashOperations, EditOperations, ReadOperations, WriteOperations } from "@earendil-works/pi-coding-agent";
import { type IncusClient, IncusError } from "./incus-client.ts";

export interface IncusTarget {
	client: IncusClient;
	/** Instance name. */
	instance: string;
	/** Working directory inside the guest (the project path, mounted at the same place as on the host). */
	guestCwd: string;
	/** Host working directory pi was started in (host paths under it are translated). */
	hostCwd: string;
	/** Unprivileged guest account that owns files and runs commands. */
	uid: number;
	gid: number;
	user: string;
	home: string;
	/** Extra environment for every command (never the host's environment). */
	environment: Record<string, string>;
	/** Shell used to run bash-tool commands. */
	shell: string;
}

// ------------------------------------------------------------------ paths

function isInside(root: string, p: string): boolean {
	const rel = path.posix.relative(root, p);
	return rel === "" || (!rel.startsWith("..") && !path.posix.isAbsolute(rel));
}

/**
 * The tools resolve relative paths against the cwd they were created with (the guest cwd), so most
 * paths arrive already in guest form. A host-absolute path inside the host project directory (the
 * model might have seen it in an error message or the user's prompt) is translated to the guest.
 */
export function toGuestPath(t: Pick<IncusTarget, "guestCwd" | "hostCwd">, p: string): string {
	const posix = p.split(path.sep).join("/");
	if (!path.posix.isAbsolute(posix)) return path.posix.resolve(t.guestCwd, posix);
	if (t.hostCwd !== t.guestCwd && isInside(t.hostCwd, posix) && !isInside(t.guestCwd, posix)) {
		return path.posix.join(t.guestCwd, path.posix.relative(t.hostCwd, posix));
	}
	return path.posix.normalize(posix);
}

// ------------------------------------------------------------------ helpers

/** Follow symlinks reported by the files API (VMs via incus-agent report the link itself). */
async function resolveLinks(t: IncusTarget, guestPath: string, depth = 0): Promise<string> {
	if (depth > 16) throw Object.assign(new Error(`ELOOP: too many symbolic links, '${guestPath}'`), { code: "ELOOP" });
	const info = await t.client.statFile(t.instance, guestPath);
	if (info.type !== "symlink") return guestPath;
	// GET on a symlink returns its target as the body.
	const target = (await t.client.raw("GET", `/1.0/instances/${encodeURIComponent(t.instance)}/files?path=${encodeURIComponent(guestPath)}`)).body
		.toString("utf8")
		.trim();
	const next = path.posix.isAbsolute(target) ? target : path.posix.resolve(path.posix.dirname(guestPath), target);
	return resolveLinks(t, next, depth + 1);
}

function canAccess(t: IncusTarget, info: { mode: number; uid: number; gid: number }, wantWrite: boolean): boolean {
	if (t.uid === 0) return true;
	const bits = info.uid === t.uid ? (info.mode >> 6) & 7 : info.gid === t.gid ? (info.mode >> 3) & 7 : info.mode & 7;
	return (bits & 4) !== 0 && (!wantWrite || (bits & 2) !== 0);
}

async function accessCheck(t: IncusTarget, absolutePath: string, wantWrite: boolean): Promise<string> {
	const guest = toGuestPath(t, absolutePath);
	const real = await resolveLinks(t, guest); // rejects with code ENOENT if missing
	const info = await t.client.statFile(t.instance, real);
	if (info.type === "directory" && !wantWrite) return real; // read tool reports EISDIR itself on readFile
	if (!canAccess(t, info, wantWrite)) {
		throw Object.assign(new Error(`EACCES: permission denied, access '${guest}'`), { code: "EACCES" });
	}
	return real;
}

const IMAGE_MAGIC: Array<[string, number[]]> = [
	["image/png", [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
	["image/jpeg", [0xff, 0xd8, 0xff]],
	["image/gif", [0x47, 0x49, 0x46, 0x38]],
];

function sniffImage(head: Buffer): string | null {
	for (const [mime, magic] of IMAGE_MAGIC) {
		if (head.length >= magic.length && magic.every((b, i) => head[i] === b)) return mime;
	}
	if (head.length >= 12 && head.subarray(0, 4).toString("latin1") === "RIFF" && head.subarray(8, 12).toString("latin1") === "WEBP") {
		return "image/webp";
	}
	return null;
}

// ------------------------------------------------------------------ read / write / edit

export function createIncusReadOps(t: IncusTarget): ReadOperations {
	return {
		access: async (p) => {
			await accessCheck(t, p, false);
		},
		readFile: async (p) => t.client.readFile(t.instance, await resolveLinks(t, toGuestPath(t, p))),
		createReadStream: (p, { signal }) => {
			const guest = toGuestPath(t, p);
			return (async function* () {
				yield* t.client.readFileStream(t.instance, await resolveLinks(t, guest), signal);
			})();
		},
		detectImageMimeType: async (p) => {
			try {
				const guest = await resolveLinks(t, toGuestPath(t, p));
				const chunks: Buffer[] = [];
				let size = 0;
				for await (const chunk of t.client.readFileStream(t.instance, guest)) {
					chunks.push(Buffer.from(chunk));
					size += chunk.length;
					if (size >= 16) break; // leaving the loop destroys the HTTP response
				}
				return sniffImage(Buffer.concat(chunks));
			} catch {
				return null;
			}
		},
	};
}

/** Write preserving the existing mode/owner; new files belong to the agent user. */
async function writeGuestFile(t: IncusTarget, p: string, content: string): Promise<void> {
	let guest = toGuestPath(t, p);
	let exists = false;
	try {
		guest = await resolveLinks(t, guest);
		exists = true;
	} catch (e) {
		if ((e as IncusError).code !== "ENOENT") throw e;
	}
	if (exists) {
		await t.client.writeFile(t.instance, guest, content);
	} else {
		await t.client.writeFile(t.instance, guest, content, { mode: 0o644, uid: t.uid, gid: t.gid });
	}
}

export function createIncusWriteOps(t: IncusTarget): WriteOperations {
	return {
		writeFile: (p, content) => writeGuestFile(t, p, content),
		mkdir: (dir) => t.client.mkdirp(t.instance, toGuestPath(t, dir), { uid: t.uid, gid: t.gid }),
	};
}

export function createIncusEditOps(t: IncusTarget): EditOperations {
	const read = createIncusReadOps(t);
	return {
		access: async (p) => {
			await accessCheck(t, p, true);
		},
		readFile: read.readFile,
		writeFile: (p, content) => writeGuestFile(t, p, content),
	};
}

// ------------------------------------------------------------------ bash

/** Variables pi adds for the session; everything else from the host environment stays on the host. */
const FORWARDED_ENV = /^PI_(SESSION_ID|SESSION_FILE|PROVIDER|MODEL|REASONING_LEVEL)$/;

export function baseEnvironment(t: Pick<IncusTarget, "user" | "home" | "environment">): Record<string, string> {
	return {
		PATH: `${t.home}/.local/bin:${t.home}/.nix-profile/bin:/nix/var/nix/profiles/default/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
		HOME: t.home,
		USER: t.user,
		LOGNAME: t.user,
		LANG: "C.UTF-8",
		TERM: "dumb",
		...t.environment,
	};
}

const scopeUnit = (id: string) => `pi-exec-${id}.scope`;

/**
 * Every command runs in its own transient systemd scope: incusd starts systemd-run as root, which
 * registers the scope and then switches to the agent. Incus delivers the control-socket signal only
 * to the top process, so on abort or timeout the whole scope (its cgroup) is killed instead; that
 * also catches children that daemonized, called setsid or cleared their environment.
 */
function scopeArgs(t: Pick<IncusTarget, "uid" | "gid">, id: string): string[] {
	return ["/usr/bin/systemd-run", "--scope", "--quiet", "--collect", `--unit=${scopeUnit(id)}`, `--uid=${t.uid}`, `--gid=${t.gid}`, "--"];
}

async function killScope(t: IncusTarget, id: string): Promise<void> {
	try {
		// Fails harmlessly if the scope has already emptied and gone.
		await t.client.exec(t.instance, ["/usr/bin/systemctl", "kill", "--signal=SIGKILL", scopeUnit(id)]);
	} catch {
		/* best effort */
	}
}

/**
 * $1 shell, $2 command. The command's stderr joins its stdout (pi shows them as one stream), which
 * leaves the real stderr to report the exit code the moment the command is done, even if a
 * background child (`server &`) still holds stdout open.
 */
const RUN = `"$1" -c "$2" 2>&1; echo "exit:$?" >&2`;

export function createIncusBashOps(t: IncusTarget): BashOperations {
	return {
		exec: async (command, cwd, { onData, signal, timeout, env }) => {
			if (signal?.aborted) throw new Error("aborted");
			const id = randomUUID();
			const environment = baseEnvironment(t);
			for (const [k, v] of Object.entries(env ?? {})) {
				if (FORWARDED_ENV.test(k) && typeof v === "string") environment[k] = v;
			}

			const controller = new AbortController();
			// Kill the scope as soon as we give up on the command: background children holding stdout
			// open could otherwise keep the Incus operation (and us) waiting.
			let killed: Promise<void> | undefined;
			controller.signal.addEventListener("abort", () => {
				killed = killScope(t, id);
			});
			let timedOut = false;
			const onAbort = () => controller.abort();
			signal?.addEventListener("abort", onAbort, { once: true });
			const timer =
				timeout && timeout > 0
					? setTimeout(() => {
							timedOut = true;
							controller.abort();
						}, timeout * 1000)
					: undefined;

			let status = "";
			let finish!: (code: number) => void;
			const finished = new Promise<number>((r) => {
				finish = r;
			});
			try {
				const exitCode = await t.client.exec(t.instance, [...scopeArgs(t, id), "/bin/sh", "-c", RUN, "sh", t.shell, command], {
					cwd: toGuestPath(t, cwd),
					environment, // user and group stay root: systemd-run switches to the agent
					onStdout: onData,
					onStderr: (d) => {
						status += d.toString("latin1");
						const m = /^exit:(\d+)\n/m.exec(status);
						if (m) finish(Number(m[1]));
					},
					finished,
					signal: controller.signal,
				});
				if (signal?.aborted) throw new Error("aborted");
				if (timedOut) throw new Error(`timeout:${timeout}`);
				return { exitCode };
			} catch (error) {
				if (signal?.aborted) throw new Error("aborted");
				if (timedOut) throw new Error(`timeout:${timeout}`);
				throw error;
			} finally {
				if (timer) clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				if (killed) await killed;
			}
		},
	};
}

export { IncusError };
