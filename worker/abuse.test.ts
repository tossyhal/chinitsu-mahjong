import { afterEach, describe, expect, it, vi } from "vitest";
import { limitApi, verifyGuest, type AbuseEnv } from "./abuse.ts";

const host = "game.example";
const ip = "203.0.113.1";
const secret = "production-secret-example";
const token = "token.example-1";

function setup() {
  const apiLimit = vi.fn(async (_options: RateLimitOptions) => ({ success: true }));
  const guestLimit = vi.fn(async (_options: RateLimitOptions) => ({ success: true }));
  const env: AbuseEnv = {
    TRIAL_HOST: host,
    TURNSTILE_SECRET: secret,
    API_LIMIT: { limit: apiLimit },
    GUEST_LIMIT: { limit: guestLimit },
  };
  const siteverify = vi.fn(async (_url: string, _init: RequestInit) =>
    Response.json({ success: true, hostname: host, action: "guest" }),
  );
  vi.stubGlobal("fetch", siteverify);
  return { env, apiLimit, guestLimit, siteverify };
}

function request(headers: HeadersInit = {}): Request {
  return new Request(`https://${host}/api/session`, { method: "POST", headers });
}

function guestRequest(value = token): Request {
  return request({ "CF-Connecting-IP": ip, "X-Chinitsu-Turnstile": value });
}

