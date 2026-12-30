import type { GameMode, RoomView } from "./lobby/protocol";

declare const __CHINITSU_BETA__: boolean;
export const guestBeta = typeof __CHINITSU_BETA__ !== "undefined" && __CHINITSU_BETA__;

export function apiPath(path: `/api/${string}`) {
  return guestBeta ? path.replace("/api/", "/api/beta/") : path;
}

export function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function readSession(data: Record<string, unknown>) {
  const { nickname, nicknameVersion, sessionId } = data;
  if (
    typeof nickname !== "string" ||
    typeof sessionId !== "string" ||
    typeof nicknameVersion !== "number" ||
    !Number.isSafeInteger(nicknameVersion) ||
    nicknameVersion < 0
  )
    throw new Error();
  return {
    nickname,
    nicknameVersion,
    sessionId,
    ...(data.registered === true && { registered: true }),
  };
}

export function isGameMode(value: unknown): value is GameMode {
  return value === "deathmatch" || value === "east" || value === "half";
}

function isRoom(value: unknown): value is Omit<RoomView, "mode"> & { mode?: GameMode } {
  return (
    object(value) &&
    typeof value.roomId === "string" &&
    (value.mode === undefined || isGameMode(value.mode)) &&
    (value.status === "waiting" ||
      value.status === "starting" ||
      value.status === "deleted" ||
      value.status === "expired") &&
    Number.isSafeInteger(value.expiresAt) &&
    Number.isSafeInteger(value.revision) &&
    (value.seat === "A" || value.seat === "B") &&
    object(value.names) &&
    typeof value.names.A === "string" &&
    (value.names.B === null || typeof value.names.B === "string") &&
    object(value.ready) &&
    typeof value.ready.A === "boolean" &&
    typeof value.ready.B === "boolean"
  );
}

export function roomFrom(value: unknown): RoomView | null {
  if (!isRoom(value)) return null;
  return { ...value, mode: value.mode ?? "deathmatch" };
}

// 準備だけでは版が進まない。同じ版で準備済みから未準備に戻る応答も古い。
export function stale(current: RoomView, next: RoomView) {
  return (
    next.mode !== current.mode ||
    next.revision < current.revision ||
    (current.status === "starting" && next.status === "waiting") ||
    (next.revision === current.revision &&
      ((current.ready.A && !next.ready.A) || (current.ready.B && !next.ready.B)))
  );
}

export function invalidEnding(result: unknown, releaseUnconfirmed = false) {
  if (!object(result) || result.kind !== "invalid") return null;
  let reason = "対戦を続行できないため無効試合です。";
  if (result.reason === "serviceFailure") {
    if (typeof result.at !== "number" || !Number.isSafeInteger(result.at) || result.at < 0)
      return null;
    reason = "サービス障害で対戦を続けられなかったため無効試合です。";
  } else if (result.reason === "bothMissing") reason = "双方の切断が10秒続いたため無効試合です。";
  if (releaseUnconfirmed)
    return `${reason}戦績には反映されません。席の解放を確認できていないため、新しい対戦を始められない場合があります。少し待ってから画面を更新してください。`;
  return result.reason === "serviceFailure" ? `${reason}戦績には反映されません。` : reason;
}

// Keep one fetch signal per foreground operation, replacing it after a timeout.
const transports = new WeakMap<AbortSignal, AbortController>();

export async function post(
  path: `/api/${string}`,
  body: object,
  signal: AbortSignal,
  cache?: RequestCache,
  turnstileToken?: string,
) {
  signal.throwIfAborted();
  let transport = transports.get(signal);
  if (!transport || transport.signal.aborted) {
    transport = new AbortController();
    transports.set(signal, transport);
  }
  const current = transport;
  const abort = () => current.abort(signal.reason);
  let interrupt!: (reason: unknown) => void;
  const interrupted = new Promise<never>((_, reject) => (interrupt = reject));
  const onInterrupt = () => interrupt(current.signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  current.signal.addEventListener("abort", onInterrupt, { once: true });
  const timer = setTimeout(() => current.abort(new TypeError("HTTP request timed out")), 8000);
  try {
    const response = await Promise.race([
      fetch(apiPath(path), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Chinitsu": "1",
          ...(turnstileToken && { "X-Chinitsu-Turnstile": turnstileToken }),
        },
        body: JSON.stringify(body),
        redirect: "error",
        signal: current.signal,
        cache,
      }),
      interrupted,
    ]);
    current.signal.throwIfAborted();
    if (!response.ok) {
      if (response.status !== 503) throw response;
      let data: unknown;
      try {
        data = await Promise.race([response.json(), interrupted]);
        current.signal.throwIfAborted();
      } catch {
        if (signal.aborted) throw signal.reason;
        throw new Response(null, response);
      }
      throw new Response(JSON.stringify(data), response);
    }
    const data: unknown = await Promise.race([response.json(), interrupted]);
    current.signal.throwIfAborted();
    if (!object(data)) throw new Error();
    return data;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
    current.signal.removeEventListener("abort", onInterrupt);
  }
}
