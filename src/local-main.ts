import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { findScopedSettings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { EphemeralTurnOptions, EphemeralTurnResult } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { escapeHarnessTags } from "@oh-my-pi/pi-coding-agent/session/harness-tags";
import { cfgTaskCrossInstance } from "@oh-my-pi/pi-coding-agent/task/settings";
import { errorText } from "./errors.ts";
import type { LocalMain } from "./node.ts";
import { MAX_ANSWER_BYTES, type Response, type Sender, truncateUtf8 } from "./protocol.ts";

/** The usage-journal name of the side turns that answer peer questions. */
export const ASK_PURPOSE = "omp-peers-ask";

/** A tool call the session is still generating: the side turn's snapshot holds only finished messages. */
export type InflightCall = { name: string; path: string | undefined; chars: number };

export function inflightCalls(message: AgentMessage | undefined): InflightCall[] {
	if (message?.role !== "assistant") return [];
	const calls: InflightCall[] = [];
	for (const block of message.content) {
		if (block.type !== "toolCall") continue;
		const path: unknown = block.arguments?.path;
		calls.push({
			name: block.name,
			path: typeof path === "string" ? path : undefined,
			chars: JSON.stringify(block.arguments ?? {}).length,
		});
	}
	return calls;
}

function askPrompt(question: string, from: Sender, inflight: readonly InflightCall[]): string {
	return [
		`Side question from ${escapeHarnessTags(from.agentId)} in omp pid ${from.pid} (cwd ${escapeHarnessTags(from.cwd)}):`,
		"",
		escapeHarnessTags(question),
		"",
		...(inflight.length === 0
			? []
			: [
					"Tool calls you are still writing, not yet in this snapshot of your conversation:",
					...inflight.map(
						(call) => `- \`${call.name}\`${call.path === undefined ? "" : ` (${call.path})`}: ${call.chars} characters of arguments so far`,
					),
					"",
				]),
		"Answer it from your current context. This is a /btw-style side turn: the answer goes back to the asker only, it is not added to your conversation, and you cannot call tools here.",
	].join("\n");
}

export type MainContext = {
	readonly agent: Pick<ExtensionContext["agent"], "id">;
	readonly sessionManager: Pick<ExtensionContext["sessionManager"], "getSessionId">;
	readonly runEphemeralTurn?: (options: EphemeralTurnOptions) => Promise<Pick<EphemeralTurnResult, "replyText">>;
};

export function localMain(ctx: MainContext, inflight: () => readonly InflightCall[]): LocalMain {
	const settings = findScopedSettings();
	let answering: AbortController | undefined;

	async function ask(question: string, from: Sender, closed: AbortSignal): Promise<Response> {
		if (answering) return { kind: "error", code: "ask_busy", message: "this session is already answering a side question" };
		const controller = new AbortController();
		answering = controller;
		try {
			if (!ctx.runEphemeralTurn || !settings || !cfgTaskCrossInstance.get(settings)) {
				return { kind: "error", code: "ask_unsupported", message: "side questions are unavailable between these peers" };
			}
			const result = await ctx.runEphemeralTurn({
				promptText: askPrompt(question, from, inflight()),
				signal: AbortSignal.any([closed, controller.signal]),
				tools: false,
				replyMaxBytes: Infinity,
				purpose: ASK_PURPOSE,
			});
			const answer = truncateUtf8(result.replyText, MAX_ANSWER_BYTES);
			return { kind: "answer", text: answer.text, truncated: answer.truncated };
		} catch (error) {
			return { kind: "error", code: "ask_failed", message: errorText(error) };
		} finally {
			answering = undefined;
		}
	}

	return {
		agentId: ctx.agent.id,
		sessionId: () => ctx.sessionManager.getSessionId(),
		ask,
		stop: () => answering?.abort(),
	};
}
