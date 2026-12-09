import { realpathSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type IpcConnection, IpcServer, ipcEndpoint } from "@oh-my-pi/pi-natives";
import { MAX_FRAME_BYTES, parseRequest, type Response, type Sender } from "./protocol.ts";

export function peersDir(): string {
	if (process.platform === "win32") return path.join(realpathSync.native(os.tmpdir()), "omp-peers");
	return path.join("/tmp", `omp-${os.userInfo().uid}`, "peers");
}

export function endpointFor(dir: string, pid: number): string {
	return ipcEndpoint(dir, String(pid));
}

/**
 * POSIX only. Create the parent of `dir` if missing and refuse it unless this user owns it with mode 0700:
 * under the world-writable `/tmp`, another user could create it first and then remove or replace endpoints
 * in it.
 */
async function claimPrivateParent(dir: string): Promise<void> {
	const parent = path.dirname(dir);
	await fs.mkdir(parent, { recursive: true, mode: 0o700 });
	const stat = await fs.lstat(parent);
	const uid = os.userInfo().uid;
	if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) !== 0) {
		throw new Error(
			`${parent} must be a directory owned by uid ${uid} with mode 0700; found uid ${stat.uid}, mode ${(stat.mode & 0o777).toString(8)}`,
		);
	}
}

export interface LocalMain {
	readonly agentId: string;
	sessionId(): string;
	ask(question: string, from: Sender, signal: AbortSignal): Promise<Response>;
	stop(): void;
}

export type Warn = (message: string, error: unknown) => void;

export class PeerNode {
	readonly #dir: string;
	readonly #pid: number;
	readonly #mains = new Map<string, LocalMain>();
	#server: IpcServer | undefined;
	#reconciling: Promise<void> = Promise.resolve();
	#warn: Warn = () => {};

	constructor(dir: string, pid = process.pid) {
		this.#dir = dir;
		this.#pid = pid;
	}

	add(main: LocalMain, warn: Warn): Promise<void> {
		this.#warn = warn;
		this.#mains.get(main.agentId)?.stop();
		this.#mains.set(main.agentId, main);
		return this.#schedule();
	}

	remove(agentId: string): Promise<void> {
		const main = this.#mains.get(agentId);
		if (main === undefined) return this.#reconciling;
		main.stop();
		this.#mains.delete(agentId);
		return this.#schedule();
	}

	#schedule(): Promise<void> {
		this.#reconciling = this.#reconciling.then(() => this.#reconcile());
		return this.#reconciling;
	}

	async #reconcile(): Promise<void> {
		try {
			if (this.#mains.size > 0 && this.#server === undefined) {
				if (process.platform !== "win32") await claimPrivateParent(this.#dir);
				const server = await IpcServer.listen(
					endpointFor(this.#dir, this.#pid),
					{ framing: "lines", maxFrameBytes: MAX_FRAME_BYTES },
					(connection) => this.#accept(connection),
				);
				server.unref();
				this.#server = server;
			} else if (this.#mains.size === 0 && this.#server !== undefined) {
				const server = this.#server;
				this.#server = undefined;
				await server.close();
			}
		} catch (error) {
			this.#warn("omp-peers endpoint change failed", error);
		}
	}

	#accept(connection: IpcConnection): void {
		connection.unref();
		const closed = new AbortController();
		let answered = false;
		connection.start(
			(line) => {
				if (answered) return;
				answered = true;
				void this.#respond(line, closed.signal).then((response) => {
					connection.send(JSON.stringify(response));
					connection.end();
				});
			},
			() => closed.abort(),
		);
	}

	async #respond(line: string, closed: AbortSignal): Promise<Response> {
		const parsed = parseRequest(line);
		if (parsed.kind === "invalid") return { kind: "error", code: parsed.code, message: parsed.message };
		const { to, question, from } = parsed.value;
		for (const main of this.#mains.values()) {
			if (main.sessionId() === to) return main.ask(question, from, closed);
		}
		return { kind: "error", code: "target_not_found", message: "the native peer no longer hosts that main session" };
	}
}

declare global {
	var ompPeersNode: PeerNode | undefined;
}

globalThis.ompPeersNode ??= new PeerNode(peersDir());

export const node: PeerNode = globalThis.ompPeersNode;
