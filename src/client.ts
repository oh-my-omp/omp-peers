import { IpcConnection } from "@oh-my-pi/pi-natives";
import { errorText } from "./errors.ts";
import { endpointFor } from "./node.ts";
import { MAX_FRAME_BYTES, parseResponse, type Request, type Response } from "./protocol.ts";

const CONNECT_TIMEOUT_MS = 1_000;
export const ASK_TIMEOUT_MS = 300_000;

export type Exchange =
	| { kind: "response"; response: Response }
	| { kind: "unreachable"; reason: string }
	| { kind: "timeout"; ms: number }
	| { kind: "cancelled" }
	| { kind: "closed"; reason: string }
	| { kind: "malformed"; message: string };

export async function exchange(dir: string, pid: number, request: Request, timeoutMs: number, signal?: AbortSignal): Promise<Exchange> {
	if (signal?.aborted) return { kind: "cancelled" };
	let connection: IpcConnection;
	try {
		connection = await IpcConnection.connect(endpointFor(dir, pid), {
			framing: "lines",
			timeoutMs: CONNECT_TIMEOUT_MS,
			maxFrameBytes: MAX_FRAME_BYTES,
		});
	} catch (error) {
		return { kind: "unreachable", reason: errorText(error) };
	}
	if (signal?.aborted) {
		connection.destroy();
		return { kind: "cancelled" };
	}
	const { promise, resolve } = Promise.withResolvers<Exchange>();
	let settled = false;
	const finish = (result: Exchange): void => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
		connection.destroy();
		resolve(result);
	};
	const timer = setTimeout(() => finish({ kind: "timeout", ms: timeoutMs }), timeoutMs);
	const onAbort = (): void => finish({ kind: "cancelled" });
	signal?.addEventListener("abort", onAbort, { once: true });
	connection.start(
		(line) => {
			const parsed = parseResponse(line);
			finish(parsed.kind === "ok" ? { kind: "response", response: parsed.value } : { kind: "malformed", message: parsed.message });
		},
		(reason) => finish({ kind: "closed", reason: reason ?? "closed without a response" }),
	);
	connection.send(JSON.stringify(request));
	return await promise;
}
