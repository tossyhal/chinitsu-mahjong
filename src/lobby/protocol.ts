export type RoomView = {
  roomId: string;
  status: "waiting" | "starting" | "deleted" | "expired";
  expiresAt: number;
  revision: number;
  seat: "A" | "B";
  names: { A: string; B: string | null };
  ready: { A: boolean; B: boolean };
};

export type LobbyCommand =
  | { type: "guest"; nickname: string }
  | { type: "preview"; code: string }
  | { type: "create" | "join" | "ready" | "leave" | "refresh" | "cancelPreview" };

export type LobbyProps = {
  session: { nickname: string } | null;
  room: RoomView | null;
  invitation: { token: string; code: string } | null;
  preview: { roomId: string; nickname: string; expiresAt: number } | null;
  connected: boolean;
  busy: boolean;
  error: string;
  onCommand: (command: LobbyCommand) => void;
};
