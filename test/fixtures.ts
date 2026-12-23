import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { parseInternalUrl, type WriteContext } from "@oh-my-pi/pi-coding-agent/internal-urls";
import type { EphemeralTurnOptions, EphemeralTurnResult } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import type { MainContext } from "../src/local-main.ts";
import type { PeerScheme, PeerSession } from "../src/scheme.ts";

type Assistant = Extract<AgentMessage, { role: "assistant" }>;

export type SideTurn = (options: EphemeralTurnOptions) => Promise<string>;

export type Reply = { readonly text: string; readonly isError: boolean };

export function privatePeersDir(label: string): string {
	return join(mkdtempSync(join(tmpdir(), `omp-peers-${label}-`)), "peers");
}

export function assistant(content: Assistant["content"]): Assistant {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: 0,
	};
}

export class SideTurns {
	readonly calls: EphemeralTurnOptions[] = [];
	#script: SideTurn = async () => "answer";

	script(next: SideTurn): void {
		this.#script = next;
	}

	readonly run = async (options: EphemeralTurnOptions): Promise<EphemeralTurnResult> => {
		this.calls.push(options);
		const replyText = await this.#script(options);
		const assistantMessage: Assistant = { ...assistant([{ type: "text", text: replyText }]), stopReason: "stop" };
		return { replyText, assistantMessage, messages: [assistantMessage] };
	};
}

export function heldTurn(): {
	readonly turn: SideTurn;
	readonly started: Promise<EphemeralTurnOptions>;
	readonly aborted: Promise<void>;
	release(text: string): void;
} {
	const started = Promise.withResolvers<EphemeralTurnOptions>();
	const released = Promise.withResolvers<string>();
	const aborted = Promise.withResolvers<void>();
	const turn: SideTurn = (options) => {
		started.resolve(options);
		const reply = Promise.withResolvers<string>();
		const abort = (): void => {
			aborted.resolve();
			reply.reject(new Error("side turn aborted"));
		};
		if (options.signal?.aborted) abort();
		options.signal?.addEventListener("abort", abort, { once: true });
		void released.promise.then(reply.resolve);
		return reply.promise;
	};
	return { turn, started: started.promise, aborted: aborted.promise, release: released.resolve };
}

export async function within<T>(
	promise: Promise<T>,
	ms: number,
): Promise<{ readonly settled: true; readonly value: T } | { readonly settled: false }> {
	const { promise: elapsed, resolve } = Promise.withResolvers<{ readonly settled: false }>();
	const timer = setTimeout(() => resolve({ settled: false }), ms);
	try {
		return await Promise.race([promise.then((value) => ({ settled: true as const, value })), elapsed]);
	} finally {
		clearTimeout(timer);
	}
}

export function mainContext(agentId: string, sessionId: string, runEphemeralTurn?: MainContext["runEphemeralTurn"]): MainContext {
	return { agent: { id: agentId }, sessionManager: { getSessionId: () => sessionId }, runEphemeralTurn };
}

export function askerSession(settings: Settings = Settings.isolated(), extra: Partial<PeerSession> = {}): PeerSession {
	return {
		cwd: "/work/asker",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		getAgentId: () => "Asker",
		settings,
		...extra,
	};
}

export async function askPeer(scheme: PeerScheme, url: string, question: string, context?: WriteContext): Promise<Reply> {
	const result = await scheme.write(parseInternalUrl(url), question, context);
	if (!result) throw new Error(`${url} returned no write result`);
	return {
		text: result.content.map((block) => (block.type === "text" ? block.text : `<${block.type}>`)).join(""),
		isError: result.isError === true,
	};
}
