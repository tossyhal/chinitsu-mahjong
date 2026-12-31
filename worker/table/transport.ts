import type { Seat } from "./deadlines.ts";
import type { EndResult, createHandFlow } from "./hand.ts";
import type { LobbyView } from "./lobby.ts";

export type Notice = { type: "pending" | "ended"; result: EndResult; releaseUnconfirmed?: true };
export type ServerMessage =
  | Notice
  | { type: "lobby"; generation: number; connectionId: string; room: LobbyView | null }
  | {
      type: "snapshot";
      generation: number;
      snapshot: ReturnType<ReturnType<typeof createHandFlow>["view"]>;
    }
  | { type: "held" | "rejected" | "replaced" };

type Identity = { playerId: string; reservationId: string; sessionGeneration?: number };
export type Attachment = Identity & {
  sessionId: string;
  sessionGeneration: number;
  expiresAt: number;
  seat: Seat;
  generation: number;
  windowAt: number;
  count: number;
};

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// タブの公開識別子はCookie照合用。認証の秘密も招待もURLに含めない。
export function socketIntent(protocols: string | null) {
  if (!protocols || protocols.length > 160) return null;
  const fields = protocols.split(",").map((value) => value.trim());
  const [version, session, room, mode] = fields;
  if (
    fields.length !== 4 ||
    version !== "chinitsu-v1" ||
    !session.startsWith("s.") ||
    !room.startsWith("r.")
  )
    return null;
  const sessionId = session.slice(2);
  const roomId = room.slice(2);
  if (!uuid.test(sessionId) || !uuid.test(roomId)) return null;
  if (mode === "open") return { sessionId, roomId, previous: null };
  if (mode === "first") return { sessionId, roomId, previous: 0 };
  const previous = Number(mode.slice(2));
  if (!/^g\.[1-9]\d*$/.test(mode) || !Number.isSafeInteger(previous)) return null;
  return { sessionId, roomId, previous };
}

export function isCurrent(
  link: Attachment,
  member: Identity | null,
  generation: number,
  at: number,
) {
  return (
    member !== null &&
    member.playerId === link.playerId &&
    member.reservationId === link.reservationId &&
    (member.sessionGeneration === undefined ||
      member.sessionGeneration === link.sessionGeneration) &&
    link.generation === generation &&
    at < link.expiresAt
  );
}

export function endedSocket(result: EndResult, releaseUnconfirmed?: true) {
  const [client, ws] = Object.values(new WebSocketPair());
  ws.accept();
  ws.send(JSON.stringify({ type: "ended", result, releaseUnconfirmed }));
  ws.close(1000, "ended");
  return new Response(null, {
    status: 101,
    webSocket: client,
    headers: { "Sec-WebSocket-Protocol": "chinitsu-v1" },
  });
}

// 接続単位の暫定値。拒否したメッセージも数え、休眠時はソケットの添付情報に戻す。
export function acceptsMessage(link: Attachment, data: string | ArrayBuffer, at: number) {
  if (at - link.windowAt >= 1000) {
    link.windowAt = at;
    link.count = 0;
  }
  link.count++;
  return (
    link.count <= 16 &&
    typeof data === "string" &&
    data.length <= 4096 &&
    new TextEncoder().encode(data).length <= 4096
  );
}
