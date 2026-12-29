import type { StatisticsState } from "./statistics";

export type GameMode = "deathmatch" | "east" | "half";

export type RoomPreview = { roomId: string; nickname: string; expiresAt: number; mode: GameMode };

export type Invitation = { code: string; token?: string };

export type RoomView = {
  roomId: string;
  mode: GameMode;
  status: "waiting" | "starting" | "deleted" | "expired";
  expiresAt: number;
  revision: number;
  seat: "A" | "B";
  names: { A: string; B: string | null };
  ready: { A: boolean; B: boolean };
};

export type LobbyCommand =
  | { type: "guest"; nickname: string }
  | { type: "rename"; nickname: string }
  | { type: "registerPasskey" | "loginPasskey" }
  | { type: "listPasskeys" | "closePasskeys" | "addPasskey" }
  | { type: "removePasskey"; slot: number }
  | { type: "deleteAccount" }
  | { type: "preview"; code: string }
  | { type: "create"; mode?: GameMode }
  | { type: "join" | "ready" | "leave" | "refresh" | "cancelPreview" };

export type LobbyProps = {
  session: { nickname: string; registered?: boolean; sessionId?: string } | null;
  passkeysAvailable?: boolean;
  guestBeta?: boolean;
  turnstileSiteKey?: string;
  keySlots?: readonly number[] | null;
  room: RoomView | null;
  invitation: Invitation | null;
  preview: RoomPreview | null;
  connected: boolean;
  busy: boolean;
  error: string;
  statistics: StatisticsState;
  onCommand: (command: LobbyCommand, turnstileToken?: string) => void;
  onOpenStatistics: () => void;
  onCloseStatistics: () => void;
};
