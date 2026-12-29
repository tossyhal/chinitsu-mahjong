import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { challengeLifetime, consumeChallenge, issueChallenge } from "./accounts/challenges.ts";
import { isoBase64URL } from "@simplewebauthn/server/helpers";
import {
  consumeDeletionChallenge,
  deleteAccount,
  deletionKeys,
  issueDeletionChallenge,
} from "./accounts/deletion.ts";
import { authenticateGuest, type Guest } from "./accounts/guests.ts";
import {
  addKey,
  consumeAddition,
  consumeKeyChallenge,
  issueKeyChallenge,
  listKeys,
  reauthenticateKey,
  type KeyChange,
} from "./accounts/key-management.ts";
import {
  findPasskey,
  hasPasskey,
  loginWithPasskey,
  prepareSeatLogin,
  registerPasskey,
} from "./accounts/passkeys.ts";
import { currentSeat } from "./accounts/seats.ts";
import type { DeletionCommand } from "./table/room.ts";
import { command, passkeyOrigin, reply, sessionView, type TableContext } from "./gateway.ts";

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
        (value.response.userHandle == null || typeof value.response.userHandle === "string")))
  );
}

function registrationOptions(guest: Guest, existing?: { id: string; userHandle: string }[]) {
  return generateRegistrationOptions({
    rpID,
    rpName: "Chinitsu Mahjong",
    userName: `${guest.nickname} (${crypto.randomUUID().slice(0, 8)})`,
    userDisplayName: guest.nickname,
    userID: existing && isoBase64URL.toBuffer(existing[0].userHandle),
    excludeCredentials: existing?.map(({ id }) => ({ id })),
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
    attestationType: "none",
    timeout: challengeLifetime,
  });
}

function expected(challenge: string) {
  return {
    expectedChallenge: challenge,
    expectedOrigin: passkeyOrigin,
    expectedRPID: rpID,
    requireUserVerification: true,
  };
}

async function verifyNewKey(response: unknown, challenge: string, userHandle: string) {
  if (!credential(response) || !("attestationObject" in response.response)) return null;
  const verified = await verifyRegistrationResponse({
    ...expected(challenge),
    response: response as RegistrationResponseJSON,
  }).catch(() => null);
  if (!verified?.verified || verified.registrationInfo.credential.id !== response.id) return null;
  return { ...verified.registrationInfo.credential, userHandle };
}

async function verifyKey(db: D1Database, response: unknown, challenge: string, owner?: Guest) {
  if (!credential(response) || !("signature" in response.response)) return null;
  const key = await findPasskey(db, response.id);
  if (!key || (owner && (key.playerId !== owner.playerId || key.generation !== owner.generation)))
    return null;
  // 鍵を指定した本人の再認証だけは認証器が userHandle を省略できる。
  if (
    (!owner || response.response.userHandle != null) &&
    key.userHandle !== response.response.userHandle
  )
    return null;
  const verified = await verifyAuthenticationResponse({
    ...expected(challenge),
    response: response as AuthenticationResponseJSON,
    credential: { id: key.id, publicKey: new Uint8Array(key.publicKey), counter: key.counter },
  }).catch(() => null);
  return verified?.verified ? { key, newCounter: verified.authenticationInfo.newCounter } : null;
}

function validChallenge(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{43}$/.test(value);
}

function reauthenticationOptions(keys: { id: string }[]) {
  return generateAuthenticationOptions({
    rpID,
    userVerification: "required",
    timeout: challengeLifetime,
    allowCredentials: keys.map(({ id }) => ({ id })),
  });
}

async function manageKeys(
  input: Record<string, unknown>,
  db: D1Database | undefined,
  header: string | null,
) {
  const { type, sessionId, slot, challenge, response } = input;
  if (typeof sessionId !== "string") return reply(400);
  const size = Object.keys(input).length;
  const removing = type === "remove";
  if (removing && (typeof slot !== "number" || !Number.isSafeInteger(slot) || slot < 1))
    return reply(400);
  const start = size === (removing ? 3 : 2);
  if (start && type === "finishAdd") return reply(400);
  if (
    !start &&
    (type === "list" ||
      size !== (removing ? 5 : 4) ||
      !validChallenge(challenge) ||
      !("response" in input))
  )
    return reply(400);
  if (!db) return reply(503);
  const guest = await authenticateGuest(db, header, Date.now());
  if (!guest || guest.sessionId !== sessionId) return reply(401);
  const keys = await listKeys(db, guest, Date.now());
  if (!keys?.length) return reply(409);
  if (type === "list") return reply(200, { slots: keys.map(({ slot }) => slot) });
  if (type === "deleteAccount") {
    if (start) {
      const options = await reauthenticationOptions(keys);
      if (!(await issueDeletionChallenge(db, guest, options.challenge, Date.now())))
        return reply(429);
      return reply(200, options);
    }
    if (
      typeof challenge !== "string" ||
      !(await consumeDeletionChallenge(db, guest, challenge, Date.now()))
    )
      return reply(400);
    const verified = await verifyKey(db, response, challenge, guest);
    if (!verified) return reply(400);
    return (await deleteAccount(db, guest, { ...verified, challenge }, Date.now()))
      ? reply(200, { deleted: true })
      : reply(409);
  }
  const change: KeyChange =
    removing && typeof slot === "number" ? { type: "remove", slot } : { type: "add" };
  if (start) {
    const allowed = keys.filter((key) => key.slot !== slot);
    if (removing && (!allowed.length || allowed.length === keys.length)) return reply(409);
    if (!removing && keys.length >= 8) return reply(409);
    const options = await reauthenticationOptions(allowed);
    if (!(await issueKeyChallenge(db, guest, change, options.challenge, Date.now())))
      return reply(429);
    return reply(200, options);
  }
  if (typeof challenge !== "string") return reply(400);
  if (type === "finishAdd") {
    if (!(await consumeAddition(db, guest, challenge, Date.now()))) return reply(400);
    const key = await verifyNewKey(response, challenge, keys[0].userHandle);
    if (!key) return reply(400);
    const result = await addKey(db, guest, key, Date.now());
    return result ? reply(200, sessionView(result.guest, true), result.cookie) : reply(409);
  }
  if (!(await consumeKeyChallenge(db, guest, change, challenge, Date.now()))) return reply(400);
  const verified = await verifyKey(db, response, challenge, guest);
  if (!verified || !keys.some((key) => key.id === verified.key.id && key.slot !== slot))
    return reply(400);
  const options = removing ? null : await registrationOptions(guest, keys);
  const result = await reauthenticateKey(
    db,
    guest,
    verified.key,
    verified.newCounter,
    { ...change, challenge },
    options?.challenge ?? null,
    Date.now(),
  );
  if (!result) return reply(409);
  const session = sessionView(result.guest, true);
  return reply(200, options ? { session, options } : session, result.cookie);
}

