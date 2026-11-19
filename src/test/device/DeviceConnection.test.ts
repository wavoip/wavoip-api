import { describe, expect, it, vi } from "vitest";

const { makeSocket, getSocket } = vi.hoisted(() => {
    type SocketListener = (...args: unknown[]) => void;
    let _last: ReturnType<typeof _make> | null = null;

    function _make() {
        const listeners = new Map<string, SocketListener[]>();
        const s = {
            connected: false,
            disconnected: true,
            active: false,
            connect: vi.fn(),
            disconnect: vi.fn(),
            emit: vi.fn() as ReturnType<typeof vi.fn>,
            timeout(ms: number) {
                return {
                    emit: (event: string, ...args: unknown[]) => {
                        const ack = args[args.length - 1] as (err: unknown, res?: unknown) => void;
                        let settled = false;
                        const timer = setTimeout(() => {
                            if (settled) return;
                            settled = true;
                            ack(new Error("operation has timed out"));
                        }, ms);
                        (s.emit as (...a: unknown[]) => void)(event, ...args.slice(0, -1), (res: unknown) => {
                            if (settled) return;
                            settled = true;
                            clearTimeout(timer);
                            ack(null, res);
                        });
                    },
                };
            },
            on(event: string, cb: SocketListener) {
                if (!listeners.has(event)) listeners.set(event, []);
                listeners.get(event)?.push(cb);
                return this;
            },
            off(event: string, cb: SocketListener) {
                const arr = listeners.get(event);
                if (!arr) return this;
                listeners.set(
                    event,
                    arr.filter((fn) => fn !== cb),
                );
                return this;
            },
            receive(event: string, ...args: unknown[]) {
                for (const cb of listeners.get(event) ?? []) cb(...args);
            },
            listenerCount(event: string): number {
                return listeners.get(event)?.length ?? 0;
            },
        };
        _last = s;
        return s;
    }

    return { makeSocket: _make, getSocket: () => _last ?? _make() };
});

vi.mock("@/modules/device/WebSocket", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@/modules/device/WebSocket")>();
    return { ...actual, DeviceWebSocketFactory: vi.fn(makeSocket) };
});

vi.mock("axios", () => ({
    default: {
        create: vi.fn(() => ({
            get: vi.fn().mockResolvedValue({ data: { result: null } }),
        })),
    },
}));

const rtcBehaviour = vi.hoisted(() => ({ createOfferFails: false, stopped: 0 }));
const wsBehaviour = vi.hoisted(() => ({ startFails: false, started: 0, stopped: 0 }));

vi.mock("@/modules/media/WebSocket", () => ({
    WebsocketTransport: class {
        kind = "ws" as const;
        status = "connected";
        peerMuted = false;
        audioAnalyserIn = Promise.resolve({});
        audioAnalyserOut = Promise.resolve({});
        start = vi.fn(() => {
            wsBehaviour.started += 1;
            return wsBehaviour.startFails ? Promise.reject(new Error("mic denied")) : Promise.resolve();
        });
        stop = vi.fn(() => {
            wsBehaviour.stopped += 1;
            return Promise.resolve();
        });
        on = vi.fn();
        emit = vi.fn();
        off = vi.fn();
    },
}));

vi.mock("@/modules/media/WebRTC", () => ({
    WebRTCTransport: class {
        kind = "webrtc" as const;
        lastDiagnostics = null;
        emittedConnectivityIssues = new Set();
        createOffer = vi.fn(() =>
            rtcBehaviour.createOfferFails
                ? Promise.reject(new Error("createOffer failed"))
                : Promise.resolve("v=0\r\nfake-offer-sdp"),
        );
        answer = Promise.resolve({ type: "answer", sdp: "v=0\r\nfake-answer-sdp" });
        setAnswer = vi.fn().mockResolvedValue(undefined);
        start = vi.fn().mockResolvedValue(undefined);
        stop = vi.fn(() => {
            rtcBehaviour.stopped += 1;
            return Promise.resolve();
        });
        on = vi.fn();
        emit = vi.fn();
        off = vi.fn();
    },
}));

