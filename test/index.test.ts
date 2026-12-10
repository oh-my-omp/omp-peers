import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { Settings, withActiveSettings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import type { Extension } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { getPluginSettings } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { logger } from "@oh-my-pi/pi-utils";
import { createOmpPeers } from "../index.ts";
import { stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { exchange } from "../src/client.ts";
import { PeerNode } from "../src/node.ts";
import { PROTOCOL_VERSION, type Request } from "../src/protocol.ts";
import { peerScheme } from "../src/scheme.ts";
import { assistant, privatePeersDir, SideTurns } from "./fixtures.ts";

const PID = 3_000_002;
const SESSION = "main-session";
const HOOKS = ["message_end", "message_update", "session_shutdown", "session_start"];
const request: Request = {
	v: PROTOCOL_VERSION,
	kind: "ask",
	to: SESSION,
	from: { pid: 7, agentId: "Scout", cwd: "/work" },
	question: "status?",
};

let records: logger.LogEvent[] = [];

beforeEach(() => {
	globalThis.ompPeersEnabled = undefined;
	InternalUrlRouter.instance().unregister("peer");
	records = [];
	logger.setLogForwarder({ emit: (event) => records.push(event), flush() {} });
});

afterEach(() => {
	logger.setLogForwarder(undefined);
	InternalUrlRouter.instance().unregister("peer");
	globalThis.ompPeersEnabled = undefined;
});

function load(peers: PeerNode, readSettings: typeof getPluginSettings = async () => ({})): Promise<Extension> {
	return loadExtensionFromFactory(createOmpPeers(peers, readSettings), process.cwd(), new EventBus(), new ExtensionRuntime(), "omp-peers");
}

async function emit(extension: Extension, event: string, payload: object, ctx?: ExtensionContext): Promise<void> {
	for (const handler of extension.handlers.get(event) ?? []) await withActiveSettings(Settings.isolated(), () => handler(payload, ctx));
}

function session(kind: ExtensionContext["agent"]["kind"], mode: ExtensionContext["mode"], turns: SideTurns): ExtensionContext {
	return stubExtensionContext({
		agent: { kind, id: "Main", name: kind, depth: 0 },
		mode,
		sessionManager: SessionManager.inMemory(undefined, undefined, { sessionId: SESSION }),
		runEphemeralTurn: turns.run,
	});
}

const warnings = (): Array<Pick<logger.LogEvent, "message" | "context">> =>
	records.filter((record) => record.level === "warn").map(({ message, context }) => ({ message, context }));

describe("the enabled setting", () => {
	test("is read for omp-peers once per process; false keeps peer:// and every hook out", async () => {
		const reads: Array<readonly [string, string]> = [];
		const readSettings = async (name: string, cwd: string): Promise<Record<string, unknown>> => {
			reads.push([name, cwd]);
			return { enabled: false };
		};
		const node = new PeerNode(privatePeersDir("index"), PID);
		const first = await load(node, readSettings);
		const second = await load(node, readSettings);
		expect(reads).toEqual([["omp-peers", process.cwd()]]);
		expect([...first.handlers.keys(), ...second.handlers.keys()]).toEqual([]);
		expect(InternalUrlRouter.instance().getHandler("peer")).toBeUndefined();
	});

	test("unset or true registers peer:// and the session hooks without a warning", async () => {
		for (const settings of [{}, { enabled: true }]) {
			globalThis.ompPeersEnabled = undefined;
			InternalUrlRouter.instance().unregister("peer");
			const extension = await load(new PeerNode(privatePeersDir("index"), PID), async () => settings);
			expect({ settings, hooks: [...extension.handlers.keys()].sort() }).toEqual({ settings, hooks: HOOKS });
			expect(InternalUrlRouter.instance().getHandler("peer")).toBe(peerScheme);
		}
		expect(warnings()).toEqual([]);
	});

	test("an invalid or unreadable value warns and keeps omp-peers on", async () => {
		const extension = await load(new PeerNode(privatePeersDir("index"), PID), async () => ({ enabled: "yes" }));
		expect([...extension.handlers.keys()].sort()).toEqual(HOOKS);
		globalThis.ompPeersEnabled = undefined;
		const unreadable = await load(new PeerNode(privatePeersDir("index"), PID), async () => {
			throw new Error("lockfile unreadable");
		});
		expect([...unreadable.handlers.keys()].sort()).toEqual(HOOKS);
		expect(InternalUrlRouter.instance().getHandler("peer")).toBe(peerScheme);
		expect(warnings()).toEqual([
			{ message: "omp-peers ignored its invalid `enabled` setting", context: { value: "yes" } },
			{ message: "omp-peers could not read its plugin settings", context: { error: "lockfile unreadable" } },
		]);
	});
});

describe("session hooks", () => {
	test("only a main session in tui or rpc mode serves side questions, until it shuts down", async () => {
		const dir = privatePeersDir("index");
		const node = new PeerNode(dir, PID);
		const turns = new SideTurns();
		turns.script(async () => "here");
		const skipped = [
			["sub", "tui"],
			["main", "print"],
			["main", "json"],
		] as const;
		for (const [kind, mode] of skipped) {
			const extension = await load(node);
			await emit(extension, "session_start", { type: "session_start" }, session(kind, mode, turns));
			expect({ kind, mode, reached: (await exchange(dir, PID, request, 2_000)).kind }).toEqual({ kind, mode, reached: "unreachable" });
			await emit(extension, "session_shutdown", { type: "session_shutdown" });
		}
		for (const mode of ["rpc", "tui"] as const) {
			const extension = await load(node);
			await emit(extension, "session_start", { type: "session_start" }, session("main", mode, turns));
			expect({ mode, reached: await exchange(dir, PID, request, 2_000) }).toEqual({
				mode,
				reached: { kind: "response", response: { kind: "answer", text: "here", truncated: false } },
			});
			await emit(extension, "session_shutdown", { type: "session_shutdown" });
			expect({ mode, reached: (await exchange(dir, PID, request, 2_000)).kind }).toEqual({ mode, reached: "unreachable" });
		}
		expect(turns.calls).toHaveLength(2);
	});

	test("a question sees the tool call the session is streaming, and not before the session starts, after the message ends or across a restart", async () => {
		const dir = privatePeersDir("index");
		const node = new PeerNode(dir, PID);
		const turns = new SideTurns();
		const extension = await load(node);
		const editing = assistant([{ type: "toolCall", id: "1", name: "edit", arguments: { path: "src/a.ts" } }]);
		const update = { type: "message_update", message: editing };
		const inflight = "- `edit` (src/a.ts): 19 characters of arguments so far";
		const sees = async (): Promise<boolean> => {
			await exchange(dir, PID, request, 2_000);
			return turns.calls.at(-1)?.promptText.includes(inflight) ?? false;
		};

		await emit(extension, "message_update", update);
		await emit(extension, "session_start", { type: "session_start" }, session("main", "tui", turns));
		expect(await sees()).toBe(false);
		await emit(extension, "message_update", { type: "message_update", message: { role: "user", content: "go", timestamp: 0 } });
		expect(await sees()).toBe(false);
		await emit(extension, "message_update", update);
		expect(await sees()).toBe(true);
		await emit(extension, "message_end", { type: "message_end", message: editing });
		expect(await sees()).toBe(false);
		await emit(extension, "message_update", update);
		await emit(extension, "session_shutdown", { type: "session_shutdown" });
		await emit(extension, "session_start", { type: "session_start" }, session("main", "tui", turns));
		expect(await sees()).toBe(false);
		await emit(extension, "session_shutdown", { type: "session_shutdown" });
		expect(turns.calls).toHaveLength(5);
	});
});
