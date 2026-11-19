import { CallOutgoingProxy } from "@/modules/call/CallOutgoing";
import { Call } from "@/modules/device/Call";
import type { DeviceSocket } from "@/modules/device/WebSocket";
import type { WebRTCTransport } from "@/modules/media/WebRTC";
import { EventEmitter } from "@/modules/shared/EventEmitter";
import { describe, expect, it, vi } from "vitest";

const relayTransports = vi.hoisted(() => [] as { plan: unknown; started: boolean; stops: number }[]);
const relayStartGate = vi.hoisted(() => ({ pending: null as Promise<void> | null }));

vi.mock("@/modules/media/WebSocket", async () => {
    const { FakeTransport } = await import("@/test/fakes/FakeTransport");
    return {
        WebsocketTransport: class extends FakeTransport {
            readonly record: { plan: unknown; started: boolean; stops: number };
            constructor(_mediaManager: unknown, plan: unknown) {
                super();
                this.record = { plan, started: false, stops: 0 };
                relayTransports.push(this.record);
            }
            override async start(): Promise<void> {
                if (relayStartGate.pending) await relayStartGate.pending;
                this.record.started = true;
            }
            override async stop(): Promise<void> {
                this.record.stops += 1;
            }
        },
    };
});

const peer = { phone: "5511999999999", displayName: "Test", profilePicture: null };

function makeCall(type: "OFFICIAL" | "UNOFFICIAL" = "OFFICIAL") {
    return new Call("call-1", type, "OUTGOING", peer, "device-token", "RINGING");
}

/**
 * `"timeout"` é o ack que nunca chega. `timeout(ms).emit(...)` recebe o callback no
 * formato `(err, res)` do socket.io.
 */
function makeMockSocket(ack: "success" | "error" | "timeout" = "success", errorCode = "IS_NOT_OFFER") {
    const socket = new EventEmitter<Record<string, unknown[]>>() as unknown as DeviceSocket & {
        emit: ReturnType<typeof vi.fn>;
        timeout: ReturnType<typeof vi.fn>;
    };
    const respond = (args: unknown[], withError: boolean) => {
        const cb = args[args.length - 1];
        if (typeof cb !== "function") return;
        if (ack === "timeout") return withError ? (cb as (e: unknown) => void)(new Error("operation has timed out")) : undefined;
        const res = ack === "error" ? { type: "error", result: errorCode } : { type: "success" };
        withError ? (cb as (e: unknown, r: unknown) => void)(null, res) : (cb as (r: unknown) => void)(res);
    };
    socket.emit = vi.fn((_event: string, ...args: unknown[]) => {
        respond(args, false);
        return socket;
    }) as never;
    socket.timeout = vi.fn(() => ({
        emit: vi.fn((_event: string, ...args: unknown[]) => {
            respond(args, true);
            return socket;
        }),
    })) as never;
    return socket;
}

function makeMockMediaManager() {
    return {
        setMuted: vi.fn(),
        startMedia: vi.fn(),
        stopMedia: vi.fn(),
        audioContext: {} as AudioContext,
    };
}

function makeMockPreBuiltTransport() {
    const t = new EventEmitter() as unknown as WebRTCTransport & {
        stop: ReturnType<typeof vi.fn>;
        start: ReturnType<typeof vi.fn>;
        setAnswer: ReturnType<typeof vi.fn>;
    };
    t.stop = vi.fn().mockResolvedValue(undefined);
    t.start = vi.fn().mockResolvedValue(undefined);
    t.setAnswer = vi.fn().mockResolvedValue(undefined);
    (t as unknown as { kind: string }).kind = "webrtc";
    (t as unknown as { lastDiagnostics: null }).lastDiagnostics = null;
    (t as unknown as { emittedConnectivityIssues: Set<string> }).emittedConnectivityIssues = new Set();
    (t as unknown as { status: string }).status = "disconnected";
    (t as unknown as { peerMuted: boolean }).peerMuted = false;
    (t as unknown as { audioAnalyserIn: Promise<AnalyserNode> }).audioAnalyserIn = Promise.resolve(
        {} as AnalyserNode,
    );
    (t as unknown as { audioAnalyserOut: Promise<AnalyserNode> }).audioAnalyserOut = Promise.resolve(
        {} as AnalyserNode,
    );
    (t as unknown as { stats: object }).stats = {
        rtt: { min: 0, max: 0, avg: 0 },
        tx: { total: 0, total_bytes: 0, loss: 0, bitrate_kbps: 0, audio_level: 0 },
        rx: { total: 0, total_bytes: 0, loss: 0, bitrate_kbps: 0, audio_level: 0, jitter_ms: 0 },
        audio_context: { output_latency_ms: 0 },
    };
    return t;
}

