import { afterEach, expect, it, vi } from "vitest";
import { createGesture } from "./gesture";

const button = () => ({ disabled: false, isConnected: true });

afterEach(() => {
  vi.useRealTimers();
});

it("新しい局面・復帰直後に連打が続いても次の宣言を始めない", () => {
  vi.useFakeTimers();
  for (const declaration of ["immediate", "hold", "double", "dialog"] as const) {
    const target = button();
    const confirm = vi.fn();
    const gesture = createGesture({ declaration, holdMs: 300 }, vi.fn());
    vi.advanceTimersByTime(1200);
    gesture.restart();
    expect(gesture.blocked()).toBe(true);
    gesture.start(target, 1, confirm);
    gesture.click(target, confirm);
    vi.advanceTimersByTime(399);
    gesture.click(target, confirm);
    expect(confirm).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(gesture.blocked()).toBe(false);
    gesture.click(target, confirm);
    expect(confirm).toHaveBeenCalledTimes(
      declaration === "immediate" || declaration === "dialog" ? 1 : 0,
    );
    gesture.cancel();
  }
});

it.each([300, 500, 1000] as const)(
  "長押し%dmsの直前で離すと送らず、到達時だけ1回確定する",
  (holdMs) => {
    vi.useFakeTimers();
    const target = button();
    const confirm = vi.fn();
    const gesture = createGesture({ declaration: "hold", holdMs }, vi.fn());
    for (const source of [3, "Enter", " "] as const) {
      confirm.mockClear();
      gesture.start(target, source, confirm);
      vi.advanceTimersByTime(holdMs - 1);
      gesture.release(source);
      vi.advanceTimersByTime(holdMs);
      gesture.click(target, confirm);
      expect(confirm).not.toHaveBeenCalled();
      gesture.start(target, source, confirm);
      vi.advanceTimersByTime(holdMs - 1);
      expect(confirm).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      gesture.release(source);
      gesture.click(target, confirm);
      vi.advanceTimersByTime(holdMs);
      expect(confirm).toHaveBeenCalledTimes(1);
    }
  },
);

it("長押しの中断・対象の破棄・無効化では確定しない", () => {
  vi.useFakeTimers();
  const confirm = vi.fn();
  const gesture = createGesture({ declaration: "hold", holdMs: 500 }, vi.fn());
  for (const change of ["cancel", "disabled", "removed", "outside"]) {
    const target = button();
    gesture.start(target, 12, confirm);
    vi.advanceTimersByTime(499);
    if (change === "cancel") gesture.cancel();
    if (change === "disabled") target.disabled = true;
    if (change === "removed") target.isConnected = false;
    if (change === "outside") gesture.move(12, false);
    vi.advanceTimersByTime(501);
  }
  expect(confirm).not.toHaveBeenCalled();
});

it("ダブルタップは同じ対象・制限時間内だけ。別の対象・取消・期限切れでリセットする", () => {
  vi.useFakeTimers();
  const notice = vi.fn();
  const confirm = vi.fn();
  const gesture = createGesture({ declaration: "double", holdMs: 500 }, notice);
  const a = button();
  const b = button();
  gesture.click(a, confirm);
  gesture.click(b, confirm);
  gesture.cancel();
  gesture.click(b, confirm);
  vi.advanceTimersByTime(1000);
  expect(notice).toHaveBeenLastCalledWith("");
  gesture.click(b, confirm);
  expect(confirm).not.toHaveBeenCalled();
  vi.advanceTimersByTime(150);
  gesture.click(b, confirm);
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(notice).toHaveBeenLastCalledWith("");
});

it.each(["dialog", "immediate"] as const)(
  "%sでは長押しを始めずクリックだけを渡す",
  (declaration) => {
    vi.useFakeTimers();
    const target = button();
    const confirm = vi.fn();
    const gesture = createGesture({ declaration, holdMs: 500 }, vi.fn());
    gesture.start(target, 1, confirm);
    vi.advanceTimersByTime(1000);
    expect(confirm).not.toHaveBeenCalled();
    gesture.click(target, confirm);
    expect(confirm).toHaveBeenCalledTimes(1);
  },
);