import { DeviceConnection } from "@/modules/device/DeviceConnection";
import type { MediaManager } from "@/modules/media/MediaManager";
import type { CallType } from "@/modules/device/Call";
import type { Offer } from "@/modules/call/Offer";

const peer = { phone: "5511999999999", displayName: "Test", profilePicture: null };

function makeMockMediaManager(): MediaManager {
    return {} as MediaManager;
}

function makeDeviceConnection() {
    const mm = makeMockMediaManager();
    const dc = new DeviceConnection(mm, "test-token");
    const socket = getSocket();
    return { dc, socket };
}

function callsMap(dc: DeviceConnection): Map<string, unknown> {
    return (dc as unknown as { router: { calls: Map<string, unknown> } }).router.calls;
}

const offerProps = (id: string) => ({
    id,
    peer,
    offer: { type: "webRTC" as const, sdp: "v=0\r\n..." },
});

describe("DeviceConnection — manual disconnect", () => {
    it("does not auto-reconnect after manual disconnect()", async () => {
        vi.useFakeTimers();
        const { dc, socket } = makeDeviceConnection();
        socket.disconnected = false;
        socket.connect.mockClear();

        dc.disconnect();
        expect(socket.disconnect).toHaveBeenCalledTimes(1);

        socket.receive("disconnect");
        await vi.advanceTimersByTimeAsync(5000);

        expect(socket.connect).not.toHaveBeenCalled();
        vi.useRealTimers();
    });

    it("closes the socket even while still connecting", () => {
        // O socket.io diz `disconnected: true` até o handshake terminar. O disconnect() tem
        // que fechar mesmo assim, senão a conexão em andamento sobrevive como socket órfão
        // (sair da página do device no meio da conexão).
        const { dc, socket } = makeDeviceConnection();
        socket.connected = false;
        socket.disconnected = true;

        dc.disconnect();

        expect(socket.disconnect).toHaveBeenCalledTimes(1);
    });
});

describe("DeviceConnection — connectionStatusChanged on socket disconnect/reconnect", () => {
    it("emits connectionStatusChanged('disconnected') when the socket fires 'disconnect'", () => {
        const { dc, socket } = makeDeviceConnection();
        socket.receive("device:init", "open", "UNOFFICIAL", { phone: "5511" }, null, false);
        const cb = vi.fn();
        dc.on("connectionStatusChanged", cb);

        socket.receive("disconnect");

        expect(cb.mock.calls[0]?.[0]).toBe("disconnected");
    });

    it("emits connectionStatusChanged('reconnecting') after starting reconnect attempts", async () => {
        vi.useFakeTimers();
        const { dc, socket } = makeDeviceConnection();
        socket.receive("device:init", "open", "UNOFFICIAL", { phone: "5511" }, null, false);
        const cb = vi.fn();
        dc.on("connectionStatusChanged", cb);

        socket.receive("disconnect");
        await vi.advanceTimersByTimeAsync(0);

        const calls = cb.mock.calls.map((c) => c[0]);
        expect(calls).toContain("disconnected");
        expect(calls).toContain("reconnecting");
        vi.useRealTimers();
    });

    it("emits connectionStatusChanged('connected') on device:init", () => {
        const { dc, socket } = makeDeviceConnection();
        const cb = vi.fn();
        dc.on("connectionStatusChanged", cb);

        socket.receive("device:init", "UP", "UNOFFICIAL", null, null, false);

        expect(cb).toHaveBeenCalledWith("connected");
        expect(dc.connectionStatus).toBe("connected");
    });

    it("does not mutate device.status on socket disconnect", () => {
        const { dc, socket } = makeDeviceConnection();
        socket.receive("device:init", "open", "UNOFFICIAL", { phone: "5511" }, null, false);

        socket.receive("disconnect");

        expect(dc.status).toBe("open");
    });
});

