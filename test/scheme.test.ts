import { afterEach, describe, expect, test } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { parseInternalUrl, type SchemeHost } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { type IpcConnection, IpcServer } from "@oh-my-pi/pi-natives";
import { endpointFor } from "../src/node.ts";
import { MAX_FRAME_BYTES, MAX_TEXT_BYTES, PROTOCOL_VERSION, parseRequest } from "../src/protocol.ts";
import { createPeerScheme, type PeerSession, peerScheme } from "../src/scheme.ts";
import { askerSession, askPeer, privatePeersDir } from "./fixtures.ts";

const TARGET = 3_000_001;
const TARGET_URL = `peer://${TARGET}?ask`;
const USAGE = "Use write peer://<pid>?ask for side questions, read agent://peers?all for discovery, and write agent://<pid> for messages.";
const UNAVAILABLE = { text: "Native peer access is unavailable in this session.", isError: true };
const NO_TARGET = { text: `No addressable native main session at agent://${TARGET}. Read agent://peers?all.`, isError: true };
const HOST: SchemeHost = {
	skillUriAccess: false,
	ruleCount: 0,
	securityEnabled: false,
	settingsApproval: false,
	outReplies: false,
	subagent: false,
};

const servers: IpcServer[] = [];

afterEach(async () => {
	await Promise.all(servers.splice(0).map((server) => server.close()));
});

function withRoster(entries: ReadonlyArray<{ pid: number; sessionId: string | null }>, dir = privatePeersDir("scheme")) {
	const reads: PeerSession[] = [];
	const scheme = createPeerScheme({
		dir,
		timeoutMs: 2_000,
		roster: async (session) => {
			reads.push(session);
			return JSON.stringify(entries);
		},
	});
	return { scheme, reads, dir };
}

async function fakePeer(dir: string, onLine: (line: string, connection: IpcConnection) => void): Promise<void> {
	const server = await IpcServer.listen(endpointFor(dir, TARGET), { framing: "lines", maxFrameBytes: MAX_FRAME_BYTES }, (connection) =>
		connection.start(
			(line) => onLine(line, connection),
			() => {},
		),
	);
	servers.push(server);
}

describe("peer:// in the system prompt and help", () => {
	test("the prompt line appears only with cross-instance agents and agent messaging not turned off", () => {
		const line =
			"write peer://<pid>?ask — ask a main session from agent://peers?all a side question; its answer is the write result, not a message in its conversation.";
		expect(peerScheme.promptDoc({ ...HOST, crossInstanceAgents: true })).toBe(line);
		expect(peerScheme.promptDoc({ ...HOST, crossInstanceAgents: true, agentMessaging: true })).toBe(line);
		expect(peerScheme.promptDoc({ ...HOST, crossInstanceAgents: true, agentMessaging: false })).toBeUndefined();
		expect(peerScheme.promptDoc({ ...HOST, crossInstanceAgents: false })).toBeUndefined();
		expect(peerScheme.promptDoc(HOST)).toBeUndefined();
	});

	test("the reference states the limits, with the timeout the scheme was built with", () => {
		expect(peerScheme.promptReference()).toBe(
			"peer://<pid>?ask is write-only. Both peers need omp-peers enabled. One question per target at a time; cancellation or the 5-minute timeout aborts the side turn. Questions: 64 KiB; answers are cut at 32 KiB.",
		);
		expect(createPeerScheme({ dir: "/unused", timeoutMs: 120_000, roster: async () => "[]" }).promptReference()).toContain(
			"the 2-minute timeout",
		);
	});

	test("reading peer:// points at the write form, discovery and messaging", async () => {
		await expect(peerScheme.resolve(parseInternalUrl(TARGET_URL))).rejects.toThrow(USAGE);
	});
});

