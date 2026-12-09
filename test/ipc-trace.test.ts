import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { Settings, withActiveSettings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IpcServer } from "@oh-my-pi/pi-natives";
import { exchange } from "../src/client.ts";
import { errorText } from "../src/errors.ts";
import { localMain } from "../src/local-main.ts";
import { endpointFor, type LocalMain, PeerNode, type Warn } from "../src/node.ts";
import { MAX_ANSWER_BYTES, MAX_FRAME_BYTES, PROTOCOL_VERSION, parseRequest, type Response } from "../src/protocol.ts";
import { createPeerScheme } from "../src/scheme.ts";
import { askerSession, askPeer, heldTurn, mainContext, privatePeersDir, type Reply, SideTurns, within } from "./fixtures.ts";

const TARGET = 3_000_003;
const SESSION = "target-session";
const URL = `peer://${TARGET}?ask`;
const LONG_REPLY = `a${"中".repeat(20_000)}`;

type Serve = (dir: string, main: LocalMain, warn: Warn) => Promise<() => Promise<void>>;

type Tamper = (main: LocalMain, fresh: () => LocalMain) => LocalMain;

type Peer = {
	readonly dir: string;
	readonly turns: SideTurns;
	ask(question: string, signal?: AbortSignal): Promise<Reply>;
};

const answered = (text: string): Reply => ({ text: `Answer from agent://${TARGET}:\n\n${text}`, isError: false });

const failOnWarn: Warn = (message, error) => {
	throw new Error(`${message}: ${errorText(error)}`);
};

const nodeServe: Serve = async (dir, main, warn) => {
	const node = new PeerNode(dir, TARGET);
	await node.add(main, warn);
	return () => node.remove(main.agentId);
};

const unguardedServe =
	(maxFrameBytes: number): Serve =>
	async (dir, main) => {
		const server = await IpcServer.listen(endpointFor(dir, TARGET), { framing: "lines", maxFrameBytes }, (connection) => {
			const closed = new AbortController();
			connection.start(
				(line) => {
					const parsed = parseRequest(line);
					const reply =
						parsed.kind === "ok"
							? main.ask(parsed.value.question, parsed.value.from, closed.signal)
							: Promise.resolve<Response>({ kind: "error", code: parsed.code, message: parsed.message });
					void reply.then((response) => {
						connection.send(JSON.stringify(response));
						connection.end();
					});
				},
				() => closed.abort(),
			);
		});
		return () => server.close();
	};

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
	await Promise.all(closers.splice(0).map((close) => close()));
});

async function peer(options: { timeoutMs?: number; tamper?: Tamper; serve?: Serve; dir?: string; warn?: Warn } = {}): Promise<Peer> {
	const dir = options.dir ?? privatePeersDir("trace");
	const turns = new SideTurns();
	const fresh = (): LocalMain =>
		withActiveSettings(Settings.isolated(), () => localMain(mainContext("Main", SESSION, turns.run), () => []));
	const main = options.tamper ? options.tamper(fresh(), fresh) : fresh();
	closers.push(await (options.serve ?? nodeServe)(dir, main, options.warn ?? failOnWarn));
	const scheme = createPeerScheme({
		dir,
		timeoutMs: options.timeoutMs ?? 5_000,
		roster: async () => JSON.stringify([{ pid: TARGET, sessionId: SESSION }]),
	});
	return { dir, turns, ask: (question, signal) => askPeer(scheme, URL, question, { session: askerSession(), signal }) };
}

async function singleFlight(target: Peer): Promise<string[]> {
	const violations: string[] = [];
	const held = heldTurn();
	target.turns.script(held.turn);
	const first = target.ask("first?");
	await held.started;
	const second = await within(target.ask("second?"), 1_000);
	const busy: Reply = {
		text: `agent://${TARGET} did not answer: ask_busy: this session is already answering a side question`,
		isError: true,
	};
	if (!second.settled) violations.push("a second question waited behind the first instead of being refused");
	else if (!Bun.deepEquals(second.value, busy)) violations.push(`a second question got ${JSON.stringify(second.value)}`);
	held.release("first answer");
	const firstReply = await first;
	if (!Bun.deepEquals(firstReply, answered("first answer"))) violations.push(`the first question got ${JSON.stringify(firstReply)}`);
	target.turns.script(async () => "third answer");
	const third = await target.ask("third?");
	if (!Bun.deepEquals(third, answered("third answer"))) violations.push(`a question after the first got ${JSON.stringify(third)}`);
	return violations;
}

