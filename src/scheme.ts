import { z } from "@oh-my-pi/omptype/zod";
import {
	InternalUrlRouter,
	type InternalWriteResult,
	type ProtocolHandler,
	type WriteContext,
} from "@oh-my-pi/pi-coding-agent/internal-urls";
import { cfgTaskCrossInstance, cfgTaskPeerMessaging } from "@oh-my-pi/pi-coding-agent/task/settings";
import { ASK_TIMEOUT_MS, exchange } from "./client.ts";
import { peersDir } from "./node.ts";
import { MAX_ANSWER_BYTES, MAX_TEXT_BYTES, PROTOCOL_VERSION } from "./protocol.ts";

const roster = z.array(z.object({ pid: z.number().int().positive(), sessionId: z.string().nullable() }));
const usage = "Use write peer://<pid>?ask for side questions, read agent://peers?all for discovery, and write agent://<pid> for messages.";

const result = (text: string, isError = false): InternalWriteResult => ({
	content: [{ type: "text", text }],
	...(isError ? { isError } : {}),
});

export type PeerSession = NonNullable<WriteContext["session"]>;

export type PeerSchemeOptions = {
	readonly dir: string;
	readonly timeoutMs: number;
	readonly roster: (session: PeerSession) => Promise<string>;
};

export type PeerScheme = ProtocolHandler & Required<Pick<ProtocolHandler, "write" | "promptDoc" | "promptReference">>;

async function nativeRoster(session: PeerSession): Promise<string> {
	const resource = await InternalUrlRouter.instance().resolve("agent://peers?all&json", { session });
	return resource.content.toString();
}

export const createPeerScheme = ({ dir, timeoutMs, roster: readRoster }: PeerSchemeOptions): PeerScheme => ({
	scheme: "peer",
	spec: {
		backing: "virtual",
		selectors: "none",
		immutable: true,
		write: { via: "handler", payload: "verbatim", scope: "coordination", tier: () => "read", maxBytes: MAX_TEXT_BYTES },
	},
	promptDoc(host) {
		if (host.crossInstanceAgents && host.agentMessaging !== false) {
			return "write peer://<pid>?ask — ask a main session from agent://peers?all a side question; its answer is the write result, not a message in its conversation.";
		}
	},
	promptReference() {
		return `peer://<pid>?ask is write-only. Both peers need omp-peers enabled. One question per target at a time; cancellation or the ${timeoutMs / 60_000}-minute timeout aborts the side turn. Questions: ${MAX_TEXT_BYTES / 1024} KiB; answers are cut at ${MAX_ANSWER_BYTES / 1024} KiB.`;
	},
	async resolve() {
		throw new Error(usage);
	},
	async write(url, question, context) {
		const match = /^peer:\/\/([1-9]\d*)\?ask$/.exec(url.rawHref ?? url.href);
		const pid = Number(match?.[1]);
		if (!Number.isSafeInteger(pid)) return result(usage, true);
		if (pid === process.pid) return result("Choose another omp process from agent://peers?all.", true);
		if (!question.trim() || Buffer.byteLength(question) > MAX_TEXT_BYTES)
			return result("A question must be non-empty and at most 64 KiB.", true);
		const session = context?.session;
		if (!session || session.enableIrc === false || !cfgTaskCrossInstance.get(session.settings))
			return result("Native peer access is unavailable in this session.", true);
		const subagent = (session.taskDepth ?? 0) > 0 || session.tanFork || session.advisor;
		if (subagent && !cfgTaskPeerMessaging.get(session.settings)) {
			return result("Native peer access is unavailable in this session.", true);
		}
		const to = roster.parse(JSON.parse(await readRoster(session))).find((peer) => peer.pid === pid)?.sessionId;
		if (!to) return result(`No addressable native main session at agent://${pid}. Read agent://peers?all.`, true);
		const from = { pid: process.pid, agentId: session.getAgentId?.() ?? "Main", cwd: session.cwd };
		const received = await exchange(dir, pid, { v: PROTOCOL_VERSION, kind: "ask", to, from, question }, timeoutMs, context?.signal);
		switch (received.kind) {
			case "response": {
				const reply = received.response;
				if (reply.kind === "error") return result(`agent://${pid} did not answer: ${reply.code}: ${reply.message}`, true);
				const cut = reply.truncated ? `\n\n[answer cut at ${MAX_ANSWER_BYTES / 1024} KiB]` : "";
				return result(`Answer from agent://${pid}:\n\n${reply.text}${cut}`);
			}
			case "unreachable":
				return result(`Side questions unavailable at agent://${pid}: no reachable omp-peers endpoint (${received.reason}).`, true);
			case "timeout":
				return result(`Side question timed out after ${received.ms / 1000} s.`, true);
			case "cancelled":
				return result("Side question cancelled.", true);
			case "closed":
				return result(`Side question connection closed: ${received.reason}.`, true);
			case "malformed":
				return result(`Invalid side question response: ${received.message}`, true);
		}
	},
});

export const peerScheme = createPeerScheme({ dir: peersDir(), timeoutMs: ASK_TIMEOUT_MS, roster: nativeRoster });
