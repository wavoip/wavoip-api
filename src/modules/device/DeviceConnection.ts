import { type CallActive, CallActiveProxy } from "@/modules/call/CallActive";
import { type CallOutgoing, CallOutgoingProxy } from "@/modules/call/CallOutgoing";
import type { CallPeer } from "@/modules/call/Peer";
import { type Offer, OfferProxy } from "@/modules/call/Offer";
import { Call } from "@/modules/device/Call";
import { CallRouter } from "@/modules/device/CallRouter";
import { DeviceModel } from "@/modules/device/Device";
import type { ConnectionStatus, Contact, DeviceStatus } from "@/modules/device/Device";
import {
    ACK_TIMEOUT_MS,
    CALL_START_ACK_TIMEOUT_MS,
    type DeviceSocket,
    DeviceWebSocketFactory,
} from "@/modules/device/WebSocket";
import type { MediaPlan, MediaPlanRelay, MediaPlanWebRTC, WssResponse } from "@/modules/device/WebSocket";
import type { ITransport, TransportOptions } from "@/modules/media/ITransport";
import type { MediaManager } from "@/modules/media/MediaManager";
import { WebRTCTransport } from "@/modules/media/WebRTC";
import { WebsocketTransport } from "@/modules/media/WebSocket";
import { warnDeprecated } from "@/modules/shared/deprecation";
import { EventEmitter, type Unsubscribe } from "@/modules/shared/EventEmitter";
import type { AxiosInstance } from "axios";
import axios from "axios";

export type DeviceEvents = {
    statusChanged: [status: DeviceStatus];
    connectionStatusChanged: [status: ConnectionStatus];
    qrCodeChanged: [qrCode?: string];
    contactChanged: [contact?: Contact];
    restrictedChanged: [restricted: boolean, restrictedUntil: Date | null];
    activeCallsChanged: [count: number];
};

type Events = DeviceEvents & {
    offerReceived: [offer: Offer];
};

export interface Device {
    readonly token: string;
    qrCode?: string;
    contact?: Contact;
    status: DeviceStatus;
    connectionStatus: ConnectionStatus;
    restricted: boolean;
    restrictedUntil: Date | null;
    activeCalls: number;
    on<T extends keyof DeviceEvents>(event: T, callback: (...args: DeviceEvents[T]) => void): Unsubscribe;
    /** @deprecated Use `on("statusChanged", callback)` instead. */
    onStatus(cb: (status: DeviceStatus) => void): Unsubscribe;
    /** @deprecated Use `on("qrCodeChanged", callback)` instead. */
    onQRCode(cb: (qrcode?: string) => void): Unsubscribe;
    /** @deprecated Use `on("contactChanged", callback)` instead. */
    onContact(cb: (contact?: Contact) => void): Unsubscribe;
    restart(): Promise<void>;
    logout(): Promise<void>;
    wakeUp(): Promise<boolean>;
    pairingCode(phone: string): Promise<{ pairingCode: string; err: null } | { pairingCode: null; err: string }>;
}

export class DeviceConnection extends EventEmitter<Events> implements Device {
    private readonly wss: DeviceSocket;
    private readonly api: AxiosInstance;
    private readonly router: CallRouter;

    private readonly device: DeviceModel;

    private _onStatusUnsub?: () => void;
    private _onQRCodeUnsub?: () => void;
    private _onContactUnsub?: () => void;
    private stopped = false;