export async function pendingDeletion(
  request: Request,
  db: D1Database | undefined,
  ctx?: TableContext,
): Promise<Response> {
  const input = await command(request, 32_768);
  if (input instanceof Response) return input;
  const { sessionId, roomId, challenge, response } = input;
  const size = Object.keys(input).length;
  if (typeof sessionId !== "string" || typeof roomId !== "string") return reply(400);
  const guestOnly = size === 3 && input.confirmed === true;
  const start = size === 2;
  if (!guestOnly && !start && (size !== 4 || !validChallenge(challenge) || !("response" in input)))
    return reply(400);
  if (!guestOnly && new URL(request.url).origin !== passkeyOrigin) return reply(403);
  if (!db || !ctx) return reply(503);
  const guest = await authenticateGuest(db, request.headers.get("Cookie"), Date.now());
  if (!guest || guest.sessionId !== sessionId) return reply(401);
  const seat = await currentSeat(db, guest.playerId);
  if (!seat?.confirmed || seat.roomId !== roomId) return reply(409);
  const { reservationId } = seat;
  const table = ctx.exports.GameTable.getByName(roomId);
  const submit = (action: DeletionCommand) =>
    table.fetch(
      new Request("https://table.invalid/deletion", {
        method: "POST",
        body: JSON.stringify(action),
      }),
    );
  if (start) {
    const keys = await deletionKeys(db, guest, reservationId, Date.now());
    if (!keys.length) return reply(409);
    const options = await reauthenticationOptions(keys);
    const issued = await submit({ guest, seat, type: "challenge", challenge: options.challenge });
    return issued.ok ? reply(200, options) : reply(issued.status);
  }
  let proof = null;
  if (!guestOnly) {
    if (
      typeof challenge !== "string" ||
      !(await consumeDeletionChallenge(db, guest, challenge, Date.now(), reservationId))
    )
      return reply(400);
    const verified = await verifyKey(db, response, challenge, guest);
    if (!verified) return reply(400);
    const { key, newCounter } = verified;
    proof = { challenge, newCounter, key: { ...key, publicKey: Array.from(key.publicKey) } };
  }
  const accepted = await submit({ guest, seat, type: "request", proof });
  return accepted.ok ? reply(202, { pending: true }) : reply(accepted.status);
}

export async function passkey(
  request: Request,
  db: D1Database | undefined,
  ctx?: TableContext,
): Promise<Response> {
  if (new URL(request.url).origin !== passkeyOrigin) return reply(403);
  const input = await command(request, 32_768);
  if (input instanceof Response) return input;
  const { type, sessionId, challenge, response } = input;
  if (
    type === "list" ||
    type === "add" ||
    type === "remove" ||
    type === "finishAdd" ||
    type === "deleteAccount"
  )
    return manageKeys(input, db, request.headers.get("Cookie"));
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
        ? await registrationOptions(guest)
        : await generateAuthenticationOptions({
            rpID,
            userVerification: "required",
            timeout: challengeLifetime,
          });
    if (!(await issueChallenge(db, owner, options, Date.now()))) return reply(429);
    return reply(200, options, temporary?.cookie);
  }

  // 別タブが新しく発行した値を遅着した応答で消費しない。署名内の値は検証器で別途照合する。
  if (!validChallenge(challenge)) return reply(400);
  const issued = await consumeChallenge(db, owner, type, challenge, Date.now());
  if (!issued) return reply(400);
  if (type === "register") {
    if (!guest || !issued.userHandle) return reply(400);
    const key = await verifyNewKey(response, challenge, issued.userHandle);
    if (!key) return reply(400);
    const result = await registerPasskey(db, guest, key, Date.now());
    return result ? reply(200, sessionView(result.guest, true), result.cookie) : reply(409);
  }
  const verified = await verifyKey(db, response, challenge);
  if (!verified) return reply(400);
  const { key, newCounter } = verified;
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
