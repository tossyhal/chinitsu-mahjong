import type { GameMode } from "./lobby/protocol";

export const modeLabels = {
  deathmatch: "デスマッチ",
  east: "東風戦",
  half: "半荘戦",
} as const satisfies Record<GameMode, string>;
