import { type CallStats, type ServerCallStats, makeEmptyCallStats } from "@/modules/call/Stats";
import type { CallFailReason } from "@/modules/device/CallFailReason";
import type { MediaPlan } from "@/modules/device/WebSocket";
import type { ConnectivityIssue, IceDiagnostics } from "@/modules/media/ICEDiagnostics";
import { type ITransport, type TransportStatus, isRTCTransport } from "@/modules/media/ITransport";
import { warnDeprecated } from "@/modules/shared/deprecation";
import { EventEmitter, type Unsubscribe } from "@/modules/shared/EventEmitter";

export type CallEvents = {
    status: [status: CallStatus];
    ringing: [];
    ended: [];
    accepted: [];
    answered: [mediaPlan: MediaPlan];
    rejected: [];
    unanswered: [];
    failed: [error: CallFailReason];
    connectionStatus: [status: TransportStatus];
    peerMuted: [muted: boolean];
    stats: [stats: CallStats];
    serverStats: [stats: ServerCallStats];
    iceDiagnostics: [diag: IceDiagnostics];
    connectivityIssue: [issue: ConnectivityIssue];
};

export class Call extends EventEmitter<CallEvents> {
    private lastServerProjection: CallStats | null = null;
    private lastTransportStats: CallStats | null = null;
    // Só existe para alimentar o evento `stats`, que está depreciado; `getStats()` não lê
    // daqui.
    private lastStats: CallStats = makeEmptyCallStats();
    private transport: ITransport | null = null;
    private serverPeerMuted = false;
    private offeredMedia: MediaPlan | null = null;

    constructor(
        public readonly id: string,
        public readonly type: CallType,
        public readonly direction: CallDirection,
        public readonly peer: Peer,
        public readonly deviceToken: string,
        public status: CallStatus,
    ) {
        super();
    }

    // Não emite `status`: isso é dos handlers de evento do servidor no CallRouter, e emitir
    // aqui também dobraria o evento.
    private transition(name: TransitionName): boolean {
        const def = TRANSITIONS[name];
        if (!def.allow(this.status)) return false;
        this.status = def.to;
        return true;
    }

    // O status anunciado pelo servidor vale sem passar pela tabela de transições, que só
    // guarda os comandos locais. Quem chama é o CallRouter, antes de emitir.
    settle(status: CallStatus): void {
        this.status = status;
    }

    accept(): boolean { return this.transition("accept"); }
    reject(): boolean { return this.transition("reject"); }
    cancel(): boolean { return this.transition("cancel"); }
    end(): boolean { return this.transition("end"); }
    timeout(): boolean { return this.transition("timeout"); }
    fail(): boolean { return this.transition("fail"); }

    applyServerStats(stats: ServerCallStats): void {
        this.emit("serverStats", stats);
        if (this.type !== "UNOFFICIAL") return;
        this.lastServerProjection = toCallStats(stats);
        if (!this.transport) return;
        this.lastStats = this.mergeUnofficialStats();
        this.emit("stats", this.lastStats);
    }

    replaceOfferedMedia(mediaPlan: MediaPlan): boolean {
        if (this.offeredMedia === null) return false;
        this.offeredMedia = mediaPlan;
        return true;
    }

    takeOfferedMedia(): MediaPlan | null {
        const mediaPlan = this.offeredMedia;
        this.offeredMedia = null;
        return mediaPlan;
    }

    applyServerPeerMuted(muted: boolean): void {
        this.serverPeerMuted = muted;
        this.emit("peerMuted", muted);
    }

    get peerMuted(): boolean {
        if (this.type === "UNOFFICIAL") return this.serverPeerMuted;
        return this.transport?.peerMuted ?? false;
    }

    async getStats(): Promise<CallStats> {
        if (!this.transport) return makeEmptyCallStats();
        const transportStats = await this.transport.getStats();
        if (this.type === "OFFICIAL") {
            this.lastStats = transportStats;
            return transportStats;
        }
        this.lastTransportStats = transportStats;
        this.lastStats = this.mergeUnofficialStats();
        return this.lastStats;
    }

    override on<K extends keyof CallEvents>(event: K, listener: (...args: CallEvents[K]) => void): Unsubscribe {
        if (event === "stats") {
            warnDeprecated("Call.stats event", 'use `call.getStats()` instead.');
        }
        if (event === "serverStats") {
            warnDeprecated("Call.serverStats event", 'use `call.getStats()` instead.');
        }
        return super.on(event, listener);
    }

