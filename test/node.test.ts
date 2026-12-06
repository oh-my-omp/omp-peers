import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exchange } from "../src/client.ts";
import { endpointFor, type LocalMain, PeerNode } from "../src/node.ts";
import { MAX_FRAME_BYTES, MAX_TEXT_BYTES, PROTOCOL_VERSION, parseRequest, type Request, truncateUtf8 } from "../src/protocol.ts";

const dir = join(mkdtempSync(join(tmpdir(), "omp-peers-node-")), "peers");
const peers = new PeerNode(dir);
const request: Request = {
	v: PROTOCOL_VERSION,
	kind: "ask",
	to: "current",
	from: { pid: 1, agentId: "Scout", cwd: "/work" },
	question: "context?",
};
const main: LocalMain = {
	agentId: "Main",
	sessionId: () => "current",
	ask: async (question, from) => ({ kind: "answer", text: `${from.agentId}: ${question}`, truncated: false }),
	stop() {},
};
const warn = (message: string, error: unknown): never => {
	throw new Error(message, { cause: error });
};

afterEach(() => peers.remove(main.agentId));

test("only the main session advertised by the native roster can answer", async () => {
	let id = "current";
	await peers.add({ ...main, sessionId: () => id }, warn);
	expect(await exchange(dir, process.pid, request, 1000)).toEqual({
		kind: "response",
		response: { kind: "answer", text: "Scout: context?", truncated: false },
	});
	id = "switched";
	expect(await exchange(dir, process.pid, request, 1000)).toMatchObject({ kind: "response", response: { code: "target_not_found" } });
	expect(await exchange(dir, process.pid, { ...request, to: id }, 1000)).toMatchObject({ kind: "response", response: { kind: "answer" } });
	await peers.remove(main.agentId);
	expect((await exchange(dir, process.pid, request, 1000)).kind).toBe("unreachable");
});

test("timing out a question aborts the receiving side turn", async () => {
	const aborted = Promise.withResolvers<void>();
	await peers.add(
		{
			...main,
			ask: async (_question, _from, signal) => {
				signal.addEventListener("abort", () => aborted.resolve(), { once: true });
				await aborted.promise;
				return { kind: "error", code: "ask_failed", message: "aborted" };
			},
		},
		warn,
	);
	expect(await exchange(dir, process.pid, request, 150)).toEqual({ kind: "timeout", ms: 150 });
	await aborted.promise;
});

test("a request over the frame cap closes before it reaches the session", async () => {
	let asked = false;
	await peers.add(
		{
			...main,
			ask: async (...args) => {
				asked = true;
				return main.ask(...args);
			},
		},
		warn,
	);
	expect((await exchange(dir, process.pid, { ...request, question: "x".repeat(MAX_FRAME_BYTES + 1) }, 5000)).kind).toBe("closed");
	expect(asked).toBe(false);
});

test.skipIf(process.platform === "win32")("a publicly accessible IPC parent is refused", async () => {
	const parent = mkdtempSync(join(tmpdir(), "omp-peers-open-"));
	chmodSync(parent, 0o755);
	const unsafeDir = join(parent, "peers");
	const unsafe = new PeerNode(unsafeDir);
	const errors: unknown[] = [];
	await unsafe.add(main, (_message, error) => errors.push(error));
	expect(String(errors[0])).toContain("must be a directory owned by uid");
	expect(existsSync(endpointFor(unsafeDir, process.pid))).toBe(false);
	await unsafe.remove(main.agentId);
});

test("the wire rejects discovery, messages, old versions and invalid questions", () => {
	for (const kind of ["list", "irc"])
		expect(parseRequest(JSON.stringify({ ...request, kind }))).toMatchObject({ kind: "invalid", code: "bad_request" });
	expect(parseRequest(JSON.stringify({ ...request, v: 1 }))).toMatchObject({ kind: "invalid", code: "unsupported_version" });
	for (const question of [" \n", "é".repeat(MAX_TEXT_BYTES / 2 + 1)])
		expect(parseRequest(JSON.stringify({ ...request, question }))).toMatchObject({ kind: "invalid", code: "bad_request" });
});

describe("truncateUtf8", () => {
	test("cuts on a character boundary and reports the cut", () => {
		expect(truncateUtf8("éé", 3)).toEqual({ text: "é", truncated: true });
		expect(truncateUtf8("éé", 4)).toEqual({ text: "éé", truncated: false });
	});

	test("a cut landing inside a character decodes to the replacement char, like the whole-string cut did", () => {
		expect(truncateUtf8("é", 1)).toEqual({ text: "", truncated: true });
		expect(truncateUtf8("é中", 2)).toEqual({ text: "é", truncated: true });
	});

	test("a four-byte character too wide for the cap truncates to the prefix before it", () => {
		expect(truncateUtf8("a🜛", 4)).toEqual({ text: "a", truncated: true });
		expect(truncateUtf8("🜛", 3)).toEqual({ text: "", truncated: true });
	});

	test("a character starting exactly at the cut is left to the tail, structurally", () => {
		expect(truncateUtf8("a中", 4)).toEqual({ text: "a中", truncated: false });
		expect(truncateUtf8("中a中", 6)).toEqual({ text: "中a", truncated: true });
	});

	test("a lone surrogate and a leading BOM behave like an encode round trip", () => {
		expect(truncateUtf8("\uD800", 4)).toEqual({ text: "\uD800", truncated: false });
		expect(truncateUtf8("\uD800", 5)).toEqual({ text: "\uD800", truncated: false });
		expect(truncateUtf8("\uFEFFx", 3)).toEqual({ text: "", truncated: true });
		expect(truncateUtf8("\uFEFFx", 2)).toEqual({ text: "", truncated: true });
		expect(truncateUtf8("\uFEFFx", 1)).toEqual({ text: "", truncated: true });
	});
});