async function goneAskerAbortsTurn(target: Peer, leave: (asker: AbortController) => void, expected: Reply): Promise<string[]> {
	const violations: string[] = [];
	const held = heldTurn();
	target.turns.script(held.turn);
	const asker = new AbortController();
	const asked = target.ask("long?", asker.signal);
	const turn = await held.started;
	leave(asker);
	const reply = await asked;
	if (!Bun.deepEquals(reply, expected)) violations.push(`the asker got ${JSON.stringify(reply)}`);
	const aborted = await within(held.aborted, 1_000);
	if (!aborted.settled || turn.signal?.aborted !== true)
		violations.push("the side turn's signal was not aborted after the asker went away");
	target.turns.script(async () => "after");
	const next = await target.ask("next?");
	if (!Bun.deepEquals(next, answered("after"))) violations.push(`the next question got ${JSON.stringify(next)}`);
	return violations;
}

async function refusesOpenParent(serve: Serve): Promise<string[]> {
	const parent = mkdtempSync(join(tmpdir(), "omp-peers-open-"));
	chmodSync(parent, 0o755);
	const dir = join(parent, "peers");
	const warnings: string[] = [];
	const target = await peer({ dir, serve, warn: (message, error) => warnings.push(`${message}: ${errorText(error)}`) });
	const uid = userInfo().uid;
	const violations: string[] = [];
	const refusal = `omp-peers endpoint change failed: ${parent} must be a directory owned by uid ${uid} with mode 0700; found uid ${uid}, mode 755`;
	if (!Bun.deepEquals(warnings, [refusal])) violations.push(`the node warned ${JSON.stringify(warnings)}`);
	const reply = await target.ask("q");
	if (!reply.isError || !reply.text.startsWith(`Side questions unavailable at agent://${TARGET}: no reachable omp-peers endpoint (`)) {
		violations.push(`a question under the 0755 parent got ${JSON.stringify(reply)}`);
	}
	if (existsSync(endpointFor(dir, TARGET))) violations.push("an endpoint exists under the 0755 parent");
	if (target.turns.calls.length > 0) violations.push("a side turn ran for a question under the 0755 parent");
	return violations;
}

async function closesOversizedFrames(target: Peer): Promise<string[]> {
	const violations: string[] = [];
	const received = await exchange(
		target.dir,
		TARGET,
		{
			v: PROTOCOL_VERSION,
			kind: "ask",
			to: SESSION,
			from: { pid: 7, agentId: "Scout", cwd: "/work" },
			question: "x".repeat(MAX_FRAME_BYTES + 1),
		},
		5_000,
	);
	if (received.kind !== "closed") {
		const seen = received.kind !== "response" ? received.kind : received.response.kind === "error" ? received.response.code : "answer";
		violations.push(`an oversized frame was not closed by the frame layer: ${seen}`);
	}
	if (target.turns.calls.length > 0) violations.push("an oversized frame started a side turn");
	target.turns.script(async () => "still here");
	const next = await target.ask("next?");
	if (!Bun.deepEquals(next, answered("still here"))) violations.push(`the next question got ${JSON.stringify(next)}`);
	return violations;
}

async function cutsOnCharacters(target: Peer, reply: string): Promise<string[]> {
	target.turns.script(async () => reply);
	const got = await target.ask("long?");
	const head = `Answer from agent://${TARGET}:\n\n`;
	const tail = `\n\n[answer cut at ${MAX_ANSWER_BYTES / 1024} KiB]`;
	if (got.isError || !got.text.startsWith(head) || !got.text.endsWith(tail)) {
		return [`the reply is not a cut answer: ${JSON.stringify(got.text.slice(0, 40))}…${JSON.stringify(got.text.slice(-40))}`];
	}
	const answer = got.text.slice(head.length, -tail.length);
	const bytes = Buffer.byteLength(answer);
	const violations: string[] = [];
	if (bytes > MAX_ANSWER_BYTES) violations.push(`the answer kept ${bytes} bytes, over ${MAX_ANSWER_BYTES}`);
	if (!reply.startsWith(answer)) violations.push("the answer is not a prefix of the reply: a character was split");
	if (MAX_ANSWER_BYTES - bytes > 3)
		violations.push(`the cut stopped ${MAX_ANSWER_BYTES - bytes} bytes short of the cap, more than one character`);
	return violations;
}