describe("write refuses before it reaches a peer", () => {
	test("a URL other than peer://<positive safe pid>?ask gets the usage", async () => {
		const { scheme, reads } = withRoster([]);
		for (const url of [
			`peer://${TARGET}`,
			`peer://${TARGET}?ask&x=1`,
			`peer://${TARGET}?tell`,
			"peer://0?ask",
			"peer://012?ask",
			"peer://-5?ask",
			"peer://abc?ask",
			"peer://9007199254740993?ask",
		]) {
			expect({ url, reply: await askPeer(scheme, url, "q", { session: askerSession() }) }).toEqual({
				url,
				reply: { text: USAGE, isError: true },
			});
		}
		expect(reads).toEqual([]);
	});

	test("asking this process is refused", async () => {
		const { scheme } = withRoster([]);
		expect(await askPeer(scheme, `peer://${process.pid}?ask`, "q", { session: askerSession() })).toEqual({
			text: "Choose another omp process from agent://peers?all.",
			isError: true,
		});
	});

	test("an empty, blank or over-64-KiB question is refused; exactly 64 KiB passes", async () => {
		const { scheme, reads } = withRoster([]);
		const bounds = { text: "A question must be non-empty and at most 64 KiB.", isError: true };
		for (const question of ["", " \n\t", "x".repeat(MAX_TEXT_BYTES + 1), "é".repeat(MAX_TEXT_BYTES / 2 + 1)]) {
			expect(await askPeer(scheme, TARGET_URL, question, { session: askerSession() })).toEqual(bounds);
		}
		expect(reads).toEqual([]);
		expect(await askPeer(scheme, TARGET_URL, "é".repeat(MAX_TEXT_BYTES / 2), { session: askerSession() })).toEqual(NO_TARGET);
	});

	test("without a session, with IRC disabled, or with cross-instance messaging off, native peers are unavailable", async () => {
		const { scheme, reads } = withRoster([]);
		expect(await askPeer(scheme, TARGET_URL, "q")).toEqual(UNAVAILABLE);
		expect(await askPeer(scheme, TARGET_URL, "q", {})).toEqual(UNAVAILABLE);
		expect(await askPeer(scheme, TARGET_URL, "q", { session: askerSession(Settings.isolated(), { enableIrc: false }) })).toEqual(
			UNAVAILABLE,
		);
		expect(await askPeer(scheme, TARGET_URL, "q", { session: askerSession(Settings.isolated({ "task.crossInstance": false })) })).toEqual(
			UNAVAILABLE,
		);
		expect(reads).toEqual([]);
		expect(await askPeer(scheme, TARGET_URL, "q", { session: askerSession(Settings.isolated(), { enableIrc: true }) })).toEqual(NO_TARGET);
	});

	test("a subagent, /tan fork or advisor asks only while subagent messaging is on; a main session ignores that setting", async () => {
		const { scheme } = withRoster([]);
		const messagingOff = Settings.isolated({ "task.peerMessaging": false });
		for (const kind of [{ taskDepth: 1 }, { tanFork: true }, { advisor: true }]) {
			expect({ kind, reply: await askPeer(scheme, TARGET_URL, "q", { session: askerSession(messagingOff, kind) }) }).toEqual({
				kind,
				reply: UNAVAILABLE,
			});
			expect({ kind, reply: await askPeer(scheme, TARGET_URL, "q", { session: askerSession(Settings.isolated(), kind) }) }).toEqual({
				kind,
				reply: NO_TARGET,
			});
		}
		expect(await askPeer(scheme, TARGET_URL, "q", { session: askerSession(messagingOff, { taskDepth: 0 }) })).toEqual(NO_TARGET);
	});

	test("a pid missing from the asker's roster, or listed without a main session, is not addressable", async () => {
		const session = askerSession();
		for (const entries of [[{ pid: TARGET + 1, sessionId: "other" }], [{ pid: TARGET, sessionId: null }]]) {
			const { scheme, reads } = withRoster(entries);
			expect(await askPeer(scheme, TARGET_URL, "q", { session })).toEqual(NO_TARGET);
			expect(reads).toEqual([session]);
		}
	});
});

describe("write reports every outcome of the exchange", () => {
	test("the request names the roster's session and the asker; the answer comes back as the write result", async () => {
		const { scheme, dir } = withRoster([{ pid: TARGET, sessionId: "target-session" }]);
		const received: unknown[] = [];
		await fakePeer(dir, (line, connection) => {
			received.push(parseRequest(line));
			connection.send(JSON.stringify({ kind: "answer", text: "hello", truncated: false }));
			connection.end();
		});
		expect(await askPeer(scheme, TARGET_URL, "status?", { session: askerSession() })).toEqual({
			text: `Answer from agent://${TARGET}:\n\nhello`,
			isError: false,
		});
		expect(await askPeer(scheme, TARGET_URL, "again?", { session: askerSession(Settings.isolated(), { getAgentId: undefined }) })).toEqual({
			text: `Answer from agent://${TARGET}:\n\nhello`,
			isError: false,
		});
		const asker = { pid: process.pid, cwd: "/work/asker" };
		expect(received).toEqual([
			{
				kind: "ok",
				value: { v: PROTOCOL_VERSION, kind: "ask", to: "target-session", from: { ...asker, agentId: "Asker" }, question: "status?" },
			},
			{
				kind: "ok",
				value: { v: PROTOCOL_VERSION, kind: "ask", to: "target-session", from: { ...asker, agentId: "Main" }, question: "again?" },
			},
		]);
	});

	test("an error reply, a malformed reply and a close without a reply are reported as errors", async () => {
		const { scheme, dir } = withRoster([{ pid: TARGET, sessionId: "target-session" }]);
		const replies = [
			JSON.stringify({ kind: "error", code: "target_not_found", message: "gone" }),
			"not json",
			JSON.stringify({ kind: "answer", text: 1 }),
			undefined,
		];
		await fakePeer(dir, (_line, connection) => {
			const reply = replies.shift();
			if (reply !== undefined) connection.send(reply);
			connection.end();
		});
		const session = askerSession();
		expect(await askPeer(scheme, TARGET_URL, "q", { session })).toEqual({
			text: `agent://${TARGET} did not answer: target_not_found: gone`,
			isError: true,
		});
		const notJson = await askPeer(scheme, TARGET_URL, "q", { session });
		expect(notJson.isError).toBe(true);
		expect(notJson.text).toStartWith("Invalid side question response: not JSON: ");
		const wrongShape = await askPeer(scheme, TARGET_URL, "q", { session });
		expect(wrongShape.isError).toBe(true);
		expect(wrongShape.text).toStartWith("Invalid side question response: ");
		expect(await askPeer(scheme, TARGET_URL, "q", { session })).toEqual({
			text: "Side question connection closed: closed without a response.",
			isError: true,
		});
	});

	test("no endpoint is unreachable; an already cancelled write sends nothing", async () => {
		const { scheme, dir } = withRoster([{ pid: TARGET, sessionId: "target-session" }]);
		const unreachable = await askPeer(scheme, TARGET_URL, "q", { session: askerSession() });
		expect(unreachable.isError).toBe(true);
		expect(unreachable.text).toStartWith(`Side questions unavailable at agent://${TARGET}: no reachable omp-peers endpoint (`);
		let asked = false;
		await fakePeer(dir, () => {
			asked = true;
		});
		const cancelled = new AbortController();
		cancelled.abort();
		expect(await askPeer(scheme, TARGET_URL, "q", { session: askerSession(), signal: cancelled.signal })).toEqual({
			text: "Side question cancelled.",
			isError: true,
		});
		expect(asked).toBe(false);
	});
});
