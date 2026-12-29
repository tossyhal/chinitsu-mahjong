import type { GameMode } from "../accounts/seats.ts";

export type Member = {
  playerId: string;
  nickname: string;
  reservationId: string;
  sessionGeneration?: number;
};
export type Lobby = {
  roomId: string;
  mode?: GameMode;
  expiresAt: number;
  revision: number;
  members: { A: Member; B: Member | null };
  ready: { A: boolean; B: boolean };
  status: "waiting" | "starting" | "deleted" | "expired";
};

type Seat = "A" | "B";
export type LobbyEvent =
  | { type: "join"; member: Member }
  | { type: "ready" | "leave"; playerId: string; reservationId: string; revision: number }
  | { type: "expire" };
export type LobbyStep = {
  lobby: Lobby;
  kind: "accepted" | "ignored" | "rejected" | "starting" | "expired" | "deleted";
};
export type LobbyView = {
  roomId: string;
  mode: GameMode;
  status: Lobby["status"];
  expiresAt: number;
  revision: number;
  seat: Seat;
  names: { A: string; B: string | null };
  ready: { A: boolean; B: boolean };
};

function copyMember({ playerId, nickname, reservationId }: Member): Member {
  return { playerId, nickname, reservationId };
}

export function createLobby(
  roomId: string,
  host: Member,
  now: number,
  mode: GameMode = "deathmatch",
): Lobby {
  return {
    roomId,
    mode,
    expiresAt: now + 30 * 60 * 1000,
    revision: 0,
    members: { A: copyMember(host), B: null },
    ready: { A: false, B: false },
    status: "waiting",
  };
}

function memberSeat(lobby: Lobby, playerId: string, reservationId: string): Seat | null {
  for (const seat of ["A", "B"] as const) {
    const member = lobby.members[seat];
    if (member && member.playerId === playerId && member.reservationId === reservationId)
      return seat;
  }
  return null;
}

/**
 * 呼び出し元は認証・予約と名前を検証し、卓内でイベントを直列に適用する。
 * starting を含む結果は未保存の候補であり、一括保存後にだけ開始・通知する。
 */
export function stepLobby(lobby: Lobby, at: number, event: LobbyEvent): LobbyStep {
  const ignored = { lobby, kind: "ignored" } as const;
  const rejected = { lobby, kind: "rejected" } as const;
  if (lobby.status !== "waiting") return ignored;
  if (at >= lobby.expiresAt) return { lobby: { ...lobby, status: "expired" }, kind: "expired" };
  if (event.type === "expire") return ignored;

  if (event.type === "join") {
    const { member } = event;
    const guest = lobby.members.B;
    if (guest && guest.playerId === member.playerId && guest.reservationId === member.reservationId)
      return guest.nickname === member.nickname ? ignored : rejected;
    if (
      guest ||
      lobby.members.A.playerId === member.playerId ||
      lobby.members.A.reservationId === member.reservationId
    )
      return rejected;
    return {
      kind: "accepted",
      lobby: {
        ...lobby,
        revision: lobby.revision + 1,
        members: { A: lobby.members.A, B: copyMember(member) },
        ready: { A: false, B: false },
      },
    };
  }

  const seat = memberSeat(lobby, event.playerId, event.reservationId);
  if (!seat || event.revision !== lobby.revision) return rejected;
  if (event.type === "leave") {
    const ready = { A: false, B: false };
    if (seat === "A")
      return {
        kind: "deleted",
        lobby: { ...lobby, revision: lobby.revision + 1, ready, status: "deleted" },
      };
    return {
      kind: "accepted",
      lobby: {
        ...lobby,
        revision: lobby.revision + 1,
        members: { A: lobby.members.A, B: null },
        ready,
      },
    };
  }

  if (event.type !== "ready") return rejected;
  if (lobby.ready[seat]) return ignored;
  const ready = { ...lobby.ready, [seat]: true };
  if (lobby.members.B && ready.A && ready.B)
    return { kind: "starting", lobby: { ...lobby, ready, status: "starting" } };
  return { kind: "accepted", lobby: { ...lobby, ready } };
}

/** 認証済みの本人と予約を渡す。IDの一致だけで接続を認証してはならない。 */
export function lobbyView(lobby: Lobby, playerId: string, reservationId: string): LobbyView | null {
  const seat = memberSeat(lobby, playerId, reservationId);
  if (!seat) return null;
  return {
    roomId: lobby.roomId,
    mode: lobby.mode ?? "deathmatch",
    status: lobby.status,
    expiresAt: lobby.expiresAt,
    revision: lobby.revision,
    seat,
    names: { A: lobby.members.A.nickname, B: lobby.members.B?.nickname ?? null },
    ready: { A: lobby.ready.A, B: lobby.ready.B },
  };
}
