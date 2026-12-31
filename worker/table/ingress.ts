import type { Guest } from "../accounts/guests.ts";
import type { SeatLogin, StoredPasskey } from "../accounts/passkeys.ts";
import type { RecoveryReservation } from "../accounts/recovery.ts";
import type { Reservation } from "../accounts/seats.ts";
import type { Attachment } from "./transport.ts";

export const tableRoutes = {
  recover: "/recover",
  lobby: "/lobby",
  socket: "/socket",
  login: "/login",
  deletion: "/deletion",
} as const;

export const tableAccessHeader = "X-Table-Access";
export const admissionHeader = "X-Chinitsu-Admission";
export const admissionClosed = "closed";

export function tableRoute(request: Request): keyof typeof tableRoutes {
  const path = new URL(request.url).pathname;
  if (path === tableRoutes.deletion) return "deletion";
  if (path === tableRoutes.login) return "login";
  if (request.headers.get("Upgrade") === "websocket") return "socket";
  if (path === tableRoutes.recover) return "recover";
  return "lobby";
}

type VerifiedKey = Omit<StoredPasskey, "publicKey"> & { publicKey: number[] };
export type DeletionCommand = { guest: Guest; seat: Reservation } & (
  | { type: "challenge"; challenge: string }
  | { type: "request"; proof: { key: VerifiedKey; challenge: string; newCounter: number } | null }
);

export type WaitingAction = ({ type: "leave" } | { type: "ready" }) & {
  seat: Reservation;
  revision: number;
  connectionId: string;
  sessionId: string;
  sessionGeneration: number;
};
export type LobbyCommand =
  | WaitingAction
  | { type: "create" | "join" | "refresh"; seat: Reservation; nickname: string };

export type TableAccess = Omit<Attachment, "generation" | "count" | "windowAt"> & {
  previous: number | null;
};

function post(path: string, body: unknown): Request {
  return new Request(`https://table.invalid${path}`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function recoveryRequest(seat: RecoveryReservation): Request {
  return post(tableRoutes.recover, seat);
}

export function lobbyRequest(command: LobbyCommand): Request {
  return post(tableRoutes.lobby, command);
}

export function socketRequest(access: TableAccess): Request {
  return new Request(`https://table.invalid${tableRoutes.socket}`, {
    headers: {
      Upgrade: "websocket",
      "Sec-WebSocket-Protocol": "chinitsu-v1",
      [tableAccessHeader]: JSON.stringify(access),
    },
  });
}

export function loginRequest(login: SeatLogin): Request {
  return post(tableRoutes.login, login);
}

export function deletionRequest(command: DeletionCommand): Request {
  return post(tableRoutes.deletion, command);
}
