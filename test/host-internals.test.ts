import { describe, expect, test } from "bun:test";
import * as omptypeZod from "@oh-my-pi/omptype/zod";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as settingsModule from "@oh-my-pi/pi-coding-agent/config/settings";
import * as pluginLoader from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";
import type { ResolveContext } from "@oh-my-pi/pi-coding-agent/internal-urls";
import * as internalUrls from "@oh-my-pi/pi-coding-agent/internal-urls";
import type { EphemeralTurnOptions } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import * as harnessTags from "@oh-my-pi/pi-coding-agent/session/harness-tags";
import * as taskSettings from "@oh-my-pi/pi-coding-agent/task/settings";
import * as natives from "@oh-my-pi/pi-natives";
import { describeProbeGaps, type MemberKind, probeMembers } from "../omomp-shared/host-probe.ts";
import type { MainContext } from "../src/local-main.ts";
import type { PeerSession } from "../src/scheme.ts";

type Probe = { readonly owner: string; readonly target: object; readonly expected: Readonly<Record<string, MemberKind>> };

const surface = (): Probe[] => [
	{ owner: "pi-coding-agent/internal-urls", target: internalUrls, expected: { InternalUrlRouter: "function" } },
	{ owner: "InternalUrlRouter", target: internalUrls.InternalUrlRouter, expected: { instance: "function" } },
	{
		owner: "InternalUrlRouter.instance()",
		target: internalUrls.InternalUrlRouter.instance(),
		expected: { register: "function", resolve: "function" },
	},
	{ owner: "pi-natives", target: natives, expected: { IpcServer: "function", IpcConnection: "function", ipcEndpoint: "function" } },
	{ owner: "IpcServer", target: natives.IpcServer, expected: { listen: "function" } },
	{ owner: "IpcServer.prototype", target: natives.IpcServer.prototype, expected: { close: "function", unref: "function" } },
	{ owner: "IpcConnection", target: natives.IpcConnection, expected: { connect: "function" } },
	{
		owner: "IpcConnection.prototype",
		target: natives.IpcConnection.prototype,
		expected: { start: "function", send: "function", end: "function", destroy: "function", unref: "function" },
	},
	{ owner: "pi-coding-agent/extensibility/plugins/loader", target: pluginLoader, expected: { getPluginSettings: "function" } },
	{ owner: "pi-coding-agent/config/settings", target: settingsModule, expected: { findScopedSettings: "function" } },
	{ owner: "pi-coding-agent/session/harness-tags", target: harnessTags, expected: { escapeHarnessTags: "function" } },
	{
		owner: "pi-coding-agent/task/settings",
		target: taskSettings,
		expected: { cfgTaskCrossInstance: "object", cfgTaskPeerMessaging: "object" },
	},
	{ owner: "cfgTaskCrossInstance", target: taskSettings.cfgTaskCrossInstance, expected: { get: "function" } },
	{ owner: "cfgTaskPeerMessaging", target: taskSettings.cfgTaskPeerMessaging, expected: { get: "function" } },
	{ owner: "omptype/zod", target: omptypeZod, expected: { z: "object" } },
	{
		owner: "z",
		target: omptypeZod.z,
		expected: {
			array: "function",
			object: "function",
			string: "function",
			number: "function",
			literal: "function",
			union: "function",
			enum: "function",
		},
	},
];

function report(probes: readonly Probe[]): string[] {
	return probes.flatMap(({ owner, target, expected }) => {
		const found = describeProbeGaps(owner, probeMembers(target, expected));
		return found === "" ? [] : [found];
	});
}

function without(probe: Probe, member: string): Probe {
	const kept = Object.keys(probe.expected).filter((name) => name !== member);
	return { ...probe, target: Object.fromEntries(kept.map((name) => [name, Reflect.get(probe.target, name)])) };
}

type Extends<A, B> = [A] extends [B] ? true : false;

type SentTurn = { promptText: string; signal: AbortSignal; tools: false; replyMaxBytes: number; purpose: string };

type ReadSession = {
	cwd: string;
	enableIrc?: boolean;
	taskDepth?: number;
	tanFork?: boolean;
	advisor?: boolean;
	getAgentId?: () => string | null | undefined;
	settings: Settings;
};

describe("host modules, singletons and members the plugin calls", () => {
	test("all exist in the installed omp with the kind the plugin calls them as", () => {
		expect(report(surface())).toEqual([]);
	});

	test("dropping any one probed member from its owner is reported by name", () => {
		const drifted = surface().flatMap((probe) =>
			Object.entries(probe.expected).map(([member, kind]) => ({
				got: report([without(probe, member)]),
				want: [`${probe.owner}.${member}: expected ${kind}, found undefined`],
			})),
		);
		expect(drifted.filter(({ got, want }) => got.join() !== want.join())).toEqual([]);
	});

	test("a member that changed kind is reported with the kind found", () => {
		expect(
			report([
				{ owner: "IpcConnection", target: { connect: "renamed" }, expected: { connect: "function" } },
				{
					owner: "pi-coding-agent/task/settings",
					target: { cfgTaskCrossInstance: () => true },
					expected: { cfgTaskCrossInstance: "object" },
				},
			]),
		).toEqual([
			"IpcConnection.connect: expected function, found string",
			"pi-coding-agent/task/settings.cfgTaskCrossInstance: expected object, found function",
		]);
	});
});

describe("host types the plugin reads, checked by tsc", () => {
	test("the extension context, side turn, session and resolve context still carry what the plugin reads", () => {
		expect([
			true satisfies Extends<ExtensionContext, MainContext>,
			true satisfies Extends<NonNullable<ExtensionContext["runEphemeralTurn"]>, (options: SentTurn) => Promise<{ replyText: string }>>,
			true satisfies Extends<ExtensionContext["agent"], { kind: "main" | "sub"; id: string }>,
			true satisfies Extends<"tui" | "rpc", ExtensionContext["mode"]>,
			true satisfies Extends<ExtensionContext["sessionManager"], { getSessionId(): string }>,
			true satisfies Extends<PeerSession, ReadSession>,
			true satisfies Extends<PeerSession, NonNullable<ResolveContext["session"]>>,
		]).not.toContain(false);
	});

	test("a drifted host type fails the same checks", () => {
		type ReplyRenamed = Omit<ExtensionContext, "runEphemeralTurn"> & {
			runEphemeralTurn?(options: EphemeralTurnOptions): Promise<{ text: string }>;
		};
		type SessionIdDropped = Omit<ExtensionContext, "sessionManager"> & {
			sessionManager: Omit<ExtensionContext["sessionManager"], "getSessionId">;
		};
		type ToolsWidened = (options: Omit<EphemeralTurnOptions, "tools"> & { tools?: "none" }) => Promise<{ replyText: string }>;
		type RpcModeRemoved = Exclude<ExtensionContext["mode"], "rpc">;
		type DepthRenamed = Omit<PeerSession, "taskDepth"> & { taskDepth?: string };
		expect([
			// @ts-expect-error
			true satisfies Extends<ReplyRenamed, MainContext>,
			// @ts-expect-error
			true satisfies Extends<SessionIdDropped, MainContext>,
			// @ts-expect-error
			true satisfies Extends<ToolsWidened, (options: SentTurn) => Promise<{ replyText: string }>>,
			// @ts-expect-error
			true satisfies Extends<"tui" | "rpc", RpcModeRemoved>,
			// @ts-expect-error
			true satisfies Extends<DepthRenamed, ReadSession>,
		]).toHaveLength(5);
	});
});
