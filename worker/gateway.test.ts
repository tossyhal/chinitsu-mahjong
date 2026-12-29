import { beforeEach, describe, expect, it, vi } from "vitest";
import { authenticateGuest, createGuest, renameGuest } from "./accounts/guests.ts";
import gateway from "./index";

vi.mock("./accounts/passkeys.ts", () => ({ hasPasskey: async () => false }));
vi.mock("./accounts/guests.ts", () => ({
  authenticateGuest: vi.fn(),
  createGuest: vi.fn(),
  renameGuest: vi.fn(),
}));

const env = { DB: {} as D1Database };
const view = {
  nickname: "南",
  nicknameVersion: 0,
  sessionId: "public",
  generation: 1,
  expiresAt: 100_000,
};
const guest = { ...view, playerId: "internal" };
const register = JSON.stringify({ type: "guest", nickname: guest.nickname });

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(authenticateGuest).mockResolvedValue(null);
});

const origin = "https://game.example";
function request(body = '{"type":"resume"}', headers: Record<string, string> = {}, base = origin) {
  return new Request(`${base}/api/session`, {
    method: "POST",
    headers: { Origin: base, "Content-Type": "application/json", "X-Chinitsu": "1", ...headers },
    body,
  });
}

it("T13 戦績照会は送信元と現セッションを確認し、照合障害を空戦績と混同しない", async () => {
  function read(fields: object = {}, from = origin) {
    return gateway.fetch(
      new Request(`${origin}/api/statistics`, {
        method: "POST",
        headers: { Origin: from, "X-Chinitsu": "1", "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: guest.sessionId, ...fields }),
      }),
      env,
    );
  }
  expect((await read({}, "https://other.example")).status).toBe(403);
  expect((await read({ playerId: "other" })).status).toBe(400);
  expect(authenticateGuest).not.toHaveBeenCalled();
  expect((await read()).status).toBe(401);
  vi.mocked(authenticateGuest).mockRejectedValue(new Error("secret"));
  const failed = await read();
  expect(failed.status).toBe(503);
  expect(failed.headers.get("Cache-Control")).toBe("no-store");
  expect(await failed.text()).not.toContain("secret");
});

describe("ゲストセッションの入口", () => {
  it("新規ゲストだけ、形式検査後、DB照会・発行前にBot対策を適用する", async () => {
    const verifyRegistration = vi.fn(async () => new Response(null, { status: 403 }));
    const guarded = { ...env, verifyRegistration };
    expect(
      (await gateway.fetch(request(register, { Origin: "https://other.example" }), guarded)).status,
    ).toBe(403);
    expect((await gateway.fetch(request('{"type":"guest"}'), guarded)).status).toBe(400);
    expect(verifyRegistration).not.toHaveBeenCalled();
    expect((await gateway.fetch(request(register), guarded)).status).toBe(403);
    expect(verifyRegistration).toHaveBeenCalledOnce();
    expect(authenticateGuest).not.toHaveBeenCalled();
    expect(createGuest).not.toHaveBeenCalled();
    verifyRegistration.mockRejectedValueOnce(Error("secret"));
    expect((await gateway.fetch(request(register), guarded)).status).toBe(503);
    vi.mocked(authenticateGuest).mockResolvedValue(guest);
    expect((await gateway.fetch(request(), guarded)).status).toBe(200);
    expect(verifyRegistration).toHaveBeenCalledTimes(2);
    vi.mocked(authenticateGuest).mockResolvedValue(null);
    vi.mocked(createGuest).mockResolvedValue({ guest, cookie: "opaque" });
    const allowed = { ...env, verifyRegistration: async () => null };
    expect((await gateway.fetch(request(register), allowed)).status).toBe(201);
    expect(createGuest).toHaveBeenCalledOnce();
  });

  it("復帰用の予備枠では本人の再照会だけを許可し、登録・改名・退会は拒否する", async () => {
    const limited = { ...env, recoveryOnly: new Response(null, { status: 429 }) };
    for (const body of [register, '{"type":"rename"}', '{"type":"deleteAccount"}'])
      expect((await gateway.fetch(request(body), limited)).status).toBe(429);
    expect(authenticateGuest).not.toHaveBeenCalled();
    expect((await gateway.fetch(request(), limited)).status).toBe(401);
    vi.mocked(authenticateGuest).mockResolvedValue(guest);
    expect((await gateway.fetch(request(), limited)).status).toBe(200);
  });

  it("登録時だけCookieを発行し、本人IDと秘密をJSONに含めない", async () => {
    const cookie = "__Host-guest=opaque; Path=/; Secure; HttpOnly; SameSite=Strict";
    vi.mocked(createGuest).mockResolvedValue({ guest, cookie });
    const created = await gateway.fetch(request(register), env);
    expect(created.status).toBe(201);
    expect(created.headers.get("Set-Cookie")).toBe(cookie);
    expect(created.headers.get("Cache-Control")).toBe("no-store");
    expect(await created.json()).toEqual(view);
    vi.mocked(authenticateGuest).mockResolvedValue(guest);
    const resumed = await gateway.fetch(request(undefined, { Cookie: "__Host-guest=opaque" }), env);
    expect(authenticateGuest).toHaveBeenLastCalledWith(
      env.DB,
      "__Host-guest=opaque",
      expect.any(Number),
    );
    expect(resumed.status).toBe(200);
    expect(resumed.headers.has("Set-Cookie")).toBe(false);
    expect(await resumed.json()).toEqual(view);
    expect((await gateway.fetch(request(register), env)).status).toBe(409);
    expect(createGuest).toHaveBeenCalledTimes(1);
  });

  it("T21 退会には本人の現セッションと明示的な再確認が必要", async () => {
    const remove = (fields = {}, headers = {}) =>
      gateway.fetch(
        request(
          JSON.stringify({
            type: "deleteAccount",
            sessionId: guest.sessionId,
            confirmed: true,
            ...fields,
          }),
          headers,
        ),
        env,
      );
    expect((await remove({}, { Origin: "https://other.example" })).status).toBe(403);
    expect((await remove({}, { "X-Chinitsu": "" })).status).toBe(403);
    expect((await remove({ playerId: "other" })).status).toBe(400);
    expect((await remove({ confirmed: undefined })).status).toBe(400);
    expect((await remove({ confirmed: "true" })).status).toBe(400);
    expect(authenticateGuest).not.toHaveBeenCalled();
    expect((await remove()).status).toBe(401);
    vi.mocked(authenticateGuest).mockResolvedValue(guest);
    expect((await remove({ sessionId: "old" })).status).toBe(401);
  });

  it("T13/T21 名前変更には本人の現セッションが必要で、Cookieも識別子も変更しない", async () => {
    const change = {
      type: "rename",
      nickname: "西",
      nicknameVersion: 0,
      sessionId: guest.sessionId,
    };
    const rename = (fields = {}, headers = {}) =>
      gateway.fetch(request(JSON.stringify({ ...change, ...fields }), headers), env);
    expect((await rename({}, { Origin: "https://other.example" })).status).toBe(403);
    expect((await rename({}, { "X-Chinitsu": "" })).status).toBe(403);
    expect((await rename({ playerId: guest.playerId })).status).toBe(400);
    expect((await rename({ sessionId: undefined })).status).toBe(400);
    expect((await rename({ nickname: 1 })).status).toBe(400);
    expect(authenticateGuest).not.toHaveBeenCalled();
    expect((await rename()).status).toBe(401);
    vi.mocked(authenticateGuest).mockResolvedValue(guest);
    expect((await rename({ sessionId: "old" })).status).toBe(401);
    expect((await rename({ nicknameVersion: 1 })).status).toBe(409);
    expect((await rename({ nicknameVersion: undefined })).status).toBe(400);
    expect((await rename({ nickname: guest.nickname })).status).toBe(200);
    expect(renameGuest).not.toHaveBeenCalled();
    vi.mocked(renameGuest).mockResolvedValueOnce("renamed");
    const response = await rename();
    expect(renameGuest).toHaveBeenCalledWith(env.DB, guest, change.nickname, expect.any(Number));
    expect(response.status).toBe(200);
    expect(response.headers.has("Set-Cookie")).toBe(false);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({
      ...view,
      nickname: change.nickname,
      nicknameVersion: vi.mocked(renameGuest).mock.calls[0][3],
    });
    vi.mocked(renameGuest).mockResolvedValueOnce("invalid").mockResolvedValueOnce("conflict");
    expect((await rename()).status).toBe(400);
    expect((await rename()).status).toBe(409);
    vi.mocked(renameGuest).mockRejectedValueOnce(new Error("secret"));
    const failed = await rename();
    expect(failed.status).toBe(503);
    expect(await failed.text()).not.toContain("secret");
    expect(createGuest).not.toHaveBeenCalled();
  });

  it("本人不明や照合障害を新規登録と区別し、例外の内容を返さない", async () => {
    expect((await gateway.fetch(request(), env)).status).toBe(401);
    vi.mocked(authenticateGuest).mockRejectedValue(new Error("secret"));
    const failed = await gateway.fetch(request(register), env);
    expect(failed.status).toBe(503);
    expect(await failed.text()).not.toContain("secret");
    expect(createGuest).not.toHaveBeenCalled();
  });

  it("閲覧やプリフライトだけでは登録しない", async () => {
    for (const method of ["GET", "OPTIONS", "PUT"]) {
      const response = await gateway.fetch(new Request(`${origin}/api/session`, { method }));
      expect(response.status).toBe(405);
      expect(response.headers.get("Allow")).toBe("POST");
      expect(response.headers.has("Access-Control-Allow-Origin")).toBe(false);
    }
  });

  it("別オリジン、送信元なし、CSRF用ヘッダーなし、平文の公開ホストを拒否する", async () => {
    const absent = request();
    absent.headers.delete("Origin");
    const simple = request();
    simple.headers.delete("X-Chinitsu");
    for (const input of [
      absent,
      simple,
      request(undefined, { Origin: "null" }),
      request(undefined, { Origin: `${origin}.example` }),
      request(undefined, { Origin: `${origin}:8080` }),
      request(undefined, { "Sec-Fetch-Site": "cross-site" }),
      request(undefined, {}, "http://game.example"),
    ]) {
      const response = await gateway.fetch(input);
      expect(response.status).toBe(403);
      expect(response.headers.has("Set-Cookie")).toBe(false);
      expect(input.bodyUsed).toBe(false);
    }
  });

  it("本文の実バイト数を制限し、壊れたJSONや余分な識別子を反射しない", async () => {
    const invalid = [
      request("{"),
      request("[]"),
      request("null"),
      request('{"type":"guest","nickname":"secret","playerId":"other"}'),
      request('{"type":"resume","seat":"B"}'),
      request('{"type":"unknown"}'),
    ];
    for (const input of invalid) {
      const response = await gateway.fetch(input);
      expect(response.status).toBe(400);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(await response.text()).not.toContain("secret");
    }
    const large = request(JSON.stringify({ type: "guest", nickname: "索".repeat(700) }));
    expect((await gateway.fetch(large)).status).toBe(413);
    expect((await gateway.fetch(request(undefined, { "Content-Type": "text/plain" }))).status).toBe(
      415,
    );
  });
});