    constructor(
        private readonly mediaManager: MediaManager,
        token: string,
        platform?: string,
        private readonly transportOptions?: TransportOptions,
    ) {
        super();

        this.device = new DeviceModel(token);
        this.api = axios.create({ baseURL: `https://devices.wavoip.com/${this.device.token}` });
        this.wss = DeviceWebSocketFactory(token, platform);
        this.router = new CallRouter(this.wss);
        this.router.start();
        this.wss.on("disconnect", this.onDisconnect.bind(this));

        this.wss.on("device:init", (status, callType, contact, qrCode, restricted, restrictedUntil, activeCalls) => {
            this.device.status = status;
            this.device.callType = callType;
            this.device.contact = contact ?? undefined;
            this.device.qrCode = qrCode ?? undefined;
            this.device.restricted = restricted;
            this.device.restrictedUntil = restrictedUntil ? new Date(restrictedUntil) : null;
            this.device.activeCalls = activeCalls ?? 0;
            if (this.device.connectionStatus !== "connected") {
                this.device.connectionStatus = "connected";
                this.emit("connectionStatusChanged", this.device.connectionStatus);
            }
            this.emit("statusChanged", this.device.status);
            this.emit("contactChanged", this.device.contact);
            this.emit("qrCodeChanged", this.device.qrCode);
            this.emit("restrictedChanged", this.device.restricted, this.device.restrictedUntil);
            this.emit("activeCallsChanged", this.device.activeCalls);
        });
        this.wss.on("device:calls", (count) => {
            this.device.activeCalls = count;
            this.emit("activeCallsChanged", count);
        });
        this.wss.on("device:restriction:changed", (restricted, restrictedUntil) => {
            this.device.restricted = restricted;
            this.device.restrictedUntil = restrictedUntil ? new Date(restrictedUntil) : null;
            this.emit("restrictedChanged", this.device.restricted, this.device.restrictedUntil);
        });
        this.wss.on("device:building", () => {
            this.device.status = "BUILDING";
            this.emit("statusChanged", this.device.status);
        });
        this.wss.on("device:open", (contact) => {
            this.device.status = "open";
            this.device.contact = contact;
            this.device.qrCode = undefined;
            this.emit("statusChanged", this.device.status);
            this.emit("contactChanged", this.device.contact);
            this.emit("qrCodeChanged", this.device.qrCode);
        });
        this.wss.on("device:connecting", (qrcode) => {
            this.device.status = "connecting";
            this.device.contact = undefined;
            this.device.qrCode = qrcode ?? undefined;
            this.device.restricted = false;
            this.device.restrictedUntil = null;
            this.emit("statusChanged", this.device.status);
            this.emit("contactChanged", this.device.contact);
            this.emit("qrCodeChanged", this.device.qrCode);
        });
        this.wss.on("device:close", () => {
            this.device.status = "close";
            this.device.contact = undefined;
            this.device.qrCode = undefined;
            this.device.restricted = false;
            this.device.restrictedUntil = null;
            this.emit("statusChanged", this.device.status);
            this.emit("contactChanged", this.device.contact);
            this.emit("qrCodeChanged", this.device.qrCode);
        });
        this.wss.on("device:restarting", () => {
            this.device.status = "restarting";
            this.emit("statusChanged", this.device.status);
        });
        this.wss.on("device:hibernating", () => {
            this.device.status = "hibernating";
            this.emit("statusChanged", this.device.status);
        });

        this.wss.on("call:offer", this.onOffer.bind(this));

        this.connect();
    }

    get token(): string {
        return this.device.token;
    }

    get qrCode(): string | undefined {
        return this.device.qrCode;
    }

    get contact(): Contact | undefined {
        return this.device.contact;
    }

    get status(): DeviceStatus {
        return this.device.status;
    }

    get connectionStatus(): ConnectionStatus {
        return this.device.connectionStatus;
    }

    get restricted(): boolean {
        return this.device.restricted;
    }

    get restrictedUntil(): Date | null {
        return this.device.restrictedUntil;
    }

    get activeCalls(): number {
        return this.device.activeCalls;
    }

    get socket(): DeviceSocket {
        return this.wss;
    }

    get media(): MediaManager {
        return this.mediaManager;
    }

    async startCall(to: string): Promise<{ call: CallOutgoing; err?: undefined } | { call?: undefined; err: string }> {
        const { err } = this.device.canCall();
        if (err) return { err };

        const media = await this.prepareOutgoingMedia();
        if ("err" in media) return { err: media.err };
        const { mediaPlan, transport: preBuiltTransport } = media;

        const { promise, resolve } = Promise.withResolvers<
            { call: CallOutgoing; err?: undefined } | { call?: undefined; err: string }
        >();

        this.wss.timeout(CALL_START_ACK_TIMEOUT_MS).emit("call.start", to, mediaPlan, async (timeoutErr, response) => {
            const reply: WssResponse<{ id: string; peer: CallPeer }> = timeoutErr
                ? { type: "error", result: "ACK_TIMEOUT" }
                : response;
            if (reply.type === "error") {
                await preBuiltTransport?.stop().catch(() => {});
                return resolve({ err: reply.result });
            }

            const { id, peer } = reply.result;
            // O tipo vem do `device:init`, e não do `type` da resposta do `call.start`, que
            // já devolveu OFFICIAL para device não oficial — e aí o mudo do par seguia o
            // transporte em vez do `call:peer:muted` do servidor.
            const call = new Call(id, this.device.callType, "OUTGOING", peer, this.device.token, "RINGING");
            this.router.register(call);
            const outgoing = CallOutgoingProxy(
                call,
                this.wss,
                this.mediaManager,
                preBuiltTransport,
                this.transportOptions,
            );
            resolve({ call: outgoing });
        });

        return promise;
    }