describe("CallOutgoing", () => {
    describe("getters", () => {
        it("status reflects later mutations of call.status", () => {
            const call = makeCall();
            const socket = makeMockSocket();
            const mm = makeMockMediaManager();
            const outgoing = CallOutgoingProxy(call, socket, mm as never);

            expect(outgoing.status).toBe("RINGING");
            call.status = "ACTIVE";
            expect(outgoing.status).toBe("ACTIVE");
        });
    });

    describe("terminal cleanup (mic release pre-answer)", () => {
        it("stops preBuiltTransport on bus 'rejected'", () => {
            const call = makeCall();
            
            const socket = makeMockSocket();
            const mm = makeMockMediaManager();
            const preBuilt = makeMockPreBuiltTransport();

            CallOutgoingProxy(call, socket, mm as never, preBuilt);

            call.emit("rejected");

            expect(preBuilt.stop).toHaveBeenCalledOnce();
        });

        it("stops preBuiltTransport on bus 'unanswered'", () => {
            const call = makeCall();
            
            const socket = makeMockSocket();
            const mm = makeMockMediaManager();
            const preBuilt = makeMockPreBuiltTransport();

            CallOutgoingProxy(call, socket, mm as never, preBuilt);

            call.emit("unanswered");

            expect(preBuilt.stop).toHaveBeenCalledOnce();
        });

        it("stops preBuiltTransport on bus 'ended' before answer", () => {
            const call = makeCall();
            
            const socket = makeMockSocket();
            const mm = makeMockMediaManager();
            const preBuilt = makeMockPreBuiltTransport();

            CallOutgoingProxy(call, socket, mm as never, preBuilt);

            call.emit("ended");

            expect(preBuilt.stop).toHaveBeenCalledOnce();
        });

        it("stops preBuiltTransport when consumer calls end()", async () => {
            const call = makeCall();
            
            const socket = makeMockSocket();
            const mm = makeMockMediaManager();
            const preBuilt = makeMockPreBuiltTransport();

            const outgoing = CallOutgoingProxy(call, socket, mm as never, preBuilt);

            await outgoing.end();

            expect(preBuilt.stop).toHaveBeenCalledOnce();
        });

        it("does not stop preBuiltTransport on 'answered' (handoff to CallActive)", async () => {
            const call = makeCall();
            
            const socket = makeMockSocket();
            const mm = makeMockMediaManager();
            const preBuilt = makeMockPreBuiltTransport();

            CallOutgoingProxy(call, socket, mm as never, preBuilt);

            call.emit("answered", { type: "webRTC", sdp: "answer-sdp" });
            await new Promise((r) => setTimeout(r, 0));

            expect(preBuilt.stop).not.toHaveBeenCalled();
        });

        it("after answered handoff, bus 'ended' stops transport at most once (CallActive owns it)", async () => {
            const call = makeCall();
            
            const socket = makeMockSocket();
            const mm = makeMockMediaManager();
            const preBuilt = makeMockPreBuiltTransport();

            CallOutgoingProxy(call, socket, mm as never, preBuilt);

            call.emit("answered", { type: "webRTC", sdp: "answer-sdp" });
            await new Promise((r) => setTimeout(r, 0));

            call.emit("ended");

            expect(preBuilt.stop).toHaveBeenCalledTimes(1);
        });

        it("is idempotent — multiple terminal events stop preBuiltTransport once", () => {
            const call = makeCall();
            
            const socket = makeMockSocket();
            const mm = makeMockMediaManager();
            const preBuilt = makeMockPreBuiltTransport();

            CallOutgoingProxy(call, socket, mm as never, preBuilt);

            call.emit("rejected");
            call.emit("ended");
            call.emit("unanswered");

            expect(preBuilt.stop).toHaveBeenCalledOnce();
        });

        it("no preBuiltTransport — terminal events do not throw", () => {
            const call = makeCall();

            const socket = makeMockSocket();
            const mm = makeMockMediaManager();

            CallOutgoingProxy(call, socket, mm as never);

            expect(() => call.emit("ended")).not.toThrow();
            expect(() => call.emit("rejected")).not.toThrow();
            expect(() => call.emit("unanswered")).not.toThrow();
        });

        it("setAnswer throw during handover stops preBuiltTransport and emits 'ended' (B7)", async () => {
            const call = makeCall();
            const socket = makeMockSocket();
            const mm = makeMockMediaManager();
            const preBuilt = makeMockPreBuiltTransport();
            preBuilt.setAnswer = vi.fn().mockRejectedValue(new Error("boom"));

            const outgoing = CallOutgoingProxy(call, socket, mm as never, preBuilt);
            const endedCb = vi.fn();
            outgoing.on("ended", endedCb);

            call.emit("answered", { type: "webRTC", sdp: "answer-sdp" });
            await new Promise((r) => setTimeout(r, 0));

            expect(preBuilt.stop).toHaveBeenCalledOnce();
            expect(endedCb).toHaveBeenCalledOnce();
            expect(socket.emit).toHaveBeenCalledWith("call.end", "call-1", expect.any(Function));

            call.emit("ended");
            expect(endedCb).toHaveBeenCalledOnce();
        });

        it("start() throw during handover stops preBuiltTransport and emits 'ended' (B7)", async () => {
            const call = makeCall();
            const socket = makeMockSocket();
            const mm = makeMockMediaManager();
            const preBuilt = makeMockPreBuiltTransport();
            preBuilt.start = vi.fn().mockRejectedValue(new Error("boom"));

            const outgoing = CallOutgoingProxy(call, socket, mm as never, preBuilt);
            const endedCb = vi.fn();
            outgoing.on("ended", endedCb);

            call.emit("answered", { type: "webRTC", sdp: "answer-sdp" });
            await new Promise((r) => setTimeout(r, 0));

            expect(preBuilt.stop).toHaveBeenCalledOnce();
            expect(endedCb).toHaveBeenCalledOnce();
        });
    });

    describe("answer from the server", () => {
        function sentEvents(socket: ReturnType<typeof makeMockSocket>): string[] {
            return socket.emit.mock.calls.map((c: unknown[]) => c[0] as string);
        }

        it("UNOFFICIAL webRTC answer completes the pre-built transport and goes active on it", async () => {
            const call = makeCall("UNOFFICIAL");
            const socket = makeMockSocket();
            const preBuilt = makeMockPreBuiltTransport();
            const outgoing = CallOutgoingProxy(call, socket, makeMockMediaManager() as never, preBuilt);
            const accepted = vi.fn();
            outgoing.on("peerAccept", accepted);

            call.emit("answered", { type: "webRTC", sdp: "answer-sdp" });
            await new Promise((r) => setTimeout(r, 0));

            expect(preBuilt.setAnswer).toHaveBeenCalledWith("answer-sdp");
            expect(preBuilt.stop).not.toHaveBeenCalled();
            expect(accepted.mock.calls[0][0].transportKind).toBe("webrtc");
            expect(sentEvents(socket)).not.toContain("call.accept");
        });

        it("relay answer with a pre-built WebRTC transport drops it and continues over WSS", async () => {
            relayTransports.length = 0;
            const call = makeCall("UNOFFICIAL");
            const socket = makeMockSocket();
            const preBuilt = makeMockPreBuiltTransport();
            const outgoing = CallOutgoingProxy(call, socket, makeMockMediaManager() as never, preBuilt);
            const accepted = vi.fn();
            outgoing.on("peerAccept", accepted);

            const relay = { type: "relay", host: "relay.example", port: "443" };
            call.emit("answered", relay as never);
            await new Promise((r) => setTimeout(r, 0));

            expect(preBuilt.stop).toHaveBeenCalledOnce();
            expect(preBuilt.setAnswer).not.toHaveBeenCalled();
            expect(relayTransports).toEqual([{ plan: relay, started: true, stops: 0 }]);
            expect(accepted.mock.calls[0][0].transportKind).toBe("ws");
            expect(sentEvents(socket)).not.toContain("call.accept");
        });

        it("call:ended while the pre-built transport is being set up stops it and skips peerAccept", async () => {
            const call = makeCall("UNOFFICIAL");
            const socket = makeMockSocket();
            const preBuilt = makeMockPreBuiltTransport();
            const { promise: answerApplied, resolve: applyAnswer } = Promise.withResolvers<void>();
            preBuilt.setAnswer = vi.fn(() => answerApplied);
            const outgoing = CallOutgoingProxy(call, socket, makeMockMediaManager() as never, preBuilt);
            const accepted = vi.fn();
            const ended = vi.fn();
            outgoing.on("peerAccept", accepted);
            outgoing.on("ended", ended);

            call.emit("answered", { type: "webRTC", sdp: "answer-sdp" });
            call.emit("ended");
            applyAnswer();
            await new Promise((r) => setTimeout(r, 0));

            expect(accepted).not.toHaveBeenCalled();
            expect(ended).toHaveBeenCalledOnce();
            expect(preBuilt.stop).toHaveBeenCalled();
            expect(sentEvents(socket)).not.toContain("call.end");
        });

        it("call:ended while the relay is starting stops it and skips peerAccept", async () => {
            relayTransports.length = 0;
            const { promise, resolve } = Promise.withResolvers<void>();
            relayStartGate.pending = promise;
            try {
                const call = makeCall("UNOFFICIAL");
                const outgoing = CallOutgoingProxy(call, makeMockSocket(), makeMockMediaManager() as never);
                const accepted = vi.fn();
                outgoing.on("peerAccept", accepted);

                call.emit("answered", { type: "relay", host: "relay.example", port: "443" } as never);
                await new Promise((r) => setTimeout(r, 0));
                call.emit("ended");
                resolve();
                await new Promise((r) => setTimeout(r, 0));

                expect(accepted).not.toHaveBeenCalled();
                expect(relayTransports[0].stops).toBe(1);
            } finally {
                relayStartGate.pending = null;
            }
        });

        it("a webRTC answer without a pre-built transport ends the call instead of answering late", async () => {
            const call = makeCall("UNOFFICIAL");
            const socket = makeMockSocket();
            const outgoing = CallOutgoingProxy(call, socket, makeMockMediaManager() as never);
            const ended = vi.fn();
            const accepted = vi.fn();
            outgoing.on("ended", ended);
            outgoing.on("peerAccept", accepted);

            call.emit("answered", { type: "webRTC", sdp: "late-offer-sdp" });
            await new Promise((r) => setTimeout(r, 0));

            expect(ended).toHaveBeenCalledOnce();
            expect(accepted).not.toHaveBeenCalled();
            expect(sentEvents(socket)).toEqual(["call.end"]);
        });
    });

    describe("event forwarding", () => {
        it("forwards 'ended' to consumer", () => {
            const call = makeCall();
            
            const socket = makeMockSocket();
            const mm = makeMockMediaManager();

            const outgoing = CallOutgoingProxy(call, socket, mm as never);
            const cb = vi.fn();
            outgoing.on("ended", cb);

            call.emit("ended");

            expect(cb).toHaveBeenCalledOnce();
        });

        it("forwards 'rejected' to peerReject consumer event", () => {
            const call = makeCall();
            
            const socket = makeMockSocket();
            const mm = makeMockMediaManager();

            const outgoing = CallOutgoingProxy(call, socket, mm as never);
            const cb = vi.fn();
            outgoing.on("peerReject", cb);

            call.emit("rejected");

            expect(cb).toHaveBeenCalledOnce();
        });
    });

    describe("cancel()", () => {
        it("does not tear down the media when the server refuses the cancellation", async () => {
            const call = makeCall();
            const socket = makeMockSocket("error");
            const mm = makeMockMediaManager();
            const preBuilt = makeMockPreBuiltTransport();

            const outgoing = CallOutgoingProxy(call, socket, mm as never, preBuilt);
            const result = await outgoing.cancel();

            expect(result.err).toBe("IS_NOT_OFFER");
            expect(preBuilt.stop).not.toHaveBeenCalled();
            expect(call.status).toBe("RINGING");
        });

        it("cancels and releases the media when the server accepts", async () => {
            const call = makeCall();
            const socket = makeMockSocket();
            const mm = makeMockMediaManager();
            const preBuilt = makeMockPreBuiltTransport();

            const outgoing = CallOutgoingProxy(call, socket, mm as never, preBuilt);
            const result = await outgoing.cancel();

            expect(result.err).toBeNull();
            expect(preBuilt.stop).toHaveBeenCalledOnce();
            expect(call.status).toBe("CANCELLED");
        });

        it("releases the media when the refusal means the call is already dead", async () => {
            const call = makeCall();
            const socket = makeMockSocket("error", "CALL_NOT_FOUND");
            const mm = makeMockMediaManager();
            const preBuilt = makeMockPreBuiltTransport();

            const outgoing = CallOutgoingProxy(call, socket, mm as never, preBuilt);
            const result = await outgoing.cancel();

            expect(result.err).toBe("CALL_NOT_FOUND");
            expect(preBuilt.stop).toHaveBeenCalledOnce();
        });

        it("bounds the ack with the timeout ceiling", async () => {
            const call = makeCall();
            const socket = makeMockSocket();

            await CallOutgoingProxy(call, socket, makeMockMediaManager() as never).cancel();

            expect(socket.timeout).toHaveBeenCalledWith(10_000);
        });

        it("resolves with an error instead of hanging when the ack never arrives", async () => {
            const call = makeCall();
            const socket = makeMockSocket("timeout");
            const mm = makeMockMediaManager();
            const preBuilt = makeMockPreBuiltTransport();

            const outgoing = CallOutgoingProxy(call, socket, mm as never, preBuilt);
            const result = await outgoing.cancel();

            expect(result.err).toBe("ACK_TIMEOUT");
            expect(preBuilt.stop).not.toHaveBeenCalled();
        });
    });
});