import type { InputSettings } from "../input-settings";

type Target = Pick<HTMLButtonElement, "disabled" | "isConnected">;
type Source = number | "Enter" | " ";
const repeatWindowMs = 400;

export function createGesture(
  settings: Pick<InputSettings, "declaration" | "holdMs">,
  notice: (text: string) => void,
) {
  let blockedUntil = -Infinity;
  const blocked = () => performance.now() < blockedUntil;
  let pending:
    | { target: Target; source: Source | null; timer: ReturnType<typeof setTimeout> }
    | undefined;

  function cancel() {
    if (!pending) return;
    clearTimeout(pending.timer);
    pending = undefined;
    notice("");
  }

  function release(source: Source) {
    if (pending?.source === source) cancel();
  }

  function start(target: Target, source: Source, confirm: () => void) {
    if (blocked() || settings.declaration !== "hold") return;
    cancel();
    if (target.disabled || !target.isConnected) return;
    notice("押し続けて確定");
    const timer = setTimeout(() => {
      cancel();
      if (target.isConnected && !target.disabled) confirm();
    }, settings.holdMs);
    pending = { target, source, timer };
  }

  function click(target: Target, confirm: () => void) {
    if (blocked() || target.disabled || !target.isConnected || settings.declaration === "hold")
      return;
    const second = pending?.target === target;
    cancel();
    if (settings.declaration === "double" && !second) {
      pending = { target, source: null, timer: setTimeout(cancel, repeatWindowMs) };
      notice("もう1回押して確定");
      return;
    }
    confirm();
  }

  return {
    blocked,
    restart() {
      cancel();
      // 無効なボタンへの連打は観測できないため、局面を表示した時点を起点にする。
      blockedUntil = performance.now() + repeatWindowMs;
    },
    start,
    click,
    release,
    cancel,
    blur(target: Target) {
      if (pending?.target === target) cancel();
    },
    move(pointerId: number, inside: boolean) {
      if (!inside) release(pointerId);
    },
  };
}