async function expectFailure(response: Response | null, status: number) {
  expect(response).not.toBeNull();
  if (!response) throw Error("Expected a failure response");
  expect(response.status).toBe(status);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(response.headers.get("Content-Type")).toContain("application/json");
  await expect(response.json()).resolves.toEqual({ error: "request_failed" });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("APIの制限", () => {
  it("Cloudflareの接続元IPがなければX-Forwarded-Forに頼らず拒否する", async () => {
    const { env, apiLimit } = setup();
    await expectFailure(await limitApi(request({ "X-Forwarded-For": "198.51.100.2" }), env), 403);
    expect(apiLimit).not.toHaveBeenCalled();
  });

  it("空・複数の接続元を拒否する", async () => {
    const { env, apiLimit } = setup();
    for (const value of ["", " ", "203.0.113.1, 198.51.100.2", "203.0.113.1 198.51.100.2"]) {
      await expectFailure(await limitApi(request({ "CF-Connecting-IP": value }), env), 403);
    }
    expect(apiLimit).not.toHaveBeenCalled();
  });

  it.each([ip, "2001:db8::1"])("Cloudflareの接続元 %s のみをAPIのキーにする", async (clientIp) => {
    const { env, apiLimit, guestLimit, siteverify } = setup();
    const response = await limitApi(
      request({ "CF-Connecting-IP": clientIp, "X-Forwarded-For": "198.51.100.2" }),
      env,
    );
    expect(response).toBeNull();
    expect(apiLimit).toHaveBeenCalledExactlyOnceWith({ key: clientIp });
    expect(guestLimit).not.toHaveBeenCalled();
    expect(siteverify).not.toHaveBeenCalled();
  });

  it("復帰枠は通常枠から分け、明示的な超過は拒否し、制限機能の障害時は後段の本人確認に委ねる", async () => {
    const { env, apiLimit } = setup();
    apiLimit.mockResolvedValueOnce({ success: false });
    await expectFailure(await limitApi(guestRequest(), env, true), 429);
    expect(apiLimit).toHaveBeenCalledWith({ key: `recovery:${ip}` });
    apiLimit.mockRejectedValueOnce(Error("offline"));
    expect(await limitApi(guestRequest(), env, true)).toBeNull();
    await expectFailure(await limitApi(request(), env, true), 403);
  });

  it("上限到達と制限機能の障害を区別して閉じる", async () => {
    const { env, apiLimit } = setup();
    apiLimit.mockResolvedValueOnce({ success: false });
    await expectFailure(await limitApi(guestRequest(), env), 429);
    apiLimit.mockRejectedValueOnce(Error("private rate limit error"));
    await expectFailure(await limitApi(guestRequest(), env), 503);
    apiLimit.mockResolvedValueOnce({} as RateLimitOutcome);
    await expectFailure(await limitApi(guestRequest(), env), 503);
    await expectFailure(
      await limitApi(guestRequest(), { ...env, API_LIMIT: undefined as unknown as RateLimit }),
      503,
    );
  });
});

describe("ゲスト登録の制限とTurnstile検証", () => {
  it("ゲスト制限に通した後に指定トークンだけをSiteverifyに送り、IPを送らない", async () => {
    const { env, apiLimit, guestLimit, siteverify } = setup();
    const response = await verifyGuest(
      request({
        "CF-Connecting-IP": ip,
        "X-Forwarded-For": "198.51.100.2",
        "X-Chinitsu-Turnstile": token,
        Cookie: "sensitive=value",
      }),
      env,
    );
    expect(response).toBeNull();
    expect(guestLimit).toHaveBeenCalledExactlyOnceWith({ key: ip });
    expect(apiLimit).not.toHaveBeenCalled();
    expect(siteverify).toHaveBeenCalledOnce();
    const [url, init] = siteverify.mock.calls[0];
    expect(url).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("manual");
    expect(new Headers(init.headers).get("Content-Type")).toBe("application/json");
    expect([...new Headers(init.headers).keys()]).toEqual(["content-type"]);
    expect(JSON.parse(String(init.body))).toEqual({ secret, response: token });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("リクエスト本文が解析済みでもヘッダーだけで検証できる", async () => {
    const { env, siteverify } = setup();
    const req = new Request(`https://${host}/api/session`, {
      method: "POST",
      headers: { "CF-Connecting-IP": ip, "X-Chinitsu-Turnstile": token },
      body: JSON.stringify({ type: "guest", nickname: "player" }),
    });
    await req.json();
    expect(await verifyGuest(req, env)).toBeNull();
    expect(siteverify).toHaveBeenCalledOnce();
  });

  it("接続元の欠落・上限到達・制限機能の障害時はSiteverifyに届かない", async () => {
    const { env, guestLimit, siteverify } = setup();
    await expectFailure(await verifyGuest(request({ "X-Chinitsu-Turnstile": token }), env), 403);
    expect(guestLimit).not.toHaveBeenCalled();
    guestLimit.mockResolvedValueOnce({ success: false });
    await expectFailure(await verifyGuest(guestRequest(), env), 429);
    guestLimit.mockRejectedValueOnce(Error("private guest limit error"));
    await expectFailure(await verifyGuest(guestRequest(), env), 503);
    guestLimit.mockResolvedValueOnce({} as RateLimitOutcome);
    await expectFailure(await verifyGuest(guestRequest(), env), 503);
    await expectFailure(
      await verifyGuest(guestRequest(), { ...env, GUEST_LIMIT: undefined as unknown as RateLimit }),
      503,
    );
    expect(siteverify).not.toHaveBeenCalled();
  });

  it("トークンが欠落・空・複数・長すぎる場合は検証を依頼しない", async () => {
    const { env, guestLimit, siteverify } = setup();
    const duplicate = new Headers({ "CF-Connecting-IP": ip });
    duplicate.append("X-Chinitsu-Turnstile", "one");
    duplicate.append("X-Chinitsu-Turnstile", "two");
    for (const req of [
      request({ "CF-Connecting-IP": ip }),
      guestRequest(""),
      guestRequest("one two"),
      request(duplicate),
      guestRequest("x".repeat(2049)),
    ]) {
      await expectFailure(await verifyGuest(req, env), 403);
    }
    expect(guestLimit).toHaveBeenCalledTimes(5);
    expect(siteverify).not.toHaveBeenCalled();
  });

  it("2048文字のトークンは受け入れる", async () => {
    const { env, siteverify } = setup();
    expect(await verifyGuest(guestRequest("x".repeat(2048)), env)).toBeNull();
    expect(JSON.parse(String(siteverify.mock.calls[0][1].body)).response).toHaveLength(2048);
  });

  it("未設定・テスト用の秘密鍵と未設定ホストを障害として閉じる", async () => {
    const { env, siteverify } = setup();
    for (const invalid of [
      undefined,
      "",
      " ",
      "1x0000000000000000000000000000000AA",
      "2x0000000000000000000000000000000AA",
      "3x0000000000000000000000000000000AA",
    ]) {
      await expectFailure(
        await verifyGuest(guestRequest(), { ...env, TURNSTILE_SECRET: invalid as string }),
        503,
      );
    }
    for (const invalid of [undefined, "", " "]) {
      await expectFailure(
        await verifyGuest(guestRequest(), { ...env, TRIAL_HOST: invalid as string }),
        503,
      );
    }
    expect(siteverify).not.toHaveBeenCalled();
  });

  it("Siteverifyの成功でもactionまたはhostnameが異なれば拒否する", async () => {
    const { env, siteverify } = setup();
    for (const result of [
      { success: true, hostname: host, action: "login" },
      { success: true, hostname: "other.example", action: "guest" },
      { success: true, action: "guest" },
      { success: true, hostname: host },
    ]) {
      siteverify.mockResolvedValueOnce(Response.json(result));
      await expectFailure(await verifyGuest(guestRequest(), env), 403);
    }
  });

  it("無効・期限切れ・使用済みのトークンは403で拒否する", async () => {
    const { env, siteverify } = setup();
    for (const result of [
      { success: false },
      { success: false, "error-codes": ["invalid-input-response"] },
      { success: false, "error-codes": ["timeout-or-duplicate"] },
    ]) {
      siteverify.mockResolvedValueOnce(Response.json(result));
      await expectFailure(await verifyGuest(guestRequest(), env), 403);
    }
  });

  it("Siteverifyの設定異常・内部障害・未知のエラーは503で閉じる", async () => {
    const { env, siteverify } = setup();
    for (const code of [
      "invalid-input-secret",
      "missing-input-secret",
      "bad-request",
      "internal-error",
      "unknown",
    ]) {
      siteverify.mockResolvedValueOnce(Response.json({ success: false, "error-codes": [code] }));
      await expectFailure(await verifyGuest(guestRequest(), env), 503);
    }
  });

  it("Siteverifyの通信・HTTP・JSON・応答形式の障害を漏えいさせない", async () => {
    const { env, siteverify } = setup();
    siteverify.mockRejectedValueOnce(Error("private network error"));
    await expectFailure(await verifyGuest(guestRequest(), env), 503);
    siteverify.mockResolvedValueOnce(new Response("private upstream error", { status: 500 }));
    await expectFailure(await verifyGuest(guestRequest(), env), 503);
    siteverify.mockResolvedValueOnce(
      new Response(null, { status: 307, headers: { Location: "https://other.example/" } }),
    );
    await expectFailure(await verifyGuest(guestRequest(), env), 503);
    siteverify.mockResolvedValueOnce(new Response("private invalid json"));
    await expectFailure(await verifyGuest(guestRequest(), env), 503);
    for (const result of [
      null,
      [],
      {},
      { success: "true" },
      { success: false, "error-codes": null },
    ]) {
      siteverify.mockResolvedValueOnce(Response.json(result));
      await expectFailure(await verifyGuest(guestRequest(), env), 503);
    }
  });

  it.each(["通信", "応答本文"])(
    "Siteverifyの%sが停止したら時間切れで中断して503にする",
    async (stage) => {
      vi.useFakeTimers();
      const { env, siteverify } = setup();
      if (stage === "通信") siteverify.mockImplementationOnce(() => new Promise(() => {}));
      else {
        siteverify.mockResolvedValueOnce({
          ok: true,
          json: () => new Promise(() => {}),
        } as Response);
      }
      const pending = verifyGuest(guestRequest(), env);
      await vi.advanceTimersByTimeAsync(6_000);
      await expectFailure(await pending, 503);
      expect(siteverify.mock.calls[0][1].signal?.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});
