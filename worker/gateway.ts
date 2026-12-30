import { authenticateGuest, createGuest, renameGuest, type Guest } from "./accounts/guests.ts";
import { deleteAccount } from "./accounts/deletion.ts";
import { hasPasskey } from "./accounts/passkeys.ts";
import { playerStatistics } from "./accounts/statistics.ts";
import { isGuestCapacityError } from "./accounts/admission.ts";

export type TableContext = { exports: Pick<ExecutionContext["exports"], "GameTable"> };

export const passkeyOrigin = "http://localhost:8787";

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
    (url.protocol === "https:" ||
      url.origin === "http://127.0.0.1:8787" ||
      url.origin === passkeyOrigin) &&
    request.headers.get("Origin") === url.origin &&
    (site === null || site === "same-origin")
  );
}

export async function command(
  request: Request,
  maxBytes = 2048,
): Promise<Response | Record<string, unknown>> {
  if (request.method !== "POST") return reply(405);
  if (!sameOrigin(request) || request.headers.get("X-Chinitsu") !== "1") return reply(403);
  const mime = request.headers.get("Content-Type")?.split(";", 1)[0].trim().toLowerCase();
  if (mime !== "application/json" || request.headers.has("Content-Encoding")) return reply(415);
  if (new URL(request.url).search || !request.body) return reply(400);
  if (Number(request.headers.get("Content-Length")) > maxBytes) return reply(413);
  const reader = request.body.getReader();
  const buffer = new Uint8Array(maxBytes);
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

export function sessionView(
  { nickname, nicknameVersion, sessionId, generation, expiresAt }: Guest,
  registered = false,
) {
  return {
    nickname,
    nicknameVersion,
    sessionId,
    generation,
    expiresAt,
    ...(registered && { registered }),
  };
}

export async function session(
  request: Request,
  db: D1Database | undefined,
  verifyRegistration?: () => Promise<Response | null>,
  recoveryOnly?: Response,
  checkDatabase?: (db: D1Database) => Promise<boolean>,
): Promise<Response> {
  const input = await command(request);
  if (input instanceof Response) return input;
  if (recoveryOnly && input.type !== "resume") return recoveryOnly;
  const size = Object.keys(input).length;
  const { type, nickname, sessionId } = input;
  const register = type === "guest" && size === 2 && typeof nickname === "string";
  const rename =
    type === "rename" &&
    size === 4 &&
    Number.isSafeInteger(input.nicknameVersion) &&
    typeof nickname === "string" &&
    typeof sessionId === "string";
  const deleting =
    type === "deleteAccount" &&
    size === 3 &&
    input.confirmed === true &&
    typeof sessionId === "string";
  if (!register && !rename && !deleting && !(type === "resume" && size === 1)) return reply(400);
  if (!db) return reply(503);
  try {
    if (register && verifyRegistration) {
      const rejected = await verifyRegistration();
      if (rejected) return rejected;
    }
    if (checkDatabase && !(await checkDatabase(db))) return reply(503);
    const now = Date.now();
    const current = await authenticateGuest(db, request.headers.get("Cookie"), now);
    if (register) {
      if (current) return reply(409);
      const result = await createGuest(db, nickname, now);
      return result ? reply(201, sessionView(result.guest), result.cookie) : reply(400);
    }
    if (!current || ((rename || deleting) && current.sessionId !== sessionId)) return reply(401);
    if (deleting) {
      // 別タブが交代済みでも、遅れた応答で新しいCookieを消さない。
      return (await deleteAccount(db, current, null, Date.now()))
        ? reply(200, { deleted: true })
        : reply(409);
    }
    if (rename && input.nicknameVersion !== current.nicknameVersion) return reply(409);
    const registered = await hasPasskey(db, current);
    if (!rename || nickname === current.nickname)
      return reply(200, sessionView(current, registered));
    const nicknameVersion = Date.now();
    if (nicknameVersion - current.nicknameVersion < 5_000) return reply(429);
    const result = await renameGuest(db, current, nickname, nicknameVersion);
    if (result === "invalid") return reply(400);
    if (result !== "renamed") return reply(409);
    return reply(200, sessionView({ ...current, nickname, nicknameVersion }, registered));
  } catch (error) {
    if (register && isGuestCapacityError(error)) return reply(503, { error: "capacity" });
    return reply(503);
  }
}
