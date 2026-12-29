import { createRemoteJWKSet, jwtVerify } from "jose";

const slug = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const trialHost = new RegExp(`^chinitsu-mahjong-trial\\.${slug}\\.workers\\.dev$`);
const teamDomain = new RegExp(`^https://${slug}\\.cloudflareaccess\\.com$`);
const keySets = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

export function matchesHost(request: Request, host: string) {
  return (
    typeof host === "string" &&
    trialHost.test(host) &&
    new URL(request.url).origin === `https://${host}`
  );
}

export async function allowsTrial(
  request: Request,
  env: { TRIAL_HOST: string; TEAM_DOMAIN: string; POLICY_AUD: string },
): Promise<boolean> {
  try {
    const { TRIAL_HOST: host, TEAM_DOMAIN: team, POLICY_AUD: audience } = env;
    if (
      !matchesHost(request, host) ||
      typeof team !== "string" ||
      !teamDomain.test(team) ||
      typeof audience !== "string" ||
      !/^[0-9a-f]{64}$/i.test(audience)
    )
      return false;

    const assertion = request.headers.get("Cf-Access-Jwt-Assertion");
    if (!assertion) return false;

    let keys = keySets.get(team);
    if (!keys) {
      keys = createRemoteJWKSet(new URL(`${team}/cdn-cgi/access/certs`));
      keySets.set(team, keys);
    }
    const { payload } = await jwtVerify(assertion, keys, {
      algorithms: ["RS256"],
      issuer: team,
      audience,
      requiredClaims: ["exp", "email"],
    });
    return (
      (typeof payload.aud === "string" ||
        (Array.isArray(payload.aud) && payload.aud.every((value) => typeof value === "string"))) &&
      typeof payload.exp === "number" &&
      Number.isFinite(payload.exp) &&
      typeof payload.email === "string" &&
      payload.email.trim().length > 0
    );
  } catch {
    return false;
  }
}
