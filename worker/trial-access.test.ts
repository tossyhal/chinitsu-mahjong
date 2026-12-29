import {
  CompactSign,
  exportJWK,
  generateKeyPair,
  SignJWT,
  UnsecuredJWT,
  type GenerateKeyPairResult,
  type JWK,
} from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const env = {
  TRIAL_HOST: "chinitsu-mahjong-trial.test-account.workers.dev",
  TEAM_DOMAIN: "https://test-team.cloudflareaccess.com",
  POLICY_AUD: "a".repeat(64),
};

type TrialEnv = typeof env;
let allowsTrial: typeof import("./trial-access.ts").allowsTrial;
let first: GenerateKeyPairResult;
let second: GenerateKeyPairResult;
let otherAlgorithm: GenerateKeyPairResult;
let firstJwk: JWK;
let secondJwk: JWK;
let otherAlgorithmJwk: JWK;
let published: Map<string, JWK[]>;
let fetchKeys: ReturnType<typeof vi.fn>;

function claims(overrides: Record<string, unknown> = {}) {
  return {
    iss: env.TEAM_DOMAIN,
    aud: env.POLICY_AUD,
    exp: Math.floor(Date.now() / 1000) + 300,
    email: "owner@example.com",
    ...overrides,
  };
}

async function token(
  overrides: Record<string, unknown> = {},
  key = first.privateKey,
  kid = "first",
  alg = "RS256",
) {
  return new SignJWT(claims(overrides)).setProtectedHeader({ alg, kid }).sign(key);
}

function request(assertion?: string, url = `https://${env.TRIAL_HOST}/`) {
  return new Request(url, {
    headers: assertion === undefined ? {} : { "Cf-Access-Jwt-Assertion": assertion },
  });
}

beforeAll(async () => {
  [first, second, otherAlgorithm] = await Promise.all([
    generateKeyPair("RS256"),
    generateKeyPair("RS256"),
    generateKeyPair("RS384"),
  ]);
  firstJwk = { ...(await exportJWK(first.publicKey)), kid: "first", alg: "RS256", use: "sig" };
  secondJwk = { ...(await exportJWK(second.publicKey)), kid: "second", alg: "RS256", use: "sig" };
  otherAlgorithmJwk = {
    ...(await exportJWK(otherAlgorithm.publicKey)),
    kid: "other-algorithm",
    alg: "RS384",
    use: "sig",
  };
});

