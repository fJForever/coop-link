import { CoopRoomDO } from "./room-do";

export { CoopRoomDO };

export interface Env {
  COOP_ROOM: DurableObjectNamespace<CoopRoomDO>;
  ASSETS?: Fetcher;
  MAX_PEERS_PER_ROOM?: string;
  MAX_FRAME_BYTES?: string;
}

const ROOM_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const FORBIDDEN_QUERY_KEYS = ["passphrase", "key", "secret", "password", "token"];

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
    },
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (url.pathname === "/health") {
      return jsonResponse({
        ok: true,
        service: "st-coop-relay",
        version: "0.3.0",
        mode: "zero-knowledge-e2ee-relay",
        companion: Boolean(env.ASSETS),
      });
    }

    const wsMatch = url.pathname.match(/^\/ws\/([^/]+)$/);
    if (wsMatch) {
      const roomId = decodeURIComponent(wsMatch[1]);

      if (!ROOM_ID_RE.test(roomId)) {
        return jsonResponse(
          { ok: false, error: "INVALID_ROOM_ID", message: "Room ID must be 8-64 URL-safe characters." },
          400
        );
      }

      for (const forbiddenKey of FORBIDDEN_QUERY_KEYS) {
        if (url.searchParams.has(forbiddenKey)) {
          return jsonResponse(
            {
              ok: false,
              error: "SECRET_IN_URL_FORBIDDEN",
              message: "Encryption secrets must never be sent in URL query parameters.",
            },
            400
          );
        }
      }

      const upgradeHeader = request.headers.get("Upgrade");
      if (!upgradeHeader || upgradeHeader.toLowerCase() !== "websocket") {
        return jsonResponse(
          { ok: false, error: "UPGRADE_REQUIRED", message: "Expected WebSocket upgrade request." },
          426
        );
      }

      const doId = env.COOP_ROOM.idFromName(roomId);
      const stub = env.COOP_ROOM.get(doId);
      return stub.fetch(request);
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return jsonResponse({ ok: false, error: "NOT_FOUND" }, 404);
  },
} satisfies ExportedHandler<Env>;
