import { finishMatch } from "../accounts/finished.ts";
import { releaseInvalid } from "../accounts/invalid.ts";
import type { createHandStorage } from "./hand-storage.ts";
import type { Hand, createHandFlow } from "./hand.ts";
import type { Lobby } from "./lobby.ts";
import type { Notice } from "./transport.ts";

type AlarmStorage = Pick<DurableObjectStorage, "getAlarm" | "setAlarm">;
type CompletionContext = {
  db: Parameters<typeof finishMatch>[0];
  storage: AlarmStorage;
  store: Pick<ReturnType<typeof createHandStorage>, "deleteTableData">;
  publish: (notice: Notice) => void;
};

export async function ensureCleanupAlarm(storage: AlarmStorage, endedAt: number) {
  // D1で最後の席が消えると巡回から外れる。卓の削除が済むまで再試行経路を残す。
  const now = Date.now();
  const retryAt = now + Math.min(3_600_000, Math.max(20_000, now - endedAt));
  const alarm = await storage.getAlarm();
  if (alarm === null || alarm > retryAt) await storage.setAlarm(retryAt);
}

export async function completeMatch(
  { db, storage, store, publish }: CompletionContext,
  hand: Hand,
  lobby: Lobby | undefined,
  flow: Pick<ReturnType<typeof createHandFlow>, "outcome">,
  source: "event" | "recovery",
): Promise<Notice> {
  if (!lobby?.members.B) throw Error("Missing seats");
  const { A, B } = lobby.members;
  const result = flow.outcome(hand);
  const notice: Notice = { type: "ended", result };
  await ensureCleanupAlarm(storage, result.at);
  try {
    if (result.kind === "invalid") {
      await releaseInvalid(
        db,
        lobby.roomId,
        [A.reservationId, B.reservationId],
        result.at,
        result.reason,
      );
    } else {
      await finishMatch(db, lobby.roomId, hand.clock.matchId, { A, B }, result, hand.match.mode);
    }
  } catch {
    // 無効は卓で確定済み。席解放後に応答を失うと次の巡回では拾えない。
    if (result.kind === "invalid") {
      notice.releaseUnconfirmed = true;
      publish(notice);
    }
    // 戦績の反映を確認できない間は次戦を許可せず、同じ対戦・予約で再照合する。
    if (source === "recovery") throw Error("Result recovery incomplete");
    if (result.kind !== "invalid") {
      notice.type = "pending";
      publish(notice);
    }
    return notice;
  }
  publish(notice);
  await store.deleteTableData();
  return notice;
}
