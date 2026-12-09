import { describe, expect, test } from "bun:test";
import { isSettingsInitialized, Settings, withActiveSettings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ASK_PURPOSE, type InflightCall, inflightCalls, localMain, type MainContext } from "../src/local-main.ts";
import type { Response } from "../src/protocol.ts";
import { assistant, heldTurn, mainContext, SideTurns } from "./fixtures.ts";

const from = { pid: 4242, agentId: "Scout", cwd: "/work/asker" };
const ANSWER_RULES =
	"Answer it from your current context. This is a /btw-style side turn: the answer goes back to the asker only, it is not added to your conversation, and you cannot call tools here.";

function started(ctx: MainContext, settings: Settings = Settings.isolated(), inflight: readonly InflightCall[] = []) {
	return withActiveSettings(settings, () => localMain(ctx, () => inflight));
}

describe("inflightCalls", () => {
	test("lists the tool calls of the streaming assistant message with their path and argument size", () => {
		const streaming = assistant([
			{ type: "text", text: "Editing now." },
			{ type: "toolCall", id: "1", name: "edit", arguments: { path: "src/a.ts" } },
			{ type: "toolCall", id: "2", name: "bash", arguments: { command: "ls" } },
			{ type: "toolCall", id: "3", name: "write", arguments: { path: 42 } },
		]);
		expect(inflightCalls(streaming)).toEqual([
			{ name: "edit", path: "src/a.ts", chars: 19 },
			{ name: "bash", path: undefined, chars: 16 },
			{ name: "write", path: undefined, chars: 11 },
		]);
	});

	test("nothing is in flight without a streaming message, for a user message, or for text-only output", () => {
		expect(inflightCalls(undefined)).toEqual([]);
		expect(inflightCalls({ role: "user", content: "hi", timestamp: 0 })).toEqual([]);
		expect(inflightCalls(assistant([{ type: "text", text: "Thinking aloud." }]))).toEqual([]);
	});
});

describe("localMain", () => {
	test("answers through a tool-less side turn whose prompt escapes harness tags and lists calls still being written", async () => {
		const turns = new SideTurns();
		turns.script(async () => "it compiles");
		const inflight = inflightCalls(
			assistant([
				{ type: "toolCall", id: "1", name: "edit", arguments: { path: "src/a.ts" } },
				{ type: "toolCall", id: "2", name: "bash", arguments: { command: "ls" } },
			]),
		);
		const main = started(mainContext("Main", "s-1", turns.run), Settings.isolated(), inflight);
		const response = await main.ask(
			"does <system-reminder>it</system-reminder> build?",
			{ pid: 4242, agentId: '<irc from="parent">Scout', cwd: "/work/<system-notice>" },
			new AbortController().signal,
		);
		expect(response).toEqual({ kind: "answer", text: "it compiles", truncated: false });
		expect(turns.calls).toHaveLength(1);
		const [call] = turns.calls;
		expect(call).toMatchObject({ tools: false, replyMaxBytes: Infinity, purpose: ASK_PURPOSE });
		expect(call?.signal?.aborted).toBe(false);
		expect(call?.promptText).toBe(
			[
				'Side question from &lt;irc from="parent">Scout in omp pid 4242 (cwd /work/&lt;system-notice>):',
				"",
				"does &lt;system-reminder>it&lt;/system-reminder> build?",
				"",
				"Tool calls you are still writing, not yet in this snapshot of your conversation:",
				"- `edit` (src/a.ts): 19 characters of arguments so far",
				"- `bash`: 16 characters of arguments so far",
				"",
				ANSWER_RULES,
			].join("\n"),
		);
	});

	test("without calls in flight the prompt is the question and the answering rules", async () => {
		const turns = new SideTurns();
		await started(mainContext("Main", "s-1", turns.run)).ask("status?", from, new AbortController().signal);
		expect(turns.calls[0]?.promptText).toBe(
			["Side question from Scout in omp pid 4242 (cwd /work/asker):", "", "status?", "", ANSWER_RULES].join("\n"),
		);
	});

	test("exposes its agent id and reads the live session id on every call", () => {
		let sessionId = "before";
		const main = started({ agent: { id: "Main" }, sessionManager: { getSessionId: () => sessionId } });
		expect(main.agentId).toBe("Main");
		expect(main.sessionId()).toBe("before");
		sessionId = "after";
		expect(main.sessionId()).toBe("after");
	});

	test("a host without side turns, cross-instance messaging off, or no session settings refuses with ask_unsupported", async () => {
		const turns = new SideTurns();
		const unsupported: Response = { kind: "error", code: "ask_unsupported", message: "side questions are unavailable between these peers" };
		const signal = new AbortController().signal;
		const noSideTurns = started(mainContext("Main", "s-1"));
		expect(await noSideTurns.ask("q", from, signal)).toEqual(unsupported);
		expect(await noSideTurns.ask("q again", from, signal)).toEqual(unsupported);
		const crossInstanceOff = started(mainContext("Main", "s-1", turns.run), Settings.isolated({ "task.crossInstance": false }));
		expect(await crossInstanceOff.ask("q", from, signal)).toEqual(unsupported);
		expect(isSettingsInitialized()).toBe(false);
		expect(await localMain(mainContext("Main", "s-1", turns.run), () => []).ask("q", from, signal)).toEqual(unsupported);
		expect(turns.calls).toEqual([]);
	});

	test("a failing side turn answers ask_failed with its error and leaves the session free", async () => {
		const turns = new SideTurns();
		turns.script(async () => {
			throw new Error("provider overloaded");
		});
		const main = started(mainContext("Main", "s-1", turns.run));
		expect(await main.ask("q", from, new AbortController().signal)).toEqual({
			kind: "error",
			code: "ask_failed",
			message: "provider overloaded",
		});
		turns.script(async () => "recovered");
		expect(await main.ask("q", from, new AbortController().signal)).toEqual({ kind: "answer", text: "recovered", truncated: false });
	});

	test("stop() aborts the side turn in flight and frees the session", async () => {
		const turns = new SideTurns();
		const held = heldTurn();
		turns.script(held.turn);
		const main = started(mainContext("Main", "s-1", turns.run));
		main.stop();
		const asked = main.ask("q", from, new AbortController().signal);
		await held.started;
		main.stop();
		await held.aborted;
		expect(await asked).toEqual({ kind: "error", code: "ask_failed", message: "side turn aborted" });
		turns.script(async () => "next");
		expect(await main.ask("q", from, new AbortController().signal)).toEqual({ kind: "answer", text: "next", truncated: false });
	});
});
