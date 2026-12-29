import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { challengeLifetime, consumeChallenge, issueChallenge } from "./accounts/challenges.ts";
import { authenticateGuest } from "./accounts/guests.ts";
import {
  findPasskey,
  hasPasskey,
  loginWithPasskey,
  prepareSeatLogin,
  registerPasskey,
} from "./accounts/passkeys.ts";
import { currentSeat } from "./accounts/seats.ts";
import { command, passkeyOrigin, reply, sessionView } from "./gateway.ts";

const rpID = new URL(passkeyOrigin).hostname;
const temporaryCookie = "__Host-passkey";

async function temporarySession(header: string | null, start: boolean) {
  const pairs =
    header
      ?.split(";")
      .map((s) => s.trim())
      .filter((s) => s.startsWith(`${temporaryCookie}=`)) ?? [];
  if (pairs.length > 1) return null;
  const token = pairs[0]?.slice(temporaryCookie.length + 1) ?? (start ? crypto.randomUUID() : "");
  if (!/^[a-f0-9-]{36}$/.test(token)) return null;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return {
    owner: { anonymous: btoa(String.fromCharCode(...new Uint8Array(digest))) },
    cookie: `${temporaryCookie}=${token}; Max-Age=${challengeLifetime / 1000}; Path=/; Secure; HttpOnly; SameSite=Strict`,
  };
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function credential(
  value: unknown,
): value is RegistrationResponseJSON | AuthenticationResponseJSON {
  return (
    object(value) &&
    value.type === "public-key" &&
    typeof value.id === "string" &&
    /^[a-zA-Z0-9_-]{1,1364}$/.test(value.id) &&
    value.id === value.rawId &&
    object(value.clientExtensionResults) &&
    object(value.response) &&
    typeof value.response.clientDataJSON === "string" &&
    (typeof value.response.attestationObject === "string" ||
      (typeof value.response.authenticatorData === "string" &&
        typeof value.response.signature === "string" &&
        typeof value.response.userHandle === "string"))
  );
}

export async function passkey(
  request: Request,
  db: D1Database | undefined,
  ctx?: ExecutionContext,
): Promise<Response> {
  if (new URL(request.url).origin !== passkeyOrigin) return reply(403);
  const input = await command(request, 32_768);
  if (input instanceof Response) return input;
  const { type, sessionId, challenge, response } = input;
  const size = Object.keys(input).length;
  const start = size === 2;
  if (
    (type !== "login" && type !== "register") ||
    !(typeof sessionId === "string" || (type === "login" && sessionId === null)) ||
    (!start && (size !== 4 || !("response" in input) || !("challenge" in input)))
  )
    return reply(400);
  if (!db) return reply(503);
  const header = request.headers.get("Cookie");
  const guest = await authenticateGuest(db, header, Date.now());
  if ((guest?.sessionId ?? null) !== sessionId) return reply(401);
  const temporary = guest ? null : await temporarySession(header, start);
  const owner = guest ?? temporary?.owner;
  if (!owner) return reply(400);

  if (start) {
    if (guest && (await currentSeat(db, guest.playerId))) return reply(409);
    if (type === "register" && (!guest || (await hasPasskey(db, guest)))) return reply(409);
    const options =
      type === "register" && guest
        ? await generateRegistrationOptions({
            rpID,
            rpName: "Chinitsu Mahjong",
            userName: `${guest.nickname} (${crypto.randomUUID().slice(0, 8)})`,
            userDisplayName: guest.nickname,
            authenticatorSelection: { residentKey: "required", userVerification: "required" },
            attestationType: "none",
            timeout: challengeLifetime,
          })
        : await generateAuthenticationOptions({
            rpID,
            userVerification: "required",
            timeout: challengeLifetime,
          });
    if (!(await issueChallenge(db, owner, options, Date.now()))) return reply(429);
    return reply(200, options, temporary?.cookie);
  }

  // 別タブが新しく発行した値を遅着した応答で消費しない。署名内の値は検証器で別途照合する。
  if (typeof challenge !== "string" || !/^[a-zA-Z0-9_-]{43}$/.test(challenge)) return reply(400);
  const issued = await consumeChallenge(db, owner, type, challenge, Date.now());
  if (!issued || !credential(response)) return reply(400);
  const expected = {
    expectedChallenge: challenge,
    expectedOrigin: passkeyOrigin,
    expectedRPID: rpID,
    requireUserVerification: true,
  };
  if (type === "register") {
    if (!guest || !issued.userHandle || !("attestationObject" in response.response))
      return reply(400);
    const verified = await verifyRegistrationResponse({
      ...expected,
      response: response as RegistrationResponseJSON,
    }).catch(() => null);
    if (!verified?.verified || verified.registrationInfo.credential.id !== response.id)
      return reply(400);
    const result = await registerPasskey(
      db,
      guest,
      {
        ...verified.registrationInfo.credential,
        userHandle: issued.userHandle,
      },
      Date.now(),
    );
    return result ? reply(200, sessionView(result.guest, true), result.cookie) : reply(409);
  }
  if (!("userHandle" in response.response)) return reply(400);
  const key = await findPasskey(db, response.id);
  if (!key || key.userHandle !== response.response.userHandle) return reply(400);
  const verified = await verifyAuthenticationResponse({
    ...expected,
    response: response as AuthenticationResponseJSON,
    credential: { id: key.id, publicKey: new Uint8Array(key.publicKey), counter: key.counter },
  }).catch(() => null);
  if (!verified?.verified) return reply(400);
  const { newCounter } = verified.authenticationInfo;
  const seat = await currentSeat(db, key.playerId);
  if (seat) {
    if (!seat.confirmed) return reply(409);
    if (!ctx) return reply(503);
    const pending = await prepareSeatLogin(db, guest, key, newCounter, seat, Date.now());
    if (!pending) return reply(409);
    const table = ctx.exports.GameTable.getByName(seat.roomId);
    const response = await table.fetch(
      new Request("https://table.invalid/login", {
        method: "POST",
        body: JSON.stringify(pending.login),
      }),
    );
    if (!response.ok) return reply(response.status);
    const current = await authenticateGuest(db, pending.cookie.split(";", 1)[0], Date.now());
    if (!current || current.sessionId !== pending.login.sessionId) return reply(409);
    return reply(200, sessionView(current, true), pending.cookie);
  }
  const result = await loginWithPasskey(db, guest, key, newCounter, Date.now());
  return result ? reply(200, sessionView(result.guest, true), result.cookie) : reply(409);
}
