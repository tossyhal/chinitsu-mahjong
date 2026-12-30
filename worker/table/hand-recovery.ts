import type { createHandStorage } from "./hand-storage.ts";
import type { createHandFlow } from "./hand.ts";

/** 通常のAlarmは保留を維持する。独立照合時だけ入口で到来済みの期限を再検証する。 */
export async function resumeHand(
  store: Pick<ReturnType<typeof createHandStorage>, "load" | "schedule" | "sync">,
  flow: Pick<ReturnType<typeof createHandFlow>, "recover" | "resolveHeld">,
  inspectionAt?: number,
) {
  const hand = store.load();
  if (!hand) return "empty" as const;
  await store.schedule(hand, true);
  // 直前の sync で失敗した場合も、読み戻せただけでは受付を開かない。
  await store.sync();
  const status = await flow.recover(hand);
  if (status !== "held" || inspectionAt === undefined) return status;
  // 旧形式の復旧で流局精算が進んだ場合も、直近の保存を元に判断する。
  const saved = store.load();
  if (!saved) throw new Error("Missing hand during recovery");
  return flow.resolveHeld(saved, inspectionAt);
}