describe("one side question per target session at a time", () => {
	test("a concurrent question is refused with ask_busy over IPC; the first still answers and the next is served", async () => {
		expect(await singleFlight(await peer())).toEqual([]);
	});

	test("tamper: a target that answers each question in its own session state lets the second question wait", async () => {
		const perQuestion: Tamper = (main, fresh) => ({ ...main, ask: (question, from, signal) => fresh().ask(question, from, signal) });
		expect(await singleFlight(await peer({ tamper: perQuestion }))).toEqual([
			"a second question waited behind the first instead of being refused",
		]);
	});
});

describe("an asker that goes away aborts the side turn and frees the session", () => {
	test("cancelling the write aborts the side turn through the closed connection", async () => {
		expect(await goneAskerAbortsTurn(await peer(), (asker) => asker.abort(), { text: "Side question cancelled.", isError: true })).toEqual(
			[],
		);
	});

	test("the asker's timeout aborts the side turn the same way", async () => {
		expect(
			await goneAskerAbortsTurn(await peer({ timeoutMs: 200 }), () => {}, { text: "Side question timed out after 0.2 s.", isError: true }),
		).toEqual([]);
	});

	test("tamper: a target that ignores the closed connection keeps the turn running and the session busy", async () => {
		const deaf: Tamper = (main) => ({ ...main, ask: (question, from) => main.ask(question, from, new AbortController().signal) });
		expect(
			await goneAskerAbortsTurn(await peer({ tamper: deaf }), (asker) => asker.abort(), {
				text: "Side question cancelled.",
				isError: true,
			}),
		).toEqual([
			"the side turn's signal was not aborted after the asker went away",
			`the next question got ${JSON.stringify({ text: `agent://${TARGET} did not answer: ask_busy: this session is already answering a side question`, isError: true })}`,
		]);
	});
});

describe.skipIf(process.platform === "win32")("an endpoint parent other users can reach is refused", () => {
	test("the node warns, listens nowhere and leaves no socket; the asker finds no endpoint", async () => {
		expect(await refusesOpenParent(nodeServe)).toEqual([]);
	});

	test("tamper: a node without the parent check serves under the 0755 parent", async () => {
		expect(await refusesOpenParent(unguardedServe(MAX_FRAME_BYTES))).toEqual([
			"the node warned []",
			`a question under the 0755 parent got ${JSON.stringify(answered("answer"))}`,
			"an endpoint exists under the 0755 parent",
			"a side turn ran for a question under the 0755 parent",
		]);
	});
});

describe("a request frame over the cap", () => {
	test("is closed by the native frame layer before any side turn, and the next question is served", async () => {
		expect(await closesOversizedFrames(await peer())).toEqual([]);
	});

	test("tamper: a node with a larger frame cap reads the frame and answers it", async () => {
		expect(await closesOversizedFrames(await peer({ serve: unguardedServe(4 * MAX_FRAME_BYTES) }))).toEqual([
			"an oversized frame was not closed by the frame layer: bad_request",
		]);
	});
});

describe("an answer over 32 KiB", () => {
	test("reaches the asker cut on a UTF-8 character boundary with the cut notice", async () => {
		expect(await cutsOnCharacters(await peer(), LONG_REPLY)).toEqual([]);
	});

	test("tamper: a target that cuts bytes splits a character and overruns the cap", async () => {
		const byteCut: Tamper = (main) => ({
			...main,
			ask: async (question, from, signal): Promise<Response> => {
				const response = await main.ask(question, from, signal);
				if (response.kind !== "answer") return response;
				return { kind: "answer", text: Buffer.from(LONG_REPLY).subarray(0, MAX_ANSWER_BYTES).toString(), truncated: true };
			},
		});
		expect(await cutsOnCharacters(await peer({ tamper: byteCut }), LONG_REPLY)).toEqual([
			"the answer kept 32770 bytes, over 32768",
			"the answer is not a prefix of the reply: a character was split",
		]);
	});
});