beforeEach(async () => {
  vi.resetModules();
  published = new Map([[`${env.TEAM_DOMAIN}/cdn-cgi/access/certs`, [firstJwk]]]);
  fetchKeys = vi.fn(async (url: string) => {
    const keys = published.get(url);
    if (!keys) throw Error("Unexpected JWKS URL");
    return Response.json({ keys });
  });
  vi.stubGlobal("fetch", fetchKeys);
  ({ allowsTrial } = await import("./trial-access.ts"));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("trial access", () => {
  it("accepts a signed Access assertion for the exact trial origin and reuses its keys", async () => {
    const assertion = await token();
    await expect(allowsTrial(request(assertion), env)).resolves.toBe(true);
    await expect(
      allowsTrial(request(assertion, `https://${env.TRIAL_HOST}:443/room?code=abc`), env),
    ).resolves.toBe(true);
    expect(fetchKeys).toHaveBeenCalledOnce();
    expect(fetchKeys).toHaveBeenCalledWith(
      `${env.TEAM_DOMAIN}/cdn-cgi/access/certs`,
      expect.objectContaining({ method: "GET", redirect: "manual" }),
    );
  });

  it("accepts a verified audience array containing the configured policy", async () => {
    await expect(
      allowsTrial(request(await token({ aud: ["b".repeat(64), env.POLICY_AUD] })), env),
    ).resolves.toBe(true);
  });

  it("accepts DNS slug boundaries and an uppercase hexadecimal audience", async () => {
    const boundaryEnv = {
      TRIAL_HOST: `chinitsu-mahjong-trial.${"a".repeat(63)}.workers.dev`,
      TEAM_DOMAIN: "https://x.cloudflareaccess.com",
      POLICY_AUD: "A".repeat(64),
    };
    published.set(`${boundaryEnv.TEAM_DOMAIN}/cdn-cgi/access/certs`, [firstJwk]);
    const assertion = await token({ iss: boundaryEnv.TEAM_DOMAIN, aud: boundaryEnv.POLICY_AUD });
    await expect(
      allowsTrial(request(assertion, `https://${boundaryEnv.TRIAL_HOST}/`), boundaryEnv),
    ).resolves.toBe(true);
  });

  it.each([
    ["http", `http://${env.TRIAL_HOST}/`],
    ["other port", `https://${env.TRIAL_HOST}:8443/`],
    ["other account", "https://chinitsu-mahjong-trial.other.workers.dev/"],
    ["other worker", "https://chinitsu-mahjong.other.workers.dev/"],
    ["lookalike suffix", `https://${env.TRIAL_HOST}.example.com/`],
    ["local host", "https://localhost/"],
  ])("rejects a request from %s before fetching keys", async (_label, url) => {
    await expect(allowsTrial(request(await token(), url), env)).resolves.toBe(false);
    expect(fetchKeys).not.toHaveBeenCalled();
  });

  it("requires the assertion header, not a cookie or bearer token", async () => {
    const assertion = await token();
    const cases: Record<string, string>[] = [
      {},
      { "Cf-Access-Jwt-Assertion": "" },
      { Cookie: `CF_Authorization=${assertion}` },
      { Authorization: `Bearer ${assertion}` },
    ];
    for (const headers of cases) {
      await expect(
        allowsTrial(new Request(`https://${env.TRIAL_HOST}/`, { headers }), env),
      ).resolves.toBe(false);
    }
    expect(fetchKeys).not.toHaveBeenCalled();
  });

  it.each([
    ["empty host", "TRIAL_HOST", ""],
    ["host with scheme", "TRIAL_HOST", `https://${env.TRIAL_HOST}`],
    ["host with port", "TRIAL_HOST", `${env.TRIAL_HOST}:443`],
    ["host with path", "TRIAL_HOST", `${env.TRIAL_HOST}/`],
    ["host with invalid slug", "TRIAL_HOST", "chinitsu-mahjong-trial.-test.workers.dev"],
    ["host with long slug", "TRIAL_HOST", `chinitsu-mahjong-trial.${"a".repeat(64)}.workers.dev`],
    ["host with extra label", "TRIAL_HOST", "chinitsu-mahjong-trial.a.b.workers.dev"],
    ["empty team", "TEAM_DOMAIN", ""],
    ["team without https", "TEAM_DOMAIN", "http://test-team.cloudflareaccess.com"],
    ["team trailing slash", "TEAM_DOMAIN", `${env.TEAM_DOMAIN}/`],
    ["team port", "TEAM_DOMAIN", "https://test-team.cloudflareaccess.com:443"],
    ["team path", "TEAM_DOMAIN", `${env.TEAM_DOMAIN}/path`],
    ["team query", "TEAM_DOMAIN", `${env.TEAM_DOMAIN}?test=1`],
    ["team credentials", "TEAM_DOMAIN", "https://user@test-team.cloudflareaccess.com"],
    ["team hostname suffix", "TEAM_DOMAIN", "https://test-team.cloudflareaccess.com.example.com"],
    ["team with extra label", "TEAM_DOMAIN", "https://a.b.cloudflareaccess.com"],
    ["team with invalid slug", "TEAM_DOMAIN", "https://test-.cloudflareaccess.com"],
    ["team with long slug", "TEAM_DOMAIN", `https://${"a".repeat(64)}.cloudflareaccess.com`],
    ["empty audience", "POLICY_AUD", ""],
    ["short audience", "POLICY_AUD", "a".repeat(63)],
    ["long audience", "POLICY_AUD", "a".repeat(65)],
    ["non-hex audience", "POLICY_AUD", "g".repeat(64)],
    ["audience with whitespace", "POLICY_AUD", `${"a".repeat(64)} `],
  ])("rejects %s before fetching keys", async (_label, field, value) => {
    const invalid = { ...env, [field]: value };
    await expect(allowsTrial(request(await token()), invalid)).resolves.toBe(false);
    expect(fetchKeys).not.toHaveBeenCalled();
  });

  it("rejects missing or wrongly typed runtime configuration without throwing", async () => {
    const assertion = await token();
    for (const invalid of [
      undefined,
      null,
      {},
      { ...env, TRIAL_HOST: undefined },
      { ...env, TEAM_DOMAIN: null },
      { ...env, POLICY_AUD: 123 },
    ]) {
      await expect(allowsTrial(request(assertion), invalid as TrialEnv)).resolves.toBe(false);
    }
    expect(fetchKeys).not.toHaveBeenCalled();
  });

  it.each([
    ["missing issuer", { iss: undefined }],
    ["other issuer", { iss: "https://other.cloudflareaccess.com" }],
    ["issuer trailing slash", { iss: `${env.TEAM_DOMAIN}/` }],
    ["missing audience", { aud: undefined }],
    ["other audience", { aud: "b".repeat(64) }],
    ["audience substring", { aud: `${env.POLICY_AUD}0` }],
    ["mixed-type audience array", { aud: [env.POLICY_AUD, 123] }],
    ["missing expiry", { exp: undefined }],
    ["expired", { exp: 1 }],
    ["non-numeric expiry", { exp: "9999999999" }],
    ["future not-before", { nbf: 4102444800 }],
    ["missing email", { email: undefined }],
    ["empty email", { email: "" }],
    ["blank email", { email: "  \t " }],
    ["non-string email", { email: 1 }],
  ])("rejects a verified assertion with %s", async (_label, overrides) => {
    await expect(allowsTrial(request(await token(overrides)), env)).resolves.toBe(false);
  });

  it("rejects exactly at expiry and accepts one second before expiry", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
    const now = Date.now() / 1000;
    await expect(allowsTrial(request(await token({ exp: now })), env)).resolves.toBe(false);
    await expect(allowsTrial(request(await token({ exp: now + 1 })), env)).resolves.toBe(true);
  });

  it("rejects a numeric expiry that parses as infinity", async () => {
    const rawClaims = JSON.stringify(claims()).replace(/"exp":\d+/, '"exp":1e999');
    const assertion = await new CompactSign(new TextEncoder().encode(rawClaims))
      .setProtectedHeader({ alg: "RS256", kid: "first" })
      .sign(first.privateKey);
    await expect(allowsTrial(request(assertion), env)).resolves.toBe(false);
  });

  it("rejects a wrong signature, modified payload, unknown key and malformed token", async () => {
    const assertion = await token();
    const parts = assertion.split(".");
    const modifiedPayload = Buffer.from(
      JSON.stringify(claims({ email: "other@example.com" })),
    ).toString("base64url");
    const modified = [parts[0], modifiedPayload, parts[2]].join(".");
    for (const invalid of [
      await token({}, second.privateKey, "first"),
      modified,
      await token({}, second.privateKey, "unknown"),
      "not-a-jwt",
    ]) {
      await expect(allowsTrial(request(invalid), env)).resolves.toBe(false);
    }
  });

  it("rejects unsigned or non-RS256 tokens even when their signing key is published", async () => {
    published.set(`${env.TEAM_DOMAIN}/cdn-cgi/access/certs`, [firstJwk, otherAlgorithmJwk]);
    const signedWithOtherAlgorithm = await token(
      {},
      otherAlgorithm.privateKey,
      "other-algorithm",
      "RS384",
    );
    await expect(allowsTrial(request(signedWithOtherAlgorithm), env)).resolves.toBe(false);
    await expect(allowsTrial(request(new UnsecuredJWT(claims()).encode()), env)).resolves.toBe(
      false,
    );
  });

  it("isolates cached key sets by team domain", async () => {
    const otherEnv = { ...env, TEAM_DOMAIN: "https://other-team.cloudflareaccess.com" };
    published.set(`${otherEnv.TEAM_DOMAIN}/cdn-cgi/access/certs`, [secondJwk]);
    const firstToken = await token();
    const otherToken = await token({ iss: otherEnv.TEAM_DOMAIN }, second.privateKey, "second");
    await expect(allowsTrial(request(firstToken), env)).resolves.toBe(true);
    await expect(allowsTrial(request(otherToken), otherEnv)).resolves.toBe(true);
    await expect(allowsTrial(request(firstToken), env)).resolves.toBe(true);
    await expect(
      allowsTrial(
        request(await token({ iss: otherEnv.TEAM_DOMAIN }, first.privateKey, "first")),
        otherEnv,
      ),
    ).resolves.toBe(false);
    expect(fetchKeys).toHaveBeenCalledTimes(2);
  });

  it("allows concurrent requests while keys are being fetched in a Workers-like runtime", async () => {
    vi.stubGlobal("WebSocketPair", class {});
    const assertion = await token();
    let releaseFirst!: (response: Response) => void;
    fetchKeys.mockImplementationOnce(
      () => new Promise<Response>((resolve) => (releaseFirst = resolve)),
    );
    const firstRequest = allowsTrial(request(assertion), env);
    const secondRequest = allowsTrial(request(assertion), env);
    await expect(secondRequest).resolves.toBe(true);
    releaseFirst(Response.json({ keys: [firstJwk] }));
    await expect(firstRequest).resolves.toBe(true);
    expect(fetchKeys).toHaveBeenCalledTimes(2);
  });

  it("refreshes after key rotation and rejects removed keys", async () => {
    const firstToken = await token();
    const secondToken = await token({}, second.privateKey, "second");
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    await expect(allowsTrial(request(firstToken), env)).resolves.toBe(true);
    published.set(`${env.TEAM_DOMAIN}/cdn-cgi/access/certs`, [secondJwk]);
    await expect(allowsTrial(request(secondToken), env)).resolves.toBe(false);
    expect(fetchKeys).toHaveBeenCalledOnce();
    clock.mockReturnValue(now + 30_001);
    await expect(allowsTrial(request(secondToken), env)).resolves.toBe(true);
    await expect(allowsTrial(request(firstToken), env)).resolves.toBe(false);
    expect(fetchKeys).toHaveBeenCalledTimes(2);
  });

  it("does not use stale keys when a refresh fails", async () => {
    const assertion = await token();
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    await expect(allowsTrial(request(assertion), env)).resolves.toBe(true);
    clock.mockReturnValue(now + 600_001);
    fetchKeys.mockRejectedValueOnce(Error("private remote error"));
    await expect(allowsTrial(request(assertion), env)).resolves.toBe(false);
    expect(fetchKeys).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["a network failure", () => Promise.reject(Error("private remote error"))],
    ["an HTTP error", () => Promise.resolve(new Response(null, { status: 503 }))],
    ["a redirect", () => Promise.resolve(new Response(null, { status: 302 }))],
    ["malformed JSON", () => Promise.resolve(new Response("not-json", { status: 200 }))],
    ["an invalid key set", () => Promise.resolve(Response.json({ keys: "invalid" }))],
  ])(
    "fails closed on %s, without logging sensitive details, and can retry",
    async (_label, fail) => {
      const logs = ["log", "warn", "error", "info", "debug"].map((level) =>
        vi.spyOn(console, level as "log").mockImplementation(() => {}),
      );
      const assertion = await token();
      fetchKeys.mockImplementationOnce(fail);
      await expect(allowsTrial(request(assertion), env)).resolves.toBe(false);
      await expect(allowsTrial(request(assertion), env)).resolves.toBe(true);
      expect(fetchKeys).toHaveBeenCalledTimes(2);
      for (const log of logs) expect(log).not.toHaveBeenCalled();
    },
  );
});