describe("DeviceConnection — calls map cleanup", () => {
    describe("official incoming call", () => {
        it("adds call to map when offer arrives", () => {
            const { dc, socket } = makeDeviceConnection();

            socket.receive("call:offer", offerProps("call-1"), vi.fn());

            expect(callsMap(dc).has("call-1")).toBe(true);
        });

        it("removes call from map when remote hangs up (call:ended)", () => {
            const { dc, socket } = makeDeviceConnection();

            socket.receive("call:offer", offerProps("call-1"), vi.fn());
            expect(callsMap(dc).has("call-1")).toBe(true);

            socket.receive("call:ended", "call-1");

            expect(callsMap(dc).has("call-1")).toBe(false);
        });

        it("ignores call:ended for a different call id", () => {
            const { dc, socket } = makeDeviceConnection();

            socket.receive("call:offer", offerProps("call-1"), vi.fn());
            socket.receive("call:ended", "other-call");

            expect(callsMap(dc).has("call-1")).toBe(true);
        });

        it("removes call from map on timeout (call:unanswered)", () => {
            const { dc, socket } = makeDeviceConnection();

            socket.receive("call:offer", offerProps("call-1"), vi.fn());
            expect(callsMap(dc).has("call-1")).toBe(true);

            socket.receive("call:unanswered", "call-1");

            expect(callsMap(dc).has("call-1")).toBe(false);
        });

        it("removes call from map when consumer rejects the offer", async () => {
            const { dc, socket } = makeDeviceConnection();
            const received: Array<{ reject: () => Promise<unknown> }> = [];
            dc.on("offerReceived", (offer) => received.push(offer));

            socket.receive("call:offer", offerProps("call-1"), vi.fn());
            expect(callsMap(dc).has("call-1")).toBe(true);
            expect(received).toHaveLength(1);

            await received[0].reject();

            expect(callsMap(dc).has("call-1")).toBe(false);
        });

        it("handles multiple concurrent official calls independently", () => {
            const { dc, socket } = makeDeviceConnection();

            socket.receive("call:offer", offerProps("call-A"), vi.fn());
            socket.receive("call:offer", offerProps("call-B"), vi.fn());
            expect(callsMap(dc).size).toBe(2);

            socket.receive("call:ended", "call-A");

            expect(callsMap(dc).has("call-A")).toBe(false);
            expect(callsMap(dc).has("call-B")).toBe(true);
        });
    });

    describe("accepting an official offer", () => {
        function ackCallAccept(socket: ReturnType<typeof getSocket>, response: unknown) {
            socket.emit.mockImplementation((event: string, ...args: unknown[]) => {
                if (event !== "call.accept") return;
                (args[args.length - 1] as (r: unknown) => void)(response);
            });
        }

        it("does not go ACTIVE and releases the media when the server refuses call.accept", async () => {
            const { dc, socket } = makeDeviceConnection();
            ackCallAccept(socket, { type: "error", result: "CALL_NOT_FOUND" });
            const received: Offer[] = [];
            dc.on("offerReceived", (offer) => received.push(offer));
            socket.receive("call:offer", offerProps("call-1"), vi.fn());
            const stoppedBefore = rtcBehaviour.stopped;

            const { call, err } = await received[0].accept();

            expect(call).toBeNull();
            expect(err).toContain("CALL_NOT_FOUND");
            expect(received[0].status).toBe("CALLING");
            expect(rtcBehaviour.stopped).toBe(stoppedBefore + 1);
            expect(callsMap(dc).has("call-1")).toBe(false);
        });

        it("fails the accept and releases the media when the call.accept ack never arrives", async () => {
            vi.useFakeTimers();
            try {
                const { dc, socket } = makeDeviceConnection();
                const received: Offer[] = [];
                dc.on("offerReceived", (offer) => received.push(offer));
                socket.receive("call:offer", offerProps("call-1"), vi.fn());
                const stoppedBefore = rtcBehaviour.stopped;

                const accepting = received[0].accept();
                await vi.advanceTimersByTimeAsync(10_000);
                const { call, err } = await accepting;

                expect(call).toBeNull();
                expect(err).toContain("ACK_TIMEOUT");
                expect(rtcBehaviour.stopped).toBe(stoppedBefore + 1);
                expect(callsMap(dc).has("call-1")).toBe(false);
                expect(socket.emit).toHaveBeenCalledWith("call.end", "call-1", expect.any(Function));
            } finally {
                vi.useRealTimers();
            }
        });

        it("fails the accept when the call ends while waiting for the ack", async () => {
            const { dc, socket } = makeDeviceConnection();
            socket.emit.mockImplementation((event: string, ...args: unknown[]) => {
                if (event !== "call.accept") return;
                socket.receive("call:ended", "call-1");
                (args[args.length - 1] as (r: unknown) => void)({ type: "success" });
            });
            const received: Offer[] = [];
            dc.on("offerReceived", (offer) => received.push(offer));
            socket.receive("call:offer", offerProps("call-1"), vi.fn());
            const stoppedBefore = rtcBehaviour.stopped;

            const { call, err } = await received[0].accept();

            expect(call).toBeNull();
            expect(err).toContain("call is already ENDED");
            expect(rtcBehaviour.stopped).toBe(stoppedBefore + 1);
        });

        it("reads ACTIVE once accepted and sends the WebRTC answer", async () => {
            const { dc, socket } = makeDeviceConnection();
            ackCallAccept(socket, { type: "success" });
            const received: Offer[] = [];
            dc.on("offerReceived", (offer) => received.push(offer));
            socket.receive("call:offer", offerProps("call-1"), vi.fn());

            const { call, err } = await received[0].accept();

            expect(err).toBeNull();
            expect(call?.status).toBe("ACTIVE");
            expect(socket.emit).toHaveBeenCalledWith(
                "call.accept",
                "call-1",
                { type: "webRTC", sdp: "v=0\r\nfake-answer-sdp" },
                expect.any(Function),
            );
        });
    });

    describe("repeated call:offer for the same id", () => {
        const relayPlan = { type: "relay" as const, host: "relay.example", port: "443" };

        it("replaces the pending plan on the same Offer, acks it, and accepts over the relay", async () => {
            const { dc, socket } = makeDeviceConnection();
            socket.emit.mockImplementation((event: string, ...args: unknown[]) => {
                if (event !== "call.accept") return;
                (args[args.length - 1] as (r: unknown) => void)({ type: "success" });
            });
            const received: Offer[] = [];
            dc.on("offerReceived", (offer) => received.push(offer));
            const firstAck = vi.fn();
            const secondAck = vi.fn();

            socket.receive("call:offer", offerProps("call-1"), firstAck);
            socket.receive("call:offer", { ...offerProps("call-1"), offer: relayPlan }, secondAck);

            expect(received).toHaveLength(1);
            expect(firstAck).toHaveBeenCalledOnce();
            expect(secondAck).toHaveBeenCalledOnce();

            const { call, err } = await received[0].accept();

            expect(err).toBeNull();
            expect(call?.transportKind).toBe("ws");
            const accepts = socket.emit.mock.calls.filter((c: unknown[]) => c[0] === "call.accept");
            expect(accepts).toHaveLength(1);
            expect(accepts[0][2]).toEqual({ type: "none" });
        });

        it("keeps an accept already in flight on the old plan and does not accept twice", async () => {
            const { dc, socket } = makeDeviceConnection();
            const pendingAcks: Array<(r: unknown) => void> = [];
            socket.emit.mockImplementation((event: string, ...args: unknown[]) => {
                if (event !== "call.accept") return;
                pendingAcks.push(args[args.length - 1] as (r: unknown) => void);
            });
            const received: Offer[] = [];
            dc.on("offerReceived", (offer) => received.push(offer));
            socket.receive("call:offer", offerProps("call-1"), vi.fn());

            const accepting = received[0].accept();
            await vi.waitFor(() => expect(pendingAcks).toHaveLength(1));
            socket.receive("call:offer", { ...offerProps("call-1"), offer: relayPlan }, vi.fn());
            const second = await received[0].accept();
            pendingAcks[0]({ type: "success" });
            const first = await accepting;

            expect(received).toHaveLength(1);
            expect(second.err).toContain("Offer already accepted");
            expect(first.err).toBeNull();
            expect(first.call?.transportKind).toBe("webrtc");
            expect(socket.emit.mock.calls.filter((c: unknown[]) => c[0] === "call.accept")).toHaveLength(1);
        });

        it("treats an offer whose earlier call already ended as a new one", () => {
            const { dc, socket } = makeDeviceConnection();
            const received: Offer[] = [];
            dc.on("offerReceived", (offer) => received.push(offer));

            socket.receive("call:offer", offerProps("call-1"), vi.fn());
            socket.receive("call:ended", "call-1");
            socket.receive("call:offer", offerProps("call-1"), vi.fn());

            expect(received).toHaveLength(2);
        });
    });

    describe("accepting a relay offer", () => {
        const relayOffer = (id: string) => ({
            id,
            peer,
            offer: { type: "relay" as const, host: "relay.example", port: "443" },
        });

        function receiveRelayOffer(ack: unknown) {
            const { dc, socket } = makeDeviceConnection();
            socket.emit.mockImplementation((event: string, ...args: unknown[]) => {
                if (event !== "call.accept") return;
                (args[args.length - 1] as (r: unknown) => void)(ack);
            });
            const received: Offer[] = [];
            dc.on("offerReceived", (offer) => received.push(offer));
            socket.receive("call:offer", relayOffer("call-r"), vi.fn());
            return { dc, offer: received[0] };
        }

        it("goes ACTIVE over the WS relay once the server acks", async () => {
            const { offer } = receiveRelayOffer({ type: "success" });

            const { call, err } = await offer.accept();

            expect(err).toBeNull();
            expect(call?.status).toBe("ACTIVE");
            expect(call?.transportKind).toBe("ws");
        });

        it("stops the started relay and unregisters the call when the server refuses", async () => {
            const { dc, offer } = receiveRelayOffer({ type: "error", result: "CALL_NOT_FOUND" });
            const before = { ...wsBehaviour };

            const { call, err } = await offer.accept();

            expect(call).toBeNull();
            expect(err).toContain("CALL_NOT_FOUND");
            expect(wsBehaviour.started).toBe(before.started + 1);
            expect(wsBehaviour.stopped).toBe(before.stopped + 1);
            expect(offer.status).toBe("CALLING");
            expect(callsMap(dc).has("call-r")).toBe(false);
        });

        it("fails the accept and stops the relay when its start rejects", async () => {
            wsBehaviour.startFails = true;
            try {
                const { dc, offer } = receiveRelayOffer({ type: "success" });
                const stoppedBefore = wsBehaviour.stopped;

                const { call, err } = await offer.accept();

                expect(call).toBeNull();
                expect(err).toContain("mic denied");
                expect(wsBehaviour.stopped).toBe(stoppedBefore + 1);
                expect(callsMap(dc).has("call-r")).toBe(false);
            } finally {
                wsBehaviour.startFails = false;
            }
        });
    });

    describe("outgoing call", () => {
        function setupStartCall(id: string, callType: CallType = "UNOFFICIAL") {
            const { dc, socket } = makeDeviceConnection();

            // Device UP para o canCall() passar.
            socket.receive("device:init", "UP", callType, null, null, false);

            socket.emit.mockImplementation((event: string, ...args: unknown[]) => {
                if (event === "call.start") {
                    const callback = args[args.length - 1] as (r: unknown) => void;
                    callback({
                        type: "success",
                        result: { id, type: callType, peer },
                    });
                }
            });

            return { dc, socket };
        }

        it("adds call to map after startCall succeeds", async () => {
            const { dc } = setupStartCall("call-out-1");

            await dc.startCall("5511999999999");

            expect(callsMap(dc).has("call-out-1")).toBe(true);
        });

        it("removes call from map when remote hangs up (call:ended)", async () => {
            const { dc, socket } = setupStartCall("call-out-1");

            await dc.startCall("5511999999999");
            expect(callsMap(dc).has("call-out-1")).toBe(true);

            socket.receive("call:ended", "call-out-1");

            expect(callsMap(dc).has("call-out-1")).toBe(false);
        });

        it("removes call from map when peer rejects (call:rejected)", async () => {
            const { dc, socket } = setupStartCall("call-out-1");

            await dc.startCall("5511999999999");
            expect(callsMap(dc).has("call-out-1")).toBe(true);

            socket.receive("call:rejected", "call-out-1");

            expect(callsMap(dc).has("call-out-1")).toBe(false);
        });

        it("removes call from map on timeout (call:unanswered)", async () => {
            const { dc, socket } = setupStartCall("call-out-1");

            await dc.startCall("5511999999999");
            expect(callsMap(dc).has("call-out-1")).toBe(true);

            socket.receive("call:unanswered", "call-out-1");

            expect(callsMap(dc).has("call-out-1")).toBe(false);
        });

        it("does not remove call for rejected event targeting a different id", async () => {
            const { dc, socket } = setupStartCall("call-out-1");

            await dc.startCall("5511999999999");
            socket.receive("call:rejected", "other-call");

            expect(callsMap(dc).has("call-out-1")).toBe(true);
        });

        it("returns error and does not add call when device cannot call", async () => {
            const { dc, socket } = makeDeviceConnection();
            socket.receive("device:init", "error", "official", null, null, false);

            const result = await dc.startCall("5511999999999");

            expect(result.err).toBeDefined();
            expect(callsMap(dc).size).toBe(0);
        });

        it("sends webRTC mediaplan in call.start when device callType is official", async () => {
            const { dc, socket } = setupStartCall("call-out-1", "OFFICIAL");

            await dc.startCall("5511999999999");

            const callStartEmit = socket.emit.mock.calls.find((c: unknown[]) => c[0] === "call.start");
            expect(callStartEmit).toBeDefined();
            const [, phone, mediaPlan] = callStartEmit as [string, string, { type: string; sdp?: string }];
            expect(phone).toBe("5511999999999");
            expect(mediaPlan.type).toBe("webRTC");
            expect(mediaPlan.sdp).toBe("v=0\r\nfake-offer-sdp");
        });

        it("sends webRTC mediaplan in call.start when device callType is unofficial", async () => {
            const { dc, socket } = setupStartCall("call-out-1", "UNOFFICIAL");

            await dc.startCall("5511999999999");

            const callStartEmit = socket.emit.mock.calls.find((c: unknown[]) => c[0] === "call.start");
            const [, , mediaPlan] = callStartEmit as [string, string, { type: string; sdp?: string }];
            expect(mediaPlan).toEqual({ type: "webRTC", sdp: "v=0\r\nfake-offer-sdp" });
        });

        it("falls back to the none mediaplan for an unofficial call when createOffer fails", async () => {
            const { dc, socket } = setupStartCall("call-out-1", "UNOFFICIAL");
            rtcBehaviour.createOfferFails = true;

            try {
                const result = await dc.startCall("5511999999999");

                expect(result.err).toBeUndefined();
                const callStartEmit = socket.emit.mock.calls.find((c: unknown[]) => c[0] === "call.start");
                const [, , mediaPlan] = callStartEmit as [string, string, { type: string }];
                expect(mediaPlan).toEqual({ type: "none" });
            } finally {
                rtcBehaviour.createOfferFails = false;
            }
        });

        it("gives up and releases the pre-built transport when the call.start ack never arrives", async () => {
            vi.useFakeTimers();
            try {
                const { dc, socket } = makeDeviceConnection();
                socket.receive("device:init", "UP", "UNOFFICIAL", null, null, false);
                const stoppedBefore = rtcBehaviour.stopped;

                let settled = false;
                const starting = dc.startCall("5511999999999").finally(() => {
                    settled = true;
                });
                await vi.advanceTimersByTimeAsync(10_000);
                expect(settled).toBe(false);
                await vi.advanceTimersByTimeAsync(20_000);
                const result = await starting;

                expect(result.err).toBe("ACK_TIMEOUT");
                expect(rtcBehaviour.stopped).toBe(stoppedBefore + 1);
                expect(callsMap(dc).size).toBe(0);
            } finally {
                vi.useRealTimers();
            }
        });

        it("returns the error for an official call when createOffer fails", async () => {
            const { dc, socket } = setupStartCall("call-out-1", "OFFICIAL");
            rtcBehaviour.createOfferFails = true;

            try {
                const result = await dc.startCall("5511999999999");

                expect(result.err).toBe("createOffer failed");
                expect(socket.emit.mock.calls.some((c: unknown[]) => c[0] === "call.start")).toBe(false);
            } finally {
                rtcBehaviour.createOfferFails = false;
            }
        });

        it("outgoing Call.type follows device.callType, not the server response 'type'", async () => {
            const { dc, socket } = makeDeviceConnection();
            socket.receive("device:init", "UP", "UNOFFICIAL", null, null, false);

            // O servidor mente e diz OFFICIAL na resposta do call.start.
            socket.emit.mockImplementation((event: string, ...args: unknown[]) => {
                if (event === "call.start") {
                    const callback = args[args.length - 1] as (r: unknown) => void;
                    callback({ type: "success", result: { id: "call-out-1", type: "OFFICIAL", peer } });
                }
            });

            await dc.startCall("5511999999999");

            const call = callsMap(dc).get("call-out-1") as { type: string } | undefined;
            expect(call?.type).toBe("UNOFFICIAL");
        });
    });

    describe("restriction", () => {
        it("device:init with restricted=true updates state and fires restrictedChanged", () => {
            const { dc, socket } = makeDeviceConnection();
            const cb = vi.fn();
            dc.on("restrictedChanged", cb);

            socket.receive("device:init", "UP", "UNOFFICIAL", null, null, true);

            expect(dc.restricted).toBe(true);
            expect(dc.restrictedUntil).toBe(null);
            expect(cb).toHaveBeenCalledWith(true, null);
        });

        it("device:init parses restrictedUntil ISO string into Date", () => {
            const { dc, socket } = makeDeviceConnection();
            const cb = vi.fn();
            dc.on("restrictedChanged", cb);
            const iso = "2030-01-15T12:34:56.000Z";

            socket.receive("device:init", "UP", "UNOFFICIAL", null, null, true, iso);

            expect(dc.restrictedUntil).toBeInstanceOf(Date);
            expect(dc.restrictedUntil?.toISOString()).toBe(iso);
            expect(cb).toHaveBeenCalledWith(true, expect.any(Date));
        });

        it("device:init from older instance (no restrictedUntil arg) keeps restrictedUntil null", () => {
            const { dc, socket } = makeDeviceConnection();

            socket.receive("device:init", "UP", "UNOFFICIAL", null, null, true);

            expect(dc.restricted).toBe(true);
            expect(dc.restrictedUntil).toBe(null);
        });

        it("device:restriction:changed updates state and fires restrictedChanged", () => {
            const { dc, socket } = makeDeviceConnection();
            socket.receive("device:init", "UP", "UNOFFICIAL", null, null, false);

            const cb = vi.fn();
            dc.on("restrictedChanged", cb);

            socket.receive("device:restriction:changed", true);
            expect(dc.restricted).toBe(true);
            expect(cb).toHaveBeenLastCalledWith(true, null);

            socket.receive("device:restriction:changed", false);
            expect(dc.restricted).toBe(false);
            expect(cb).toHaveBeenLastCalledWith(false, null);
        });

        it("device:restriction:changed parses restrictedUntil ISO string into Date", () => {
            const { dc, socket } = makeDeviceConnection();
            socket.receive("device:init", "UP", "UNOFFICIAL", null, null, false);

            const cb = vi.fn();
            dc.on("restrictedChanged", cb);
            const iso = "2030-01-15T12:34:56.000Z";

            socket.receive("device:restriction:changed", true, iso);

            expect(dc.restricted).toBe(true);
            expect(dc.restrictedUntil?.toISOString()).toBe(iso);
            expect(cb).toHaveBeenLastCalledWith(true, expect.any(Date));
        });

        it("startCall proceeds when device is restricted (backend owns the gate)", async () => {
            const { dc, socket } = makeDeviceConnection();
            socket.receive("device:init", "UP", "UNOFFICIAL", null, null, true);
            socket.emit.mockImplementation((event: string, ...args: unknown[]) => {
                if (event === "call.start") {
                    const callback = args[args.length - 1] as (r: unknown) => void;
                    callback({ type: "success", result: { id: "call-restricted", type: "UNOFFICIAL", peer } });
                }
            });

            const result = await dc.startCall("5511999999999");

            expect(result.err).toBeUndefined();
            expect(callsMap(dc).has("call-restricted")).toBe(true);
        });
    });
});