    private async prepareOutgoingMedia(): Promise<
        { mediaPlan: MediaPlan; transport?: WebRTCTransport } | { err: string }
    > {
        const transport = new WebRTCTransport(this.mediaManager, undefined, this.transportOptions);
        try {
            const sdp = await transport.createOffer();
            return { mediaPlan: { type: "webRTC", sdp }, transport };
        } catch (e) {
            await transport.stop();
            if (this.device.callType === "UNOFFICIAL") return { mediaPlan: { type: "none" } };
            return { err: e instanceof Error ? e.message : "Failed to create WebRTC offer" };
        }
    }

    onStatus(cb: (status: DeviceStatus) => void): () => void {
        warnDeprecated("Device.onStatus", 'use `device.on("statusChanged", cb)` instead.');
        this._onStatusUnsub?.();
        this._onStatusUnsub = this.on("statusChanged", cb);
        return this._onStatusUnsub;
    }

    onQRCode(cb: (qrcode?: string) => void): () => void {
        warnDeprecated("Device.onQRCode", 'use `device.on("qrCodeChanged", cb)` instead.');
        this._onQRCodeUnsub?.();
        this._onQRCodeUnsub = this.on("qrCodeChanged", cb);
        return this._onQRCodeUnsub;
    }

    onContact(cb: (contact?: Contact) => void): () => void {
        warnDeprecated("Device.onContact", 'use `device.on("contactChanged", cb)` instead.');
        this._onContactUnsub?.();
        this._onContactUnsub = this.on("contactChanged", cb);
        return this._onContactUnsub;
    }

    async wakeUp(): Promise<boolean> {
        const infos = await this.getInfos();
        return !!infos;
    }

    async pairingCode(phone: string): Promise<{ pairingCode: string; err: null } | { pairingCode: null; err: string }> {
        const { promise, resolve } = Promise.withResolvers<
            { pairingCode: string; err: null } | { pairingCode: null; err: string }
        >();

        this.wss.emit("device.pairing_code", phone, (response) => {
            if (response.type === "error") resolve({ pairingCode: null, err: response.result });
            else resolve({ pairingCode: response.result as string, err: null });
        });

        return promise;
    }

    connect() {
        if (this.wss.connected) return;
        this.stopped = false;
        this.wss.connect();
    }

    disconnect() {
        this.stopped = true;
        // Sem guarda de `disconnected`: o socket.io diz `disconnected` enquanto ainda está
        // conectando, e a guarda deixaria a conexão em andamento terminar como socket órfão.
        // `disconnect()` é idempotente e aborta a conexão pendente.
        this.wss.disconnect();
    }

    async restart() {
        await this.api.get<{ result: string }>("/device/restart");
    }

    async logout() {
        await this.api.get<{ result: string }>("/whatsapp/logout");
    }

    private onDisconnect() {
        if (this.device.connectionStatus !== "disconnected") {
            this.device.connectionStatus = "disconnected";
            this.emit("connectionStatusChanged", this.device.connectionStatus);
        }
        if (this.stopped) return;
        if (this.wss.active) return;
        this.reconnect();
    }

    private reconnect(attempt = 1) {
        if (attempt === 3 || this.wss.connected || this.stopped) return;

        if (this.device.connectionStatus !== "reconnecting") {
            this.device.connectionStatus = "reconnecting";
            this.emit("connectionStatusChanged", this.device.connectionStatus);
        }

        setTimeout(async () => {
            if (this.stopped) return;
            const infos = await this.getInfos();
            if (this.stopped) return;
            if (!infos) return this.reconnect(attempt + 1);
            this.device.status = infos.status;
            this.emit("statusChanged", this.device.status);
            this.wss.connect();
        }, attempt * 1000);
    }

