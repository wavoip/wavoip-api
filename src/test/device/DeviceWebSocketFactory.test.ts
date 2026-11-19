import { describe, expect, it, vi } from "vitest";
import pkg from "../../../package.json";

const { io } = vi.hoisted(() => ({ io: vi.fn(() => ({})) }));

vi.mock("socket.io-client", () => ({ io }));

import { DeviceWebSocketFactory } from "@/modules/device/WebSocket";

describe("DeviceWebSocketFactory", () => {
    it("announces the SDK version and the unofficial-webrtc capability in the handshake", () => {
        DeviceWebSocketFactory("device-token", "webphone");

        expect(io).toHaveBeenCalledWith(
            "https://devices.wavoip.com",
            expect.objectContaining({
                path: "/device-token/websocket",
                auth: {
                    version: "official",
                    platform: "webphone",
                    sdkVersion: pkg.version,
                    capabilities: ["unofficial-webrtc"],
                },
            }),
        );
    });
});
