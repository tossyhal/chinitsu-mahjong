export type AbuseEnv = {
  TRIAL_HOST: string;
  TURNSTILE_SECRET: string;
  API_LIMIT: RateLimit;
  GUEST_LIMIT: RateLimit;
};

function failure(status: 403 | 429 | 503): Response {
  return Response.json(
    { error: "request_failed" },
    { status, headers: { "Cache-Control": "no-store" } },
  );
}

async function limitRequest(
  request: Request,
  limiter: RateLimit,
  recovery = false,
): Promise<Response | null> {
  const ip = request.headers.get("CF-Connecting-IP");
  if (!ip || /[\s,]/.test(ip)) return failure(403);
  try {
    const result = await limiter.limit({ key: recovery ? `recovery:${ip}` : ip });
    if (result?.success === true) return null;
    if (result?.success === false) return failure(429);
  } catch {
    // 頻度制限の障害だけで復帰を断つと、接続中だった人の切断負けになる。
  }
  return recovery ? null : failure(503);
}

export async function limitApi(
  request: Request,
  env: AbuseEnv,
  recovery = false,
): Promise<Response | null> {
  return limitRequest(request, env.API_LIMIT, recovery);
}

export async function verifyGuest(request: Request, env: AbuseEnv): Promise<Response | null> {
  const limited = await limitRequest(request, env.GUEST_LIMIT);
  if (limited) return limited;

  const { TURNSTILE_SECRET: secret, TRIAL_HOST: host } = env;
  if (
    typeof secret !== "string" ||
    !secret ||
    /\s/.test(secret) ||
    /^[123]x0{31}AA$/.test(secret) ||
    typeof host !== "string" ||
    !host ||
    /[\s,]/.test(host)
  )
    return failure(503);

  const token = request.headers.get("X-Chinitsu-Turnstile");
  if (!token || token.length > 2048 || /[\s,]/.test(token)) return failure(403);

  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const result: unknown = await Promise.race([
      (async () => {
        const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
          method: "POST",
          redirect: "manual",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ secret, response: token }),
          signal: controller.signal,
        });
        if (!response.ok) throw Error();
        return response.json();
      })(),
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => {
          controller.abort();
          reject(Error());
        }, 5_000);
      }),
    ]);

    if (!result || typeof result !== "object" || Array.isArray(result)) return failure(503);
    const data = result as Record<string, unknown>;
    if (data.success === false) {
      const codes = data["error-codes"];
      if (
        codes !== undefined &&
        (!Array.isArray(codes) ||
          codes.some(
            (code) =>
              code !== "missing-input-response" &&
              code !== "invalid-input-response" &&
              code !== "timeout-or-duplicate",
          ))
      )
        return failure(503);
      return failure(403);
    }
    if (data.success !== true) return failure(503);
    return data.action === "guest" && data.hostname === host ? null : failure(403);
  } catch {
    return failure(503);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}