    async getInfos() {
        return this.api
            .get("/whatsapp/all_info")
            .then((res) => res.data.result)
            .catch(() => null);
    }

    private onOffer(
        offerProps: {
            id: string;
            peer: { phone: string; displayName: string | null; profilePicture: string | null };
            offer: MediaPlan;
        },
        ackOffer: () => void,
    ) {
        ackOffer();

        const pending = this.router.get(offerProps.id);
        if (pending) {
            pending.replaceOfferedMedia(offerProps.offer);
            return;
        }

        const call = this.device.receiveOffer(offerProps.id, offerProps.peer, offerProps.offer);
        const unregister = this.router.register(call);

        const offer = OfferProxy(call, {
            onAccept: (call) => {
                const mediaPlan = call.takeOfferedMedia();

                if (mediaPlan?.type === "webRTC") {
                    return this.acceptWebRTCOffer(call, mediaPlan, unregister);
                }

                if (mediaPlan?.type === "relay") {
                    return this.acceptRelayOffer(call, mediaPlan, unregister);
                }

                return Promise.reject(
                    mediaPlan ? `Unsupported media plan type: ${mediaPlan.type}` : "Offer already accepted",
                );
            },
            // O servidor pode ou não ecoar `call:rejected`; a entrada sai do router já, para
            // não vazar se a resposta nunca chegar.
            onReject: (call) => {
                this.wss.emit("call.reject", call.id, () => {});
                unregister();
            },
        });

        this.emit("offerReceived", offer);
    }

    private async acceptWebRTCOffer(
        call: Call,
        mediaPlan: MediaPlanWebRTC,
        unregister: Unsubscribe,
    ): Promise<CallActive> {
        const webRTC = new WebRTCTransport(this.mediaManager, mediaPlan.sdp, this.transportOptions);
        let refusal: string | null;
        try {
            await webRTC.start();
            const answer = await webRTC.answer;
            refusal = await this.sendAccept(call, { type: "webRTC", sdp: answer.sdp as string });
        } catch (e) {
            refusal = e instanceof Error ? e.message : String(e);
        }
        return this.completeAccept(call, webRTC, refusal, unregister);
    }

    private async acceptRelayOffer(
        call: Call,
        mediaPlan: MediaPlanRelay,
        unregister: Unsubscribe,
    ): Promise<CallActive> {
        const wsTransport = new WebsocketTransport(this.mediaManager, mediaPlan, call.deviceToken, this.transportOptions);
        const pendingRefusal = this.sendAccept(call, { type: "none" });
        const startFailure = wsTransport.start().then(
            () => null,
            (e: unknown) => (e instanceof Error ? e.message : String(e)),
        );

        const [refusal, startError] = await Promise.all([pendingRefusal, startFailure]);
        return this.completeAccept(call, wsTransport, refusal ?? startError, unregister);
    }

    private async completeAccept(
        call: Call,
        transport: ITransport,
        refusal: string | null,
        unregister: Unsubscribe,
    ): Promise<CallActive> {
        if (refusal === null && call.accept()) {
            const active = this.activate(call, transport);
            call.wireTransport(transport);
            return active;
        }

        await transport.stop().catch(() => {});
        unregister();
        throw new Error(`call.accept failed for call ${call.id}: ${refusal ?? `call is already ${call.status}`}`);
    }

    private sendAccept(call: Call, answer: MediaPlan): Promise<string | null> {
        const { promise, resolve } = Promise.withResolvers<string | null>();
        this.wss.timeout(ACK_TIMEOUT_MS).emit("call.accept", call.id, answer, (timeoutErr, response) => {
            if (timeoutErr) {
                this.wss.emit("call.end", call.id, () => {});
                return resolve("ACK_TIMEOUT");
            }
            resolve(response.type === "error" ? response.result : null);
        });
        return promise;
    }

    private activate(call: Call, transport: ITransport): CallActive {
        return CallActiveProxy(call, transport, this.mediaManager, {
            onEnd: (call) => {
                this.wss.emit("call.end", call.id, () => {});
            },
        });
    }
}