    /**
     * Chamada OFFICIAL usa só as stats do WebRTC. Na UNOFFICIAL nenhum dos lados tem o
     * quadro inteiro, em qualquer transporte: perda e totais são da perna do WhatsApp e vêm
     * do `call:stats`, e bitrate, nível de áudio, jitter e latência de saída só o cliente
     * mede. O RTT é o da perna do cliente: no relay WS quem mede é o servidor, pelo
     * keepalive do WSS; no WebRTC é o navegador, e o do servidor fica sem medição.
     */
    private mergeUnofficialStats(): CallStats {
        const server = this.lastServerProjection;
        const t = this.lastTransportStats;
        if (!t) return server ?? makeEmptyCallStats();
        const onWebRTC = this.transport !== null && isRTCTransport(this.transport);
        const base = server ?? (onWebRTC ? t : makeEmptyCallStats());
        return {
            rtt: onWebRTC ? t.rtt : base.rtt,
            tx: {
                ...base.tx,
                bitrate_kbps: t.tx.bitrate_kbps,
                audio_level: t.tx.audio_level,
            },
            rx: {
                ...base.rx,
                bitrate_kbps: t.rx.bitrate_kbps,
                audio_level: t.rx.audio_level,
                jitter_ms: t.rx.jitter_ms,
            },
            audio_context: { ...t.audio_context },
        };
    }

    /**
     * Repassa os diagnósticos de ICE que o transporte juntou antes de ser ligado, para
     * quem escuta depois não perdê-los.
     */
    wireTransport(transport: ITransport): void {
        this.transport = transport;

        // Queda de transporte não encerra a chamada: uma reconexão do WS ou um ICE
        // desconectado por instantes é passageiro. Quem encerra são só os eventos terminais
        // `call:*` da sinalização (B3).
        transport.on("statusChanged", (s) => this.emit("connectionStatus", s));
        transport.on("peerMuted", (m) => {
            if (this.type !== "UNOFFICIAL") this.emit("peerMuted", m);
        });

        transport.on("statsChanged", (s) => {
            if (this.type === "OFFICIAL") {
                this.lastStats = s;
                this.emit("stats", s);
                return;
            }
            this.lastTransportStats = s;
            this.lastStats = this.mergeUnofficialStats();
            this.emit("stats", this.lastStats);
        });

        if (!isRTCTransport(transport)) return;
        transport.on("iceDiagnostics", (d) => this.emit("iceDiagnostics", d));
        transport.on("connectivityIssue", (i) => this.emit("connectivityIssue", i));

        if (transport.lastDiagnostics) this.emit("iceDiagnostics", transport.lastDiagnostics);
        for (const issue of transport.emittedConnectivityIssues) this.emit("connectivityIssue", issue);
    }

    static CreateOffer(id: string, type: CallType, peer: Peer, deviceToken: string, offeredMedia?: MediaPlan) {
        const call = new Call(id, type, "INCOMING", peer, deviceToken, "CALLING");
        call.offeredMedia = offeredMedia ?? null;
        return call;
    }
}

export type CallStatus =
    | "RINGING"
    | "CALLING"
    | "NOT_ANSWERED"
    | "ACTIVE"
    // Alguém desistiu antes do atendimento, nós ou o outro lado. Distinto de "ENDED", que
    // é desligar depois de atender.
    | "CANCELLED"
    | "ENDED"
    | "REJECTED"
    | "FAILED"
    | "DISCONNECTED";

const CALL_STATUSES: readonly CallStatus[] = [
    "RINGING",
    "CALLING",
    "NOT_ANSWERED",
    "ACTIVE",
    "CANCELLED",
    "ENDED",
    "REJECTED",
    "FAILED",
    "DISCONNECTED",
];

/**
 * O servidor tem um vocabulário maior que esta união: sem o estreitamento, um valor
 * desconhecido chegaria ao consumidor tipado como algo que ele não é, e todo `switch`
 * exaustivo do lado de lá cairia no vazio.
 */
export function toCallStatus(status: string | undefined): CallStatus {
    return CALL_STATUSES.find((known) => known === status) ?? "ENDED";
}

type TransitionName = "accept" | "reject" | "cancel" | "end" | "timeout" | "fail";

const TRANSITIONS: Record<TransitionName, { allow: (s: CallStatus) => boolean; to: CallStatus }> = {
    accept:  { allow: (s) => s === "RINGING" || s === "CALLING", to: "ACTIVE" },
    reject:  { allow: (s) => s === "ACTIVE", to: "REJECTED" },
    cancel:  { allow: (s) => s !== "ACTIVE", to: "CANCELLED" },
    end:     { allow: (s) => s === "ACTIVE", to: "ENDED" },
    timeout: { allow: (s) => s === "RINGING" || s === "CALLING", to: "NOT_ANSWERED" },
    fail:    { allow: (s) => s === "ACTIVE", to: "FAILED" },
};

export type CallType = "OFFICIAL" | "UNOFFICIAL";

/**
 * RTT da perna do cliente (device ↔ servidor), o mesmo que o indicador de ping da barra
 * de status mostra. O da perna do WhatsApp continua no `serverStats`.
 */
export function toCallStats(s: ServerCallStats): CallStats {
    return {
        rtt: { ...s.rtt.client },
        tx: { ...s.tx, bitrate_kbps: 0, audio_level: 0 },
        rx: { ...s.rx, bitrate_kbps: 0, audio_level: 0, jitter_ms: 0 },
        audio_context: { output_latency_ms: 0 },
    };
}

export type Peer = {
    phone: string;
    displayName: string | null;
    profilePicture: string | null;
};

export type CallDirection = "INCOMING" | "OUTGOING";
