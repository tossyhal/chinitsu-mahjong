import { authenticateGuest, createGuest, renameGuest, type Guest } from "./accounts/guests.ts";
import { playerStatistics } from "./accounts/statistics.ts";

const MAX_BODY_BYTES = 2048;

export function reply(
  status: number,
  body: unknown = { error: "request_failed" },
  cookie?: string,
) {
  const headers = new Headers({ "Cache-Control": "no-store" });
  if (status === 405) headers.set("Allow", "POST");
  if (cookie) headers.set("Set-Cookie", cookie);
  return Response.json(body, { status, headers });
}

export function sameOrigin(request: Request) {
  const url = new URL(request.url);
  const site = request.headers.get("Sec-Fetch-Site");
  return (
    (url.protocol === "https:" || url.origin === "http://127.0.0.1:8787") &&
    request.headers.get("Origin") === url.origin &&
    (site === null || site === "same-origin")
  );
}

export async function command(request: Request): Promise<Response | Record<string, unknown>> {
  if (request.method !== "POST") return reply(405);
  if (!sameOrigin(request) || request.headers.get("X-Chinitsu") !== "1") return reply(403);
  const mime = request.headers.get("Content-Type")?.split(";", 1)[0].trim().toLowerCase();
  if (mime !== "application/json" || request.headers.has("Content-Encoding")) return reply(415);
  if (new URL(request.url).search || !request.body) return reply(400);
  if (Number(request.headers.get("Content-Length")) > MAX_BODY_BYTES) return reply(413);
  const reader = request.body.getReader();
  const buffer = new Uint8Array(MAX_BODY_BYTES);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (length + value.byteLength > buffer.length) {
        await reader.cancel();
        return reply(413);
      }
      buffer.set(value, length);
      length += value.byteLength;
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length));
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {
    // パーサーの例外には受信した文字列が含まれることがある。
  } finally {
    reader.releaseLock();
  }
  return reply(400);
}

export async function statistics(request: Request, db: D1Database | undefined): Promise<Response> {
  const input = await command(request);
  if (input instanceof Response) return input;
  if (typeof input.sessionId !== "string" || Object.keys(input).length !== 1) return reply(400);
  if (!db) return reply(503);
  const guest = await authenticateGuest(db, request.headers.get("Cookie"), Date.now());
  if (!guest || guest.sessionId !== input.sessionId) return reply(401);
  const summary = await playerStatistics(db, guest, Date.now());
  return summary ? reply(200, summary) : reply(401);
}

function sessionView({ nickname, nicknameVersion, sessionId, generation, expiresAt }: Guest) {
  return { nickname, nicknameVersion, sessionId, generation, expiresAt };
}

export async function session(request: Request, db: D1Database | undefined): Promise<Response> {
  const input = await command(request);
  if (input instanceof Response) return input;
  const size = Object.keys(input).length;
  const { type, nickname, sessionId } = input;
  const register = type === "guest" && size === 2 && typeof nickname === "string";
  const rename =
    type === "rename" &&
    size === 4 &&
    Number.isSafeInteger(input.nicknameVersion) &&
    typeof nickname === "string" &&
    typeof sessionId === "string";
  if (!register && !rename && !(type === "resume" && size === 1)) return reply(400);
  if (!db) return reply(503);
  try {
    const now = Date.now();
    const current = await authenticateGuest(db, request.headers.get("Cookie"), now);
    if (rename) {
      if (!current || current.sessionId !== sessionId) return reply(401);
      if (input.nicknameVersion !== current.nicknameVersion) return reply(409);
      if (nickname === current.nickname) return reply(200, sessionView(current));
      const nicknameVersion = Date.now();
      if (nicknameVersion - current.nicknameVersion < 5_000) return reply(429);
      const result = await renameGuest(db, current, nickname, nicknameVersion);
      if (result === "invalid") return reply(400);
      if (result !== "renamed") return reply(409);
      return reply(200, sessionView({ ...current, nickname, nicknameVersion }));
    }
    if (!register) return current ? reply(200, sessionView(current)) : reply(401);
    if (current) return reply(409);
    const result = await createGuest(db, nickname, now);
    return result ? reply(201, sessionView(result.guest), result.cookie) : reply(400);
  } catch {
    return reply(503);
  }
}
