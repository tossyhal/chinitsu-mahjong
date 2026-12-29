import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { randomInt } from "node:crypto";
import {
  appendFileSync,
  cpSync,
  globSync,
  mkdtempSync,
  rmSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { device } from "./passkey.mjs";

const origin = "http://127.0.0.1:8787";
const directory = mkdtempSync(join(tmpdir(), "chinitsu-table-"));
let server;
const sockets = new Set();
const waitingCode = String(randomInt(1_000_000)).padStart(6, "0");

before(async () => {
  const wasm = "engine-wasm/target/wasm32-unknown-unknown/release/chinitsu_engine_wasm.wasm";
  for (const path of [
    ".mise/tasks/db-local",
    "worker",
    "src",
    "index.html",
    "cloudflare.config.ts",
    "vite.config.ts",
    "engine-wasm/src",
    wasm,
    "package.json",
  ]) {
    cpSync(path, join(directory, path), { recursive: true });
  }
  symlinkSync(resolve("node_modules"), join(directory, "node_modules"), "dir");
  // 別プロセスが同じポートを使っているときは、そちらにテスト用の登録要求を送らない。
  const marker = crypto.randomUUID();
  writeFileSync(join(directory, "index.html"), `<title>${marker}</title>`);
  // 一時コピーの卓だけで、接続世代の保存が済んでから同期の応答を失わせる。
  const entry = join(directory, "worker/entry.ts");
  renameSync(entry, join(directory, "worker/original.ts"));
  writeFileSync(
    entry,
    `export { default } from "./original.ts";
    import { GameTable as Table } from "./original.ts";
    export class GameTable extends Table {
      async fetch(request) {
        if (new URL(request.url).pathname === "/lobby" && !this.ctx.storage.kv.get("room")) {
          const { seat, nickname } = await request.clone().json();
          if (seat.confirmed && nickname === "再戦未到着") return new Response(null, { status: 503 });
          if (seat.confirmed && nickname === "再戦保存後") {
            const storage = this.ctx.storage;
            const sync = storage.sync;
            storage.sync = async () => {
              await sync.call(storage);
              throw Error("room save reply lost");
            };
            try { return await super.fetch(request); }
            finally { storage.sync = sync; }
          }
        }
        if (request.headers.get("Upgrade") !== "websocket" || !this.ctx.getWebSockets("B").length)
          return super.fetch(request);
        const storage = this.ctx.storage;
        const lobby = storage.kv.get("room")?.lobby;
        const name = lobby?.members.B?.nickname;
        if (lobby?.status !== "starting" || !["復帰保存障害", "復帰巡回待ち", "復帰期限"].includes(name))
          return super.fetch(request);
        const [seat] = storage.sql.exec("SELECT json_extract(snapshot, '$.clock.connections.B.generation') AS generation FROM current_hand").toArray();
        if (seat?.generation !== 1) return super.fetch(request);
        const sync = storage.sync;
        storage.sync = async () => {
          await sync.call(storage);
          if (name === "復帰保存障害") storage.sync = sync;
          throw Error("sync reply lost");
        };
        try { return await super.fetch(request); }
        finally {
          storage.sync = sync;
          if (name === "復帰期限") {
            const deadline = Date.now() + 1000;
            storage.sql.exec("UPDATE current_hand SET snapshot = json_set(snapshot, '$.clock.connections.A.disconnectedAt', ?) WHERE json_extract(snapshot, '$.clock.connections.A.disconnectedAt') IS NOT NULL", deadline - 60000);
            await storage.setAlarm(deadline);
          }
        }
      }
    }`,
  );
  // 一時DBでだけ、戦績登録の直後に席解放を失敗させる。再送で加算が重なると解放できない。
  appendFileSync(
    join(directory, "worker/accounts/finished.sql"),
    `
    CREATE TRIGGER interrupt_release BEFORE DELETE ON seat_reservations
    WHEN OLD.player_id IN (SELECT player_id FROM players WHERE nickname = '保留')
    BEGIN
      SELECT RAISE(ABORT, 'not ready') WHERE NOT EXISTS (SELECT 1 FROM players WHERE nickname = '復旧');
      SELECT RAISE(ABORT, 'wrong result') WHERE NOT EXISTS (
        SELECT 1 FROM player_stats WHERE player_id = OLD.player_id AND wins = 1 AND losses = 0 AND draws = 0
      );
    END;
    CREATE TRIGGER interrupt_record BEFORE UPDATE ON player_stats
    WHEN NEW.player_id IN (SELECT player_id FROM players WHERE nickname = '未集計')
      AND NOT EXISTS (SELECT 1 FROM players WHERE nickname = '巡回再開')
    BEGIN SELECT RAISE(ABORT, 'not recorded'); END;
    CREATE TRIGGER hold_before_record BEFORE UPDATE ON player_stats
    WHEN NEW.player_id IN (SELECT player_id FROM players WHERE nickname = '申請前')
      AND NOT EXISTS (SELECT 1 FROM players WHERE nickname = '集計許可')
    BEGIN SELECT RAISE(ABORT, 'not recorded'); END;
    CREATE TRIGGER hold_after_record BEFORE INSERT ON finished_notices
    WHEN NEW.player_id IN (SELECT player_id FROM players WHERE nickname = '申請後')
      AND NOT EXISTS (SELECT 1 FROM players WHERE nickname = '解放許可')
    BEGIN SELECT RAISE(ABORT, 'not released'); END;
    CREATE TRIGGER hold_both BEFORE INSERT ON finished_notices
    WHEN NEW.player_id IN (SELECT player_id FROM players WHERE nickname = '双方の申請')
      AND NOT EXISTS (SELECT 1 FROM players WHERE nickname = '双方の解放')
    BEGIN SELECT RAISE(ABORT, 'both pending'); END;
    CREATE TRIGGER check_both BEFORE INSERT ON players WHEN NEW.nickname = '双方の確認'
    BEGIN
      SELECT RAISE(ABORT, 'deletion incomplete') WHERE EXISTS (
        SELECT 1 FROM players WHERE nickname = '双方の申請'
      ) OR EXISTS (SELECT 1 FROM pending_deletions);
    END;
    CREATE TRIGGER check_deletion BEFORE INSERT ON players WHEN NEW.nickname = '削除確認'
    BEGIN
      SELECT RAISE(ABORT, 'not deleted') WHERE EXISTS (
        SELECT 1 FROM players WHERE nickname IN ('申請前', '申請後')
      );
    END;
    CREATE TRIGGER expire_notices AFTER INSERT ON players WHEN NEW.nickname = '通知期限経過'
    BEGIN
      UPDATE finished_notices SET ended_at = 0 WHERE player_id IN
        (SELECT player_id FROM players WHERE nickname = '通知回収');
      SELECT RAISE(ABORT, 'missing notice') WHERE changes() <> 1;
      INSERT INTO invalid_notices (player_id, room_id, ended_at) VALUES (NEW.player_id, 'old', 0);
    END;
    CREATE TRIGGER check_notices BEFORE INSERT ON players WHEN NEW.nickname = '通知回収確認'
    BEGIN
      SELECT RAISE(ABORT, 'expired notice retained') WHERE EXISTS (
        SELECT 1 FROM finished_notices WHERE ended_at = 0
        UNION ALL SELECT 1 FROM invalid_notices WHERE ended_at = 0
      );
    END;
    CREATE TRIGGER orphan_reservation AFTER INSERT ON players WHEN NEW.nickname = '未到着'
    BEGIN
      INSERT INTO seat_reservations (player_id, reservation_id, room_id, seat, expires_at, token_hash, code)
      VALUES (NEW.player_id, 'orphan', 'missing', 'A', 0, randomblob(32), 'orphan');
    END;
    CREATE TRIGGER interrupt_confirmation BEFORE UPDATE OF confirmed ON seat_reservations
    WHEN OLD.player_id IN (SELECT player_id FROM players WHERE nickname = '確定待ち')
      AND NOT EXISTS (SELECT 1 FROM players WHERE nickname = '確定再開')
    BEGIN SELECT RAISE(ABORT, 'confirmation unavailable'); END;
    CREATE TRIGGER check_confirmation BEFORE INSERT ON players WHEN NEW.nickname = '照合確認'
    BEGIN
      SELECT RAISE(ABORT, 'not confirmed') WHERE NOT EXISTS (
        SELECT 1 FROM seat_reservations JOIN players USING(player_id)
        WHERE nickname = '確定待ち' AND confirmed = 1
      );
    END;
    CREATE TRIGGER interrupt_invalid BEFORE INSERT ON invalid_notices
    WHEN NEW.player_id IN (SELECT player_id FROM players WHERE nickname = '無効保留')
      AND NOT EXISTS (SELECT 1 FROM players WHERE nickname = '無効再開')
    BEGIN SELECT RAISE(ABORT, 'invalid release unavailable'); END;
    CREATE TRIGGER interrupt_finish BEFORE INSERT ON finished_notices
    WHEN NEW.player_id IN (SELECT player_id FROM players WHERE nickname = '巡回待ち')
      AND NOT EXISTS (SELECT 1 FROM players WHERE nickname = '巡回再開')
    BEGIN SELECT RAISE(ABORT, 'release unavailable'); END;
    CREATE TRIGGER interrupt_join BEFORE UPDATE OF confirmed ON seat_reservations
    WHEN OLD.player_id IN (SELECT player_id FROM players WHERE nickname = '退出保留')
      AND NOT EXISTS (SELECT 1 FROM players WHERE nickname = '参加再開')
    BEGIN SELECT RAISE(ABORT, 'join unavailable'); END;
    CREATE TRIGGER interrupt_leave BEFORE DELETE ON seat_reservations
    WHEN OLD.player_id IN (SELECT player_id FROM players WHERE nickname = '退出保留')
      AND NOT EXISTS (SELECT 1 FROM players WHERE nickname = '退出再開')
    BEGIN SELECT RAISE(ABORT, 'leave unavailable'); END;
    CREATE TRIGGER delay_departure BEFORE DELETE ON seat_reservations
    WHEN OLD.player_id IN (SELECT player_id FROM players WHERE nickname = '解放前に削除')
      AND NOT EXISTS (SELECT 1 FROM players WHERE nickname = '退出許可')
    BEGIN SELECT RAISE(ABORT, 'departure unavailable'); END;
    CREATE TRIGGER interrupt_login AFTER INSERT ON sessions
    WHEN NEW.player_id IN (SELECT player_id FROM players WHERE nickname = '交代待ち')
      AND EXISTS (SELECT 1 FROM seat_reservations WHERE player_id = NEW.player_id)
      AND NOT EXISTS (SELECT 1 FROM players WHERE nickname = '交代再開')
    BEGIN SELECT RAISE(ABORT, 'login unavailable'); END;
    -- 卓に未到着の予約から復帰させ、30分の待機期限のうち最後の5秒だけを試す。
    CREATE TRIGGER near_expiry AFTER INSERT ON players WHEN NEW.nickname = '待機期限直前'
    BEGIN
      INSERT INTO seat_reservations (room_id, reservation_id, player_id, seat, expires_at, token_hash, code)
      VALUES ('${crypto.randomUUID()}', '${crypto.randomUUID()}', NEW.player_id, 'A',
        CAST(unixepoch('subsec') * 1000 AS INTEGER) + 5000, randomblob(32), '${waitingCode}');
    END;
    CREATE TRIGGER short_session AFTER INSERT ON sessions
    WHEN NEW.player_id IN (SELECT player_id FROM players WHERE nickname = '認証期限直前')
    BEGIN
      UPDATE sessions SET expires_at = CAST(unixepoch('subsec') * 1000 AS INTEGER) + 5000
      WHERE session_id = NEW.session_id;
    END;
    CREATE TRIGGER stale_waiting_time AFTER INSERT ON players WHEN NEW.nickname = '期限経過'
    BEGIN
      UPDATE seat_reservations SET expires_at = 0
      WHERE player_id IN (SELECT player_id FROM players WHERE nickname = '進行中');
    END;
  `,
  );
  appendFileSync(
    join(directory, "worker/accounts/seat-login.sql"),
    `
    CREATE TRIGGER interrupt_login_recovery BEFORE DELETE ON seat_logins
    WHEN OLD.player_id IN (SELECT player_id FROM players WHERE nickname = '交代停止')
      AND NOT EXISTS (SELECT 1 FROM players WHERE nickname = '照合再開')
    BEGIN SELECT RAISE(ABORT, 'reconciliation unavailable'); END;
  `,
  );
  // 予算の切り替えは隔離したDB内だけで行い、製品に設定用APIを作らない。
  appendFileSync(
    join(directory, "worker/accounts/next-hand.sql"),
    `
    CREATE TRIGGER change_budget AFTER INSERT ON players
    WHEN NEW.nickname IN ('一卓分', '予備不足', '一戦分', '次局予備', '制限解除')
    BEGIN
      UPDATE admission_capacity SET budget = CASE WHEN NEW.nickname = '制限解除' THEN NULL
        ELSE json_object('day', unixepoch() / 86400, 'matches', starts + 1,
          'tables', CASE WHEN NEW.nickname = '一卓分' THEN 1 ELSE 10 END,
          'resources', json_array(json_object(
            'remaining', (starts + 1) * 100 + 10 + CASE WHEN NEW.nickname = '次局予備'
              AND next_hand_day = unixepoch() / 86400 THEN next_hands ELSE 0 END,
            'perMatch', 100, 'perResume', 2,
            'perNextHand', CASE WHEN NEW.nickname = '次局予備' THEN 1 ELSE 0 END,
            'reserved', CASE WHEN NEW.nickname = '予備不足' THEN 11 ELSE 10 END))) END
      WHERE id = 1;
      SELECT RAISE(ABORT, 'missing budget') WHERE changes() <> 1;
    END;
    CREATE TRIGGER interrupt_reserve BEFORE UPDATE ON admission_capacity
    WHEN NEW.budget IS OLD.budget AND OLD.budget IS NOT NULL
      AND json_extract(OLD.budget, '$.resources[0].perNextHand') = 1
      AND EXISTS (SELECT 1 FROM players WHERE nickname = '次局集計停止')
    BEGIN SELECT RAISE(ABORT, 'accounting unavailable'); END;
  `,
  );
  execFileSync("./.mise/tasks/db-local", { cwd: directory, stdio: "ignore" });
  server = spawn(
    "./node_modules/.bin/cf",
    ["dev", "--host", "127.0.0.1", "--port", "8787", "--strictPort"],
    {
      cwd: directory,
      detached: true,
      stdio: "ignore",
      env: { ...process.env, CI: "1", DO_NOT_TRACK: "1", CLOUDFLARE_CF_FETCH_ENABLED: "false" },
    },
  );
  for (let retry = 0; retry < 100 && server.exitCode === null; retry++) {
    const response = await fetch(origin, {
      signal: AbortSignal.timeout(1000),
      redirect: "error",
    }).catch(() => null);
    if (response) {
      assert.ok((await response.text()).includes(marker), "port 8787 is busy");
      return;
    }
    await delay(150);
  }
  throw Error("local cf dev failed to start");
});

after(() => {
  for (const ws of sockets) ws.close();
  if (server?.pid && server.exitCode === null) process.kill(-server.pid, "SIGTERM");
  rmSync(directory, { recursive: true, force: true });
});

function request(path, body, cookie, base) {
  return fetch(`${base}/api/${path}`, {
    method: "POST",
    redirect: "error",
    headers: {
      Origin: base,
      "Content-Type": "application/json",
      "X-Chinitsu": "1",
      Cookie: cookie,
    },
    body: JSON.stringify(body),
  });
}

async function post(path, body, cookie = "", status = 200, base = origin) {
  const response = await request(path, body, cookie, base);
  assert.equal(response.status, status, `${body.type}: HTTP ${response.status}`);
  return response;
}

const local = "http://localhost:8787";
const session = (body, cookie = "", status = 200) => post("session", body, cookie, status, local);
const pass = (body, cookie = "", status = 200) => post("passkey", body, cookie, status, local);
const pair = (response) => response.headers.get("Set-Cookie").split(";", 1)[0];

test("T10 両席が接続して準備中でも元の待機期限で失効し、戦績を付けずに席を解放する", async () => {
  const visitor = await guest("相手");
  const host = await guest("待機期限直前");
  const { room, stored } = await trackTable(() => host.call("refresh"));
  const { roomId, expiresAt } = room;
  const invite = { code: waitingCode };
  const { room: joined } = await visitor.call("join", { roomId, invite });
  assert.equal(joined.expiresAt, expiresAt);
  const { revision } = joined;
  const a = host.connect(roomId);
  const b = visitor.connect(roomId);
  const [left, right] = await Promise.all([a.next("lobby"), b.next("lobby")]);
  await host.call("ready", { roomId, revision, connectionId: left.connectionId });
  for (const socket of [a, b]) {
    const { room } = await socket.next("lobby");
    assert.ok(room.ready.A && !room.ready.B);
    assert.equal(room.expiresAt, expiresAt);
  }
  const remaining = expiresAt - Date.now();
  assert.ok(remaining > 0 && remaining <= 5000);
  // 更新要求で失効させず、両席でAlarmによる通知を待つ。
  await Promise.all(
    [a, b].map(async (socket) => {
      const expired = await socket.next("lobby", remaining + 4000);
      assert.ok(Date.now() >= expiresAt);
      assert.equal(expired.room.status, "expired");
      assert.equal(expired.room.expiresAt, expiresAt);
    }),
  );
  await visitor.call("ready", { roomId, revision, connectionId: right.connectionId }, 409);
  await visitor.call("preview", { invite }, 404);
  for (const client of [host, visitor]) {
    assert.ok((await client.call("refresh")).room === null);
    assert.equal((await client.statistics()).overall.scoredGames, 0);
  }
  assert.deepEqual(stored(), { room: 0, hand: 0 });
});

test("T22 デスマッチの再局で他卓の受付を見直し、集計障害中も再配牌・精算する", async () => {
  const { a, b, active, initial, visitor } = await start();
  async function replay(snapshot) {
    const tiles = snapshot.board.hand.concealed;
    const ids = [tiles[0], tiles[1], tiles[2], tiles.at(-1)].map((tile) => tile.id);
    active.send(command(snapshot, "closedKan", ids));
    const settled = await frames(a, b);
    assert.equal(settled.A.board.status, "chombo");
    a.send(command(settled.A, "nextHand"));
    const waiting = await frames(a, b);
    b.send(command(waiting.B, "nextHand"));
    const next = await frames(a, b);
    assert.notEqual(next.A.handId, snapshot.handId);
    return next[snapshot.board.dealer];
  }
  const other = await guest("別卓");
  await guest("次局予備");
  try {
    const { room } = await other.call("create");
    const { roomId, revision } = room;
    const { connectionId } = await other.connect(roomId).next("lobby");
    await other.call("leave", { roomId, revision, connectionId });
    // 非同期更新の完了だけを隔離したD1で確認し、受付可否は公開APIで試す。
    using db = localAccounts();
    const count = db.prepare(`SELECT CASE WHEN next_hand_day = unixepoch() / 86400
      THEN next_hands ELSE 0 END AS n FROM admission_capacity`);
    const before = count.get().n;
    const second = await replay(initial.snapshot);
    for (let i = 0; i < 100 && count.get().n === before; i++) await delay(10);
    assert.equal(count.get().n, before + 1);
    assert.deepEqual(await other.call("create", {}, 503), { error: "capacity" });
    assert.equal((await other.call("refresh")).room, null);
    await guest("次局集計停止");
    const { matchId, handId, version } = await replay(second);
    a.send({ type: "surrender", matchId, handId, version });
    await Promise.all([a.next("ended"), b.next("ended")]);
    assert.equal((await visitor.statistics()).overall.wins, 1);
    assert.equal(count.get().n, before + 1);
  } finally {
    await guest("制限解除");
  }
});

test("T22 模擬残量で作成・開始を止め、準備の再試行と進行卓の復帰・精算を認める", async () => {
  const host = await guest("部屋主");
  const visitor = await guest("参加者");
  const other = await guest("別卓");
  await guest("一卓分");
  try {
    const { room, invitation, stored } = await trackTable(() => host.call("create"));
    const { roomId } = room;
    assert.deepEqual(await other.call("create", {}, 503), { error: "capacity" });
    assert.equal((await other.call("refresh")).room, null);
    const joined = await visitor.call("join", { roomId, invite: { code: invitation.code } });
    const { revision } = joined.room;
    const a = host.connect(roomId);
    const b = visitor.connect(roomId);
    const [left, right] = await Promise.all([a.next("lobby"), b.next("lobby")]);
    await host.call("ready", { roomId, revision, connectionId: left.connectionId });
    await Promise.all([a.next("lobby"), b.next("lobby")]);
    await guest("予備不足");
    assert.deepEqual(await other.call("create", {}, 503), { error: "capacity" });
    const ready = { roomId, revision, connectionId: right.connectionId };
    assert.deepEqual(await visitor.call("ready", ready, 503), { error: "capacity" });
    await scheduled();
    const waiting = (await visitor.call("refresh")).room;
    assert.equal(waiting.status, "waiting");
    assert.deepEqual(waiting.ready, { A: true, B: false });
    assert.deepEqual(stored(), { room: 1, hand: 0 });

    await guest("一戦分");
    await visitor.call("ready", ready);
    const { A } = await frames(a, b);
    assert.deepEqual(await other.call("create", {}, 503), { error: "capacity" });
    const resumed = host.connect(roomId);
    const { snapshot } = await resumed.next("snapshot");
    assert.equal(snapshot.decision.receiptId, A.decision.receiptId);
    const { matchId, handId, version } = snapshot;
    resumed.send({ type: "surrender", matchId, handId, version });
    await Promise.all([resumed.next("ended"), b.next("ended")]);
    assert.equal((await visitor.statistics()).overall.wins, 1);
    assert.equal((await host.call("refresh")).room, null);
    assert.deepEqual(await other.call("create", {}, 503), { error: "capacity" });
  } finally {
    await guest("制限解除");
  }
});

test("T13/T21 パスキーの登録・復帰・切替と中断、本人確認失敗、再送、失効を実通信で検査する", async () => {
  const resume = { type: "resume" };
  const issued = await session({ type: "guest", nickname: "登録" }, "", 201);
  const original = await issued.json();
  const register = { type: "register", sessionId: original.sessionId };
  const options = await (await pass(register, pair(issued))).json();
  assert.equal(options.rp.id, "localhost");
  assert.equal(options.authenticatorSelection.residentKey, "required");
  assert.equal(options.authenticatorSelection.userVerification, "required");
  await pass(register, pair(issued), 429);
  assert.deepEqual(await (await session(resume, pair(issued))).json(), original);
  const key = device(options.user.id);
  const proof = {
    ...register,
    challenge: options.challenge,
    response: key.create(options.challenge),
  };
  const registered = await pass(proof, pair(issued));
  const account = await registered.json();
  assert.equal(account.registered, true);
  assert.equal(account.generation, original.generation + 1);
  assert.equal(account.nickname, original.nickname);
  assert.ok(!("playerId" in account) && !("userHandle" in account));
  await pass(proof, pair(issued), 401);
  await session(resume, pair(issued), 401);
  await pass(register, pair(registered), 401);
  await pass({ ...register, sessionId: account.sessionId }, pair(registered), 409);

  const login = { type: "login", sessionId: null };
  for (const invalid of [
    { origin: "https://other.example" },
    { rp: "other.example" },
    { verified: false },
  ]) {
    const start = await pass(login);
    const { challenge } = await start.json();
    const attempt = { ...login, challenge, response: key.get(challenge, invalid) };
    const rejected = await pass(attempt, pair(start), 400);
    assert.equal(rejected.headers.has("Set-Cookie"), false);
    await pass({ ...attempt, response: key.get(challenge) }, pair(start), 400);
  }
  assert.deepEqual(await (await session(resume, pair(registered))).json(), account);
  const fresh = await pass(login);
  const { challenge } = await fresh.json();
  const proof2 = { ...login, challenge, response: key.get(challenge) };
  await pass(proof2, "", 400);
  const restored = await pass(proof2, pair(fresh));
  await pass(proof2, pair(fresh), 400);
  await session(resume, pair(registered), 401);
  assert.equal((await restored.json()).generation, account.generation + 1);

  for (const valid of [false, true]) {
    const other = await session({ type: "guest", nickname: "切替元" }, "", 201);
    const source = await other.json();
    const start = { type: "login", sessionId: source.sessionId };
    const { challenge } = await (await pass(start, pair(other))).json();
    const response = key.get(challenge);
    if (!valid) response.response.signature = "invalid";
    const result = await pass({ ...start, challenge, response }, pair(other), valid ? 200 : 400);
    if (!valid) {
      assert.deepEqual(await (await session(resume, pair(other))).json(), source);
      await session(resume, pair(restored));
    } else {
      await session(resume, pair(other), 401);
      await session(resume, pair(restored), 401);
      const current = await (await session(resume, pair(result))).json();
      assert.deepEqual(current, await result.json());
      assert.equal(current.nickname, account.nickname);
      const actor = client(pair(result), current.sessionId, local);
      const { room } = await actor.call("create");
      await pass({ type: "login", sessionId: current.sessionId }, pair(result), 409);
      const ws = actor.connect(room.roomId);
      const { connectionId } = await ws.next("lobby");
      await actor.call("leave", { roomId: room.roomId, revision: room.revision, connectionId });
      ws.close();
    }
  }
});

async function passkeyPlayer(nickname) {
  const issued = await session({ type: "guest", nickname }, "", 201);
  const register = { type: "register", sessionId: (await issued.json()).sessionId };
  const { challenge, user } = await (await pass(register, pair(issued))).json();
  const key = device(user.id);
  const result = await pass(
    { ...register, challenge, response: key.create(challenge) },
    pair(issued),
  );
  async function player(response) {
    return client(pair(response), (await response.json()).sessionId, local);
  }
  async function login(status = 200, source) {
    const start = { type: "login", sessionId: source ? (await source.json()).sessionId : null };
    const request = await pass(start, source && pair(source));
    const { challenge } = await request.json();
    const proof = { ...start, challenge, response: key.get(challenge) };
    const response = await pass(proof, pair(source ?? request), status);
    if (status === 200) return player(response);
    assert.equal(response.headers.has("Set-Cookie"), false);
  }
  return { original: await player(result), login, key, cookie: pair(result) };
}

test("T13/T21 ゲストの退会は本人の再確認と未着席が必要で、旧要求は別の本人に作用しない", async () => {
  const issued = await post("session", { type: "guest", nickname: "退会" }, "", 201);
  const cookie = pair(issued);
  const { sessionId } = await issued.json();
  const actor = client(cookie, sessionId, origin);
  const remove = { type: "deleteAccount", sessionId, confirmed: true };
  await post("session", { ...remove, confirmed: false }, cookie, 400);
  await post("session", remove, "", 401);
  const { room } = await actor.call("create");
  await post("session", remove, cookie, 409);
  const ws = actor.connect(room.roomId);
  const { connectionId } = await ws.next("lobby");
  await actor.call("leave", { roomId: room.roomId, revision: room.revision, connectionId });
  ws.close();
  const deleted = await post("session", remove, cookie);
  assert.equal(deleted.headers.has("Set-Cookie"), false);
  assert.deepEqual(await deleted.json(), { deleted: true });
  await actor.session("resume", {}, 401);
  await actor.statistics({}, 401);
  const fresh = await post("session", { type: "guest", nickname: "退会" }, cookie, 201);
  await post("session", remove, pair(fresh), 401);
  await post("session", { type: "resume" }, pair(fresh));
});

test("T13/T21 登録済みの退会は本人の専用再認証が必要で、相手の戦績は残る", async () => {
  const { original, key, cookie, login } = await passkeyPlayer("退会");
  const remove = { type: "deleteAccount", sessionId: original.sessionId };
  await session({ ...remove, confirmed: true }, cookie, 409);
  const { a, b, initial, host } = await start("退会", "east", original);
  await pass(remove, cookie, 409);
  const { matchId, handId, version } = initial.snapshot;
  a.send({ type: "surrender", matchId, handId, version });
  await Promise.all([a.next("ended"), b.next("ended")]);
  assert.equal((await original.statistics()).overall.wins, 1);
  const before = await host.statistics();
  assert.equal(before.overall.losses, 1);
  const { challenge, allowCredentials } = await (await pass(remove, cookie)).json();
  assert.equal(allowCredentials.length, 1);
  const proof = { ...remove, challenge, response: key.get(challenge) };
  await pass({ ...proof, type: "add" }, cookie, 400);
  await pass({ ...proof, type: "login" }, cookie, 400);
  const result = await pass(proof, cookie);
  assert.equal(result.headers.has("Set-Cookie"), false);
  assert.deepEqual(await result.json(), { deleted: true });
  await pass(proof, cookie, 401);
  await original.session("resume", {}, 401);
  await original.statistics({}, 401);
  await login(400);
  assert.deepEqual(await host.statistics(), before);
});

test("T21 退会用の再認証で他人の鍵を拒否し、失敗したチャレンジを再利用させない", async () => {
  const { original, key, cookie } = await passkeyPlayer("本人");
  const other = await passkeyPlayer("別人");
  const remove = { type: "deleteAccount", sessionId: original.sessionId };
  const { challenge } = await (await pass(remove, cookie)).json();
  await pass({ ...remove, challenge, response: other.key.get(challenge) }, cookie, 400);
  await pass({ ...remove, challenge, response: key.get(challenge) }, cookie, 400);
  await original.session("resume");
  await other.original.session("resume");
});

test("T13/T21 既存鍵で認証して予備鍵を追加し、残す鍵でのみ削除できる", async () => {
  const { original, key, cookie, login } = await passkeyPlayer("予備");
  const list = { type: "list", sessionId: original.sessionId };
  await pass(list, "", 401);
  await pass({ ...list, playerId: "other" }, cookie, 400);
  assert.deepEqual(await (await pass(list, cookie)).json(), { slots: [1] });
  await pass({ ...list, type: "remove", slot: 1 }, cookie, 409);
  const add = { ...list, type: "add" };
  const { challenge, allowCredentials } = await (await pass(add, cookie)).json();
  assert.equal(allowCredentials.length, 1);
  const proof = { ...add, challenge, response: key.get(challenge) };
  await pass({ ...proof, type: "login" }, cookie, 400);
  await pass({ ...proof, type: "deleteAccount" }, cookie, 400);
  await pass({ ...proof, type: "finishAdd" }, cookie, 400);
  const authorized = await pass(proof, cookie);
  const { session: second, options } = await authorized.json();
  assert.ok(second.registered && second.sessionId !== original.sessionId);
  assert.equal(options.excludeCredentials.length, 1);
  assert.ok(options.user.id === proof.response.response.userHandle);
  await pass(list, cookie, 401);
  await pass(proof, pair(authorized), 401);
  const spare = device(options.user.id);
  const register = {
    type: "finishAdd",
    sessionId: second.sessionId,
    challenge: options.challenge,
    response: spare.create(options.challenge),
  };
  const added = await pass(register, pair(authorized));
  await pass(register, pair(authorized), 401);
  const third = await added.json();
  const current = pair(added);
  assert.ok(third.registered && third.sessionId !== second.sessionId);
  const keys = await (await pass({ type: "list", sessionId: third.sessionId }, current)).json();
  assert.equal(keys.slots.length, 2);
  assert.equal(keys.slots[0], 1);
  const remove = { type: "remove", sessionId: third.sessionId, slot: 1 };
  const request = await (await pass(remove, current)).json();
  assert.equal(request.allowCredentials.length, 1);
  const signed = spare.get(request.challenge);
  assert.ok(request.allowCredentials[0].id === signed.id);
  const deletion = { ...remove, challenge: request.challenge, response: signed };
  await pass({ ...deletion, slot: keys.slots[1] }, current, 400);
  // allowCredentials で特定された鍵の場合、認証器から userHandle が返らないことがある。
  signed.response.userHandle = null;
  const removed = await pass(deletion, current);
  const fourth = await removed.json();
  await pass(deletion, current, 401);
  await pass(
    { type: "remove", sessionId: fourth.sessionId, slot: keys.slots[1] },
    pair(removed),
    409,
  );
  await login(400);
  const fresh = await pass({ type: "login", sessionId: null });
  const last = await fresh.json();
  const restored = await pass(
    {
      type: "login",
      sessionId: null,
      challenge: last.challenge,
      response: spare.get(last.challenge),
    },
    pair(fresh),
  );
  assert.equal((await restored.json()).nickname, "予備");
});

test("T21 追加用の登録に失敗したら同じチャレンジを再利用できず既存鍵は残る", async () => {
  const { original, key, cookie } = await passkeyPlayer("中断");
  const add = { type: "add", sessionId: original.sessionId };
  const { challenge } = await (await pass(add, cookie)).json();
  const verified = await pass({ ...add, challenge, response: key.get(challenge) }, cookie);
  const {
    session: { sessionId },
    options,
  } = await verified.json();
  const spare = device(options.user.id);
  const proof = { type: "finishAdd", sessionId, challenge: options.challenge };
  await pass({ ...proof, response: spare.create(challenge) }, pair(verified), 400);
  await pass({ ...proof, response: spare.create(options.challenge) }, pair(verified), 400);
  const keys = await pass({ type: "list", sessionId }, pair(verified));
  assert.deepEqual(await keys.json(), { slots: [1] });
});

test("T21 別人の鍵や再利用した認証応答では追加用の登録を始められない", async () => {
  const { original, key, cookie } = await passkeyPlayer("本人");
  const other = await passkeyPlayer("別人");
  const add = { type: "add", sessionId: original.sessionId };
  const { challenge } = await (await pass(add, cookie)).json();
  await pass({ ...add, challenge, response: other.key.get(challenge) }, cookie, 400);
  await pass({ ...add, challenge, response: key.get(challenge) }, cookie, 400);
  const { room } = await original.call("create");
  await pass({ ...add, type: "list" }, cookie, 409);
  await pass(add, cookie, 409);
  const ws = original.connect(room.roomId);
  const { connectionId } = await ws.next("lobby");
  await original.call("leave", { roomId: room.roomId, revision: room.revision, connectionId });
  ws.close();
});

test("T13/T21 パスキー交代の保存失敗時は旧端末の席を保ち、再認証でのみ交代する", async () => {
  const { original, login } = await passkeyPlayer("交代待ち");
  const { room } = await original.call("create");
  const { roomId, revision } = room;
  const old = original.connect(roomId);
  const { connectionId } = await old.next("lobby");
  await login(503);
  await scheduled();
  await original.call("ready", { roomId, revision, connectionId });
  assert.equal((await old.next("lobby")).room.ready.A, true);
  await guest("交代再開");
  const next = await login();
  await old.next("replaced");
  const ws = next.connect(roomId);
  const resumed = await ws.next("lobby");
  assert.equal(resumed.room.ready.A, true);
  await next.call("leave", { roomId, revision, connectionId: resumed.connectionId });
  ws.close();
});

test("T17/T22 交代の確定と照合が止まったら操作を通さず、巡回で元の受付と期限を再送する", async () => {
  const { original, login } = await passkeyPlayer("交代停止");
  const { a, b, active, initial } = await start("交代停止", undefined, original);
  const { matchId, handId, version } = initial.snapshot;
  const surrender = { type: "surrender", matchId, handId, version };
  await login(503);
  active.send(surrender);
  await active.next("rejected");
  await guest("照合再開");
  await scheduled();
  const resumed = await frames(a, b);
  assert.ok(
    JSON.stringify(resumed[initial.snapshot.board.seat]) === JSON.stringify(initial.snapshot),
  );
  active.send(surrender);
  assert.equal((await a.next("ended")).result.kind, "surrender");
  assert.equal((await b.next("ended")).result.kind, "surrender");
});

test("T13/T17/T21 パスキーで待機・対戦中の同じ席へ戻り、旧権限を失効して受付と期限を保つ", async () => {
  const { original, login } = await passkeyPlayer("復帰");
  const { room, invitation } = await original.call("create");
  const { roomId } = room;
  const old = original.connect(roomId);
  const first = await old.next("lobby");
  const source = await session({ type: "guest", nickname: "切替前" }, "", 201);
  const host = await login(200, source);
  await old.next("replaced");
  await session({ type: "resume" }, pair(source), 401);
  await original.call(
    "leave",
    { roomId, revision: room.revision, connectionId: first.connectionId },
    401,
  );
  const waiting = await host.call("refresh");
  assert.deepEqual(waiting.room, room);
  assert.ok(waiting.invitation?.code === invitation.code);
  assert.deepEqual(Object.keys(waiting.invitation), ["code"]);
  const visitor = await guest("相手");
  const joined = await visitor.call("join", { roomId, invite: waiting.invitation });
  assert.ok(!("invitation" in (await visitor.call("refresh"))));
  const revision = joined.room.revision;
  const a = host.connect(roomId);
  const b = visitor.connect(roomId);
  const left = await a.next("lobby");
  const right = await b.next("lobby");
  assert.equal(left.generation, first.generation + 1);
  await host.call("ready", { roomId, revision, connectionId: left.connectionId });
  await Promise.all([a.next("lobby"), b.next("lobby")]);
  await visitor.call("ready", { roomId, revision, connectionId: right.connectionId });
  const before = await a.next("snapshot");
  await b.next("snapshot");
  const current = await login();
  await a.next("replaced");
  await host.session("resume", {}, 401);
  await host.call("refresh", {}, 401);
  await host.connect(roomId, before.generation).refused();
  await host.connect(roomId).refused();
  const playing = await current.call("refresh");
  assert.equal(playing.room.roomId, roomId);
  assert.ok(!("invitation" in playing));
  const resumed = current.connect(roomId);
  const after = await resumed.next("snapshot");
  assert.equal(after.generation, before.generation + 1);
  assert.ok(JSON.stringify(after.snapshot) === JSON.stringify(before.snapshot));
  const { matchId, handId, version } = after.snapshot;
  resumed.send({ type: "surrender", matchId, handId, version });
  const { result } = await resumed.next("ended");
  assert.equal(result.kind, "surrender");
  assert.equal(result.loser, "A");
  assert.deepEqual((await b.next("ended")).result, result);
});

async function guest(nickname) {
  const registered = await post("session", { type: "guest", nickname }, "", 201);
  const cookie = registered.headers.get("Set-Cookie").split(";", 1)[0];
  const { sessionId } = await registered.json();
  return client(cookie, sessionId, origin);
}

function client(cookie, sessionId, base) {
  const call = async (type, fields = {}, status = 200) =>
    (await post("room", { type, sessionId, ...fields }, cookie, status, base)).json();
  function connect(roomId, previous = null) {
    const ws = new WebSocket(`${base.replace("http:", "ws:")}/api/socket`, {
      headers: { Origin: base, Cookie: cookie },
      protocols: [
        "chinitsu-v1",
        `s.${sessionId}`,
        `r.${roomId}`,
        previous === null ? "open" : previous === 0 ? "first" : `g.${previous}`,
      ],
    });
    sockets.add(ws);
    const messages = [];
    let wake;
    ws.onmessage = (event) => {
      messages.push(JSON.parse(event.data));
      wake?.();
    };
    ws.onclose = () => {
      sockets.delete(ws);
      wake?.();
    };
    async function next(type, timeout = 4000) {
      while (!messages.length) {
        if (ws.readyState === WebSocket.CLOSED) throw Error(`closed before ${type}`);
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(Error(`missing ${type}`)), timeout);
          wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      }
      const msg = messages.shift();
      if (msg.type !== type) {
        const known = ["lobby", "snapshot", "held", "replaced", "rejected", "pending", "ended"];
        assert.fail(`expected ${type}, got ${known.includes(msg.type) ? msg.type : "unknown"}`);
      }
      return msg;
    }
    function refused() {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(Error("socket not refused")), 4000);
        ws.onopen = () => {
          clearTimeout(timer);
          reject(Error("unexpected socket"));
        };
        ws.onerror = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
    return {
      next,
      refused,
      close: () => ws.close(),
      send: (input) => ws.send(JSON.stringify(input)),
    };
  }
  async function statistics(fields = {}, status = 200) {
    const response = await post("statistics", { sessionId, ...fields }, cookie, status, base);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    return response.json();
  }
  async function session(type, fields = {}, status = 200) {
    const body = type === "resume" ? { type } : { type, sessionId, nicknameVersion: 0, ...fields };
    const response = await post("session", body, cookie, status, base);
    assert.equal(response.headers.has("Set-Cookie"), false);
    return response.json();
  }
  // 競合する2要求の成否は、両方の応答が揃ってから組で検査する。
  async function roomStatus(type, fields) {
    const response = await request("room", { type, sessionId, ...fields }, cookie, base);
    await response.body?.cancel();
    return response.status;
  }
  return { call, connect, statistics, session, sessionId, roomStatus };
}

async function start(visitorName = "西", mode, visitor, host) {
  const A = host?.actor ?? (await guest("東")),
    B = visitor ?? (await guest(visitorName));
  const { room, invitation } = await A.call("create", { mode });
  const roomId = room.roomId;
  const { preview } = await B.call("preview", { invite: { token: invitation.token } });
  assert.equal(preview.roomId, roomId);
  assert.equal(room.mode, mode ?? "deathmatch");
  assert.equal(preview.mode, room.mode);
  assert.equal((await B.call("refresh")).room, null);
  const joined = await B.call("join", { roomId, invite: { code: invitation.code } });
  const revision = joined.room.revision;
  assert.equal(joined.room.seat, "B");
  assert.equal(joined.room.names.A, host?.nickname ?? "東");
  const a = A.connect(roomId),
    b = B.connect(roomId);
  const [leftLobby, rightLobby] = await Promise.all([a.next("lobby"), b.next("lobby")]);
  await A.call("ready", { roomId, revision, connectionId: leftLobby.connectionId });
  await Promise.all([a.next("lobby"), b.next("lobby")]);
  await B.call("ready", { roomId, revision, connectionId: rightLobby.connectionId });
  const [left, right] = await Promise.all([a.next("snapshot"), b.next("snapshot")]);
  assert.equal(left.snapshot.board.seat, "A");
  assert.equal(right.snapshot.board.seat, "B");
  assert.equal(left.snapshot.decision.receiptId, right.snapshot.decision.receiptId);
  assertPrivate(left, right);
  assertPrivate(right, left);
  const dealer = left.snapshot.board.dealer;
  for (const { snapshot } of [left, right]) {
    assert.equal(snapshot.mode, room.mode);
    assert.equal(snapshot.handNumber, 1);
    assert.deepEqual(snapshot.reserveMs, { A: 40000, B: 40000 });
    assert.equal(snapshot.board.players.A.points, 100000);
    assert.equal(snapshot.board.players.B.points, 100000);
  }
  return {
    roomId,
    host: A,
    visitor: B,
    a,
    b,
    actor: dealer === "A" ? A : B,
    active: dealer === "A" ? a : b,
    other: dealer === "A" ? b : a,
    initial: dealer === "A" ? left : right,
    opponent: dealer === "A" ? right : left,
  };
}

function assertPrivate(owner, peer) {
  const { hand } = owner.snapshot.board;
  const message = JSON.stringify(peer);
  for (const tile of [...hand.concealed, hand.drawn]) {
    if (tile) assert.ok(!message.includes(tile.id), "相手に実牌IDを送信");
  }
  const id = owner.snapshot.lastOperationId;
  if (id) assert.ok(!message.includes(id), "相手に操作IDを送信");
}

function command({ matchId, handId, version, decision }, type, tileIds = []) {
  return {
    matchId,
    handId,
    version,
    receiptId: decision.receiptId,
    operationId: crypto.randomUUID(),
    action: { type },
    tileIds,
  };
}

async function frames(a, b) {
  const [left, right] = await Promise.all([a.next("snapshot"), b.next("snapshot")]);
  assert.equal(left.snapshot.handId, right.snapshot.handId);
  assert.equal(left.snapshot.decision?.receiptId, right.snapshot.decision?.receiptId);
  return { A: left.snapshot, B: right.snapshot };
}

// cf dev の一時領域だけを読み、公開APIに卓の内部状態を返す経路を設けない。
async function trackTable(create) {
  const files = () => globSync(".cloudflare/state/v3/do/*GameTable/*.sqlite", { cwd: directory });
  const previous = new Set(files());
  const result = await create();
  const added = files().filter((file) => !previous.has(file));
  assert.equal(added.length, 1);
  function stored() {
    using db = new DatabaseSync(join(directory, added[0]), { readOnly: true });
    function count(table) {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = ?").get(table)) return 0;
      return db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
    }
    return { room: count("_cf_KV"), hand: count("current_hand") };
  }
  function absentA() {
    using db = new DatabaseSync(join(directory, added[0]), { readOnly: true });
    return (
      db
        .prepare(
          "SELECT json_extract(snapshot, '$.clock.connections.A.disconnectedAt') IS NOT NULL AS absent FROM current_hand",
        )
        .get()?.absent === 1
    );
  }
  return { ...result, stored, absentA };
}

async function scheduled(expected = "ok") {
  const response = await fetch(`${origin}/cdn-cgi/local/scheduled?format=json`, {
    redirect: "error",
  });
  assert.equal(response.status, expected === "ok" ? 200 : 500);
  assert.equal((await response.json()).outcome, expected);
}

function localAccounts() {
  const files = globSync(".cloudflare/state/v3/d1/*/*.sqlite", { cwd: directory });
  const file = files.find((path) => {
    using db = new DatabaseSync(join(directory, path), { readOnly: true });
    return db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'admission_capacity'").get();
  });
  return new DatabaseSync(join(directory, file), { readOnly: true });
}

async function finishedPair(mode, name = "西", player) {
  const { roomId, host, visitor, a, b, initial } = await start(name, mode, player);
  const { matchId, handId, version } = initial.snapshot;
  const surrender = { type: "surrender", matchId, handId, version };
  a.send(surrender);
  await Promise.all([a.next("ended"), b.next("ended")]);
  const rematch = (actor, choice, status = 200) =>
    actor.call("rematch", { roomId, choice }, status);
  return { roomId, host, visitor, rematch, surrender };
}

for (const mode of ["deathmatch", "east", "half"]) {
  test(`T10/T17 ${mode} 招待なしの再戦は同じ2人で初局から始まり、前の降参は無効`, async () => {
    const { roomId, host, visitor, rematch, surrender } = await finishedPair(mode);
    const prior = await visitor.call("refresh");
    assert.equal(prior.finished.roomId, roomId);
    const open = await rematch(visitor, "status");
    assert.equal(open.rematch.status, "open");
    assert.equal(open.rematch.mode, mode);
    assert.ok(
      open.rematch.expiresAt > open.serverNow && open.rematch.expiresAt <= open.serverNow + 60_000,
    );
    assert.equal((await rematch(host, "accept")).rematch.status, "waiting");
    assert.equal((await rematch(visitor, "status")).rematch.status, "offered");
    const right = await rematch(visitor, "accept");
    const left = await rematch(host, "status");
    const next = right.room.roomId;
    assert.notEqual(next, roomId);
    for (const [data, seat] of [
      [left, "A"],
      [right, "B"],
    ]) {
      assert.deepEqual(data.rematch, { status: "started", roomId: next });
      assert.equal(data.room.roomId, next);
      assert.equal(data.room.seat, seat);
      assert.equal(data.room.status, "starting");
      assert.deepEqual(data.room.ready, { A: true, B: true });
      assert.deepEqual(data.room.names, { A: "東", B: "西" });
      assert.ok(!("invitation" in data));
    }
    assert.equal((await rematch(visitor, "accept")).room.roomId, next);
    const a = host.connect(next, 0),
      b = visitor.connect(next, 0);
    const [first, second] = await Promise.all([a.next("snapshot"), b.next("snapshot")]);
    assertPrivate(first, second);
    assertPrivate(second, first);
    assert.equal(first.snapshot.matchId, second.snapshot.matchId);
    assert.equal(first.snapshot.handId, second.snapshot.handId);
    await host.connect(next, 0).next("replaced");
    for (const { snapshot } of [first, second]) {
      assert.notEqual(snapshot.matchId, surrender.matchId);
      assert.notEqual(snapshot.handId, surrender.handId);
      assert.equal(snapshot.mode, mode);
      assert.equal(snapshot.handNumber, 1);
      assert.equal(snapshot.board.players.A.points, 100000);
      assert.equal(snapshot.board.players.B.points, 100000);
      assert.deepEqual(snapshot.reserveMs, { A: 40000, B: 40000 });
      assert.equal(snapshot.decision.deadline - snapshot.decision.openedAt, 60_000);
    }
    a.send(surrender);
    await a.next("rejected");
    assert.ok(isDeepStrictEqual((await a.next("snapshot")).snapshot, first.snapshot));
    const { matchId, handId, version } = second.snapshot;
    b.send({ type: "surrender", matchId, handId, version });
    await Promise.all([a.next("ended"), b.next("ended")]);
    for (const actor of [host, visitor]) {
      assert.equal((await rematch(actor, "accept")).rematch.status, "closed");
      const stats = (await actor.statistics())[mode];
      assert.equal(stats.wins, 1);
      assert.equal(stats.losses, 1);
    }
  });
}

test("T10/T22 再戦の枠不足は予約せず、辞退後の同意は無効", async () => {
  const { host, visitor, rematch } = await finishedPair("east");
  await rematch(host, "accept");
  await guest("予備不足");
  try {
    assert.equal((await rematch(visitor, "accept")).rematch.status, "capacity");
    for (const player of [host, visitor]) assert.equal((await player.call("refresh")).room, null);
    assert.equal((await rematch(host, "decline")).rematch.status, "closed");
  } finally {
    await guest("制限解除");
  }
  assert.equal((await rematch(visitor, "accept")).rematch.status, "closed");
});

test("T10/T17 再戦の卓に未到着でもパスキーで同じ席に戻り、旧端末の同意と辞退を拒否する", async () => {
  const { original, login } = await passkeyPlayer("再戦未到着");
  const { host, rematch } = await finishedPair("east", "再戦未到着", original);
  await rematch(host, "accept");
  await rematch(original, "accept", 503);
  const current = await login();
  await rematch(original, "decline", 401);
  await rematch(original, "accept", 401);
  const { room } = await rematch(current, "status");
  assert.equal(room.status, "starting");
  assert.equal(room.seat, "B");
  const a = host.connect(room.roomId),
    b = current.connect(room.roomId);
  const { B } = await frames(a, b);
  const { matchId, handId, version } = B;
  b.send({ type: "surrender", matchId, handId, version });
  await Promise.all([a.next("ended"), b.next("ended")]);
  assert.equal((await current.statistics()).overall.losses, 1);
});

for (const fault of ["再戦未到着", "再戦保存後"]) {
  test(`T22 ${fault}の障害は独立巡回が開始枠を取り直さず復旧する`, async () => {
    const { host, visitor, rematch } = await finishedPair("half", fault);
    using db = localAccounts();
    const starts = db.prepare("SELECT day, starts FROM admission_capacity");
    const before = starts.get();
    await rematch(host, "accept");
    await rematch(visitor, "accept", 503);
    const admitted = starts.get();
    assert.equal(admitted.starts, before.day === admitted.day ? before.starts + 1 : 1);
    await guest("予備不足");
    try {
      for (let i = 0; i < 4; i++) await scheduled();
      assert.deepEqual(starts.get(), admitted);
      const { roomId } = db
        .prepare(`SELECT room_id AS roomId FROM seat_reservations
        JOIN players USING (player_id) WHERE nickname = ? AND rematch_of IS NOT NULL`)
        .get(fault);
      // refreshを先に送ると、巡回が何もしなくても開始できてしまう。
      const a = host.connect(roomId),
        b = visitor.connect(roomId);
      const { A, B } = await frames(a, b);
      assert.equal(A.matchId, B.matchId);
      assert.equal(A.mode, "half");
      assert.equal((await rematch(host, "accept")).room.roomId, roomId);
      const { matchId, handId, version } = A;
      a.send({ type: "surrender", matchId, handId, version });
      await Promise.all([a.next("ended"), b.next("ended")]);
      assert.equal((await host.statistics()).overall.losses, 2);
    } finally {
      await guest("制限解除");
    }
  });
}

test("T20/T22 定期照合で期限切れの終了通知だけを削除し、両者の戦績を残す", async () => {
  const { host, visitor, a, b, initial } = await start("通知回収");
  const { matchId, handId, version } = initial.snapshot;
  a.send({ type: "surrender", matchId, handId, version });
  await Promise.all([a.next("ended"), b.next("ended")]);
  await guest("通知期限経過");
  await scheduled();
  await guest("通知回収確認");
  assert.equal((await host.statistics()).overall.losses, 1);
  assert.equal((await visitor.statistics()).overall.wins, 1);
});

test("T13/T20/T21/T22 未集計でゲストの退会を受け付け、独立照合で相手の戦績だけ残す", async () => {
  const issued = await post("session", { type: "guest", nickname: "申請前" }, "", 201);
  const cookie = pair(issued);
  const { sessionId } = await issued.json();
  const visitor = client(cookie, sessionId, origin);
  const { a, b, host, initial, roomId } = await start("申請前", "half", visitor);
  const request = { roomId, sessionId, confirmed: true };
  await post("deletion", request, cookie, 409);
  const { matchId, handId, version } = initial.snapshot;
  a.send({ type: "surrender", matchId, handId, version });
  const { result } = await a.next("pending");
  await b.next("pending");
  await post("deletion", { ...request, roomId: crypto.randomUUID() }, cookie, 409);
  await post("deletion", { ...request, sessionId: host.sessionId }, cookie, 401);
  const accepted = await post("deletion", request, cookie, 202);
  assert.deepEqual(await accepted.json(), { pending: true });
  assert.equal(accepted.headers.has("Set-Cookie"), false);
  await b.next("replaced");
  await post("deletion", request, cookie, 401);
  await visitor.session("resume", {}, 401);
  await visitor.statistics({}, 401);
  await visitor.connect(roomId).refused();
  await host.call("create", {}, 409);
  assert.equal((await host.statistics()).overall.scoredGames, 0);
  await guest("集計許可");
  await scheduled();
  assert.deepEqual((await a.next("ended")).result, result);
  await scheduled();
  assert.equal((await host.statistics()).overall.losses, 1);
  assert.equal((await host.call("refresh")).room, null);
  await guest("削除確認");
});

test("T13/T21 戦績登録後の席解放待ちでも退会専用の再認証を求め、受付後はログインを拒否する", async () => {
  const { original, key, cookie, login } = await passkeyPlayer("申請後");
  const { a, b, host, initial, roomId } = await start("申請後", "east", original);
  const request = { roomId, sessionId: original.sessionId };
  const remove = (fields = {}, status = 200) =>
    post("deletion", { ...request, ...fields }, cookie, status, local);
  await remove({}, 409);
  const { matchId, handId, version } = initial.snapshot;
  a.send({ type: "surrender", matchId, handId, version });
  await a.next("pending");
  await b.next("pending");
  await remove({ confirmed: true }, 409);
  assert.equal((await original.statistics()).overall.wins, 1);
  const { challenge, allowCredentials } = await (await remove()).json();
  assert.equal(allowCredentials.length, 1);
  const proof = { challenge, response: key.get(challenge) };
  await pass({ type: "deleteAccount", sessionId: original.sessionId, ...proof }, cookie, 409);
  const accepted = await remove(proof, 202);
  assert.deepEqual(await accepted.json(), { pending: true });
  assert.equal(accepted.headers.has("Set-Cookie"), false);
  await b.next("replaced");
  await original.session("resume", {}, 401);
  await login(400);
  await remove(proof, 401);
  assert.equal((await host.statistics()).overall.losses, 1);
  await guest("解放許可");
  await scheduled();
  await a.next("ended");
  await guest("削除確認");
  await login(400);
  assert.equal((await host.statistics()).overall.losses, 1);
});

test("T21 双方が退会を申請して接続がなくなっても、独立照合で両席を解放して削除する", async () => {
  const players = await Promise.all(
    [0, 1].map(async () => {
      const issued = await post("session", { type: "guest", nickname: "双方の申請" }, "", 201);
      const cookie = pair(issued);
      const { sessionId } = await issued.json();
      return { actor: client(cookie, sessionId, origin), cookie, nickname: "双方の申請" };
    }),
  );
  const { a, b, roomId, initial } = await start("双方の申請", "east", players[1].actor, players[0]);
  const { matchId, handId, version } = initial.snapshot;
  a.send({ type: "surrender", matchId, handId, version });
  await Promise.all([a.next("pending"), b.next("pending")]);
  await Promise.all(
    players.map(({ actor, cookie }) =>
      post(
        "deletion",
        {
          sessionId: actor.sessionId,
          roomId,
          confirmed: true,
        },
        cookie,
        202,
      ),
    ),
  );
  await Promise.all([a.next("replaced"), b.next("replaced")]);
  await scheduled("exception");
  await guest("双方の解放");
  await scheduled();
  await guest("双方の確認");
  for (const { actor } of players) await actor.session("resume", {}, 401);
});

test("T11/T20/T22 再接続なしで未到着・確定待ち・戦績反映後の席を照合し進行中の席を保つ", async () => {
  const orphan = await guest("未到着");
  await orphan.call("create", {}, 409);
  const waiting = await guest("確定待ち");
  await waiting.call("create", {}, 503);
  await guest("確定再開");
  const playing = await start("進行中");
  await guest("期限経過");
  const startedAt = Date.now();
  const unrecorded = await start("未集計");
  const snapshot = unrecorded.initial.snapshot;
  unrecorded.a.send({
    type: "surrender",
    matchId: snapshot.matchId,
    handId: snapshot.handId,
    version: snapshot.version,
  });
  await unrecorded.b.next("pending");
  assert.equal((await unrecorded.visitor.statistics()).overall.scoredGames, 0);
  const { host, visitor, a, b, initial } = await start("巡回待ち");
  const { matchId, handId, version } = initial.snapshot;
  a.send({ type: "surrender", matchId, handId, version });
  const { result } = await a.next("pending");
  assert.deepEqual((await b.next("pending")).result, result);
  await visitor.call("create", {}, 409);
  assert.equal((await visitor.statistics()).overall.wins, 1);
  await scheduled("exception");
  await guest("照合確認");
  await guest("巡回再開");
  await scheduled();
  for (const socket of [a, b]) assert.deepEqual((await socket.next("ended")).result, result);
  await unrecorded.b.next("ended");
  // 初回受付の早いAlarmと終了の再試行は、どちらも最短20秒後。
  assert.ok(Date.now() - startedAt < 20_000, "cannot exclude alarm retry");
  assert.equal((await unrecorded.visitor.statistics()).overall.wins, 1);
  assert.equal((await unrecorded.host.statistics()).overall.losses, 1);
  assert.equal((await orphan.call("create")).room.seat, "A");
  await waiting.call("create", {}, 409);
  assert.equal((await playing.visitor.call("refresh")).room.roomId, playing.roomId);
  const next = await host.call("create");
  await scheduled();
  assert.equal((await host.call("refresh")).room.roomId, next.room.roomId);
  assert.equal((await host.statistics()).overall.losses, 1);
  assert.equal((await visitor.statistics()).overall.wins, 1);
  assert.deepEqual((await visitor.call("refresh")).finished.result, result);
  playing.a.close();
  playing.b.close();
});

test("T10/T20 退室の保存後に停止してもその予約だけを解放し、同じ卓への再入室を維持する", async () => {
  const host = await guest("部屋主");
  const visitor = await guest("退出保留");
  const { room, invitation } = await host.call("create");
  const roomId = room.roomId;
  const request = { roomId, invite: { code: invitation.code } };
  const socket = host.connect(roomId);
  await socket.next("lobby");
  await visitor.call("join", request, 503);
  await guest("参加再開");
  await scheduled();
  await scheduled();
  const joined = await socket.next("lobby");
  assert.equal(joined.room.names.B, "退出保留");
  const other = visitor.connect(roomId);
  const { connectionId } = await other.next("lobby");
  await host.call("ready", {
    roomId,
    revision: joined.room.revision,
    connectionId: joined.connectionId,
  });
  assert.equal((await socket.next("lobby")).room.ready.A, true);
  await visitor.call("leave", { roomId, revision: joined.room.revision, connectionId }, 503);
  await visitor.call("create", {}, 409);
  await guest("退出再開");
  await scheduled();
  await scheduled();
  const left = await socket.next("lobby");
  assert.equal(left.room.names.B, null);
  assert.equal(left.room.ready.A, false);
  assert.ok(left.room.revision > joined.room.revision);
  const rejoined = await visitor.call("join", request);
  assert.ok(rejoined.room.revision > joined.room.revision);
  await scheduled();
  assert.deepEqual((await visitor.call("refresh")).room, rejoined.room);
  await host.call("leave", {
    roomId,
    revision: rejoined.room.revision,
    connectionId: joined.connectionId,
  });
});

for (const [mode, hands] of [
  ["deathmatch", 1],
  ["east", 2],
  ["half", 4],
]) {
  test(`T08/T10/T12/T17 ${mode} 実通信で申告の秘匿、次局と引き分け終了`, async () => {
    const { host, visitor, roomId, a, b, initial } = await start("西", mode);
    const sockets = { A: a, B: b };
    let active = initial.snapshot;
    for (let round = 1; round <= hands; round++) {
      if (round > 1) await delay(1000);
      const { dealer } = active.board;
      assert.equal(active.handNumber, round);
      assert.equal(active.board.honba, round - 1);
      const handId = active.handId;
      let view;
      for (let i = 0; i < 10; i++) {
        const seat = active.decision.seat;
        sockets[seat].send(command(active, "discard", [active.board.hand.drawn.id]));
        view = await frames(a, b);
        const other = view.A.decision.seat;
        sockets[other].send(command(view[other], i === 9 ? "pass" : "draw"));
        view = await frames(a, b);
        active = view[view.A.decision.seat];
      }
      assert.equal(view.A.board.status, "draw_pending");
      const second = command(view.B, "noten");
      a.send(command(view.A, "noten"));
      const ack = (await a.next("snapshot")).snapshot;
      assert.equal(ack.decision.submitted, true);
      assert.equal(ack.decision.deadline, view.A.decision.deadline);
      assert.ok(!("hands" in ack.board));
      b.send(second);
      view = await frames(a, b);
      for (const seat of ["A", "B"]) {
        assert.equal(view[seat].board.status, "draw_settled");
        assert.deepEqual(view[seat].board.outcome.declared, { A: false, B: false });
        assert.equal(view[seat].board.hands.A.length, 13);
        assert.equal(view[seat].board.hands.B.length, 13);
      }
      if (mode === "deathmatch") {
        a.send(command(view.A, "offerDraw"));
        const offer = await frames(a, b);
        assert.equal(offer.B.decision.canAcceptDraw, true);
        b.send(command(offer.B, "acceptDraw"));
        const agreed = await frames(a, b);
        assert.equal(agreed.A.decision, null);
      } else if (round < hands) {
        a.send(command(view.A, "nextHand"));
        const waiting = await frames(a, b);
        assert.equal(waiting.A.decision.submitted, true);
        b.send(command(waiting.B, "nextHand"));
        const dealt = await frames(a, b);
        active = dealt[dealt.A.decision.seat];
        assert.notEqual(active.handId, handId);
        assert.notEqual(active.board.dealer, dealer);
        assert.equal(active.matchId, initial.snapshot.matchId);
        assert.equal(active.version, 0);
      }
    }
    for (const [client, socket] of [
      [host, a],
      [visitor, b],
    ]) {
      const { result } = await socket.next("ended");
      assert.equal(result.kind, "settled");
      assert.equal(result.loser, null);
      assert.deepEqual(result.points, { A: 100000, B: 100000 });
      assert.deepEqual((await client.call("refresh", { roomId })).finished.result, result);
      const summary = await client.statistics();
      assert.deepEqual(summary.overall, summary[mode]);
      assert.equal(summary[mode].draws, 1);
      assert.equal(summary[mode].scoredGames, 1);
      assert.equal(summary[mode].netPoints, 0);
    }
  });
}

test("T13/T21 名前の変更を連打しても、古いタブからの再送でも上書きしない", async () => {
  const player = await guest("元の名前");
  const first = { nickname: "変更先", nicknameVersion: 0 };
  const updated = await player.session("rename", first);
  assert.ok(updated.nicknameVersion > 0);
  await player.session("rename", { ...first, nickname: "旧タブ" }, 409);
  await player.session(
    "rename",
    { nickname: "連打", nicknameVersion: updated.nicknameVersion },
    429,
  );
  assert.deepEqual(await player.session("resume"), updated);
});

test("T10/T13/T21 本人の名前変更後も戦績を保持し、着席中の招待名は固定する", async () => {
  const { host, visitor, a, b, initial } = await start();
  const before = await host.session("resume");
  await host.session("rename", { nickname: "対戦中" }, 409);
  const { matchId, handId, version } = initial.snapshot;
  a.send({ type: "surrender", matchId, handId, version });
  await Promise.all([a.next("ended"), b.next("ended")]);
  const stats = await host.statistics();
  assert.equal(stats.overall.losses, 1);
  const nickname = "👨‍👩‍👧‍👦".repeat(12);
  await host.session("rename", { nickname, sessionId: visitor.sessionId }, 401);
  await host.session("rename", { nickname: `${nickname}長` }, 400);
  await host.session("rename", { nickname: "東\u202e西" }, 400);
  assert.deepEqual(await host.session("resume"), before);
  const renamed = await host.session("rename", { nickname });
  assert.ok(renamed.nicknameVersion > before.nicknameVersion);
  assert.deepEqual(renamed, { ...before, nickname, nicknameVersion: renamed.nicknameVersion });
  assert.deepEqual(await host.session("resume"), renamed);
  assert.deepEqual(await host.statistics(), stats);
  const { room, invitation } = await host.call("create");
  assert.equal(room.names.A, nickname);
  const invite = { code: invitation.code };
  assert.equal((await visitor.call("preview", { invite })).preview.nickname, nickname);
  await visitor.session("rename", { nickname });
  const joined = await visitor.call("join", { roomId: room.roomId, invite });
  assert.deepEqual(joined.room.names, { A: nickname, B: nickname });
});

test("T13 本人の戦績は現セッションでのみ取得でき、別のIDや旧タブを受け付けない", async () => {
  const a = await guest("東"),
    b = await guest("西");
  await a.statistics({ sessionId: b.sessionId }, 401);
  await b.statistics({ playerId: "other" }, 400);
  await post("statistics", { sessionId: a.sessionId }, "", 401);
  const empty = {
    wins: 0,
    losses: 0,
    draws: 0,
    bestStreak: 0,
    netPoints: 0,
    busts: 0,
    knockouts: 0,
    scoredGames: 0,
  };
  assert.deepEqual(await a.statistics(), {
    overall: empty,
    deathmatch: empty,
    east: empty,
    half: empty,
  });
});

test("T13/T21 対戦中に期限を過ぎたセッションは接続済みでも降参と再接続ができない", async () => {
  const { roomId, host, visitor, a, b, initial } = await start("認証期限直前");
  const { expiresAt } = await visitor.session("resume");
  const { matchId, handId, version, decision } = initial.snapshot;
  const surrender = { type: "surrender", matchId, handId, version };
  const remaining = expiresAt - Date.now();
  assert.ok(remaining > 0 && remaining <= 5000 && expiresAt < decision.deadline);
  await delay(remaining + 1);
  b.send(surrender);
  assert.ok(isDeepStrictEqual(await b.next("replaced"), { type: "replaced" }));
  await visitor.session("resume", {}, 401);
  await visitor.call("refresh", {}, 401);
  await visitor.connect(roomId).refused();
  a.send(surrender);
  const { result } = await a.next("ended");
  assert.equal(result.kind, "surrender");
  assert.equal(result.loser, "A");
  const { overall } = await host.statistics();
  assert.equal(overall.losses, 1);
  assert.equal(overall.scoredGames, 1);
});

test("T10/T12/T17 実卓の引き継ぎ・重複送信・席別の精算", async () => {
  const { roomId, actor, active, other, initial } = await start();
  const next = actor.connect(roomId);
  await active.next("replaced");
  const resumed = await next.next("snapshot");
  assert.equal(resumed.generation, initial.generation + 1);
  assert.ok(JSON.stringify(resumed.snapshot) === JSON.stringify(initial.snapshot));
  const stale = actor.connect(roomId, initial.generation);
  await stale.next("replaced");
  const { matchId, handId, version, decision } = initial.snapshot;
  const input = {
    matchId,
    handId,
    version,
    receiptId: decision.receiptId,
    operationId: crypto.randomUUID(),
    action: { type: "tsumo" },
    tileIds: [],
  };
  next.send({ ...input, seat: "B" });
  await next.next("rejected");
  assert.equal((await next.next("snapshot")).snapshot.version, 0);
  next.send(input);
  const mine = await next.next("snapshot"),
    theirs = await other.next("snapshot");
  assert.equal(mine.snapshot.version, 1);
  assert.ok(["win_settled", "chombo"].includes(mine.snapshot.board.status));
  assert.equal(theirs.snapshot.board.status, mine.snapshot.board.status);
  assert.equal(theirs.snapshot.lastOperationId, null);
  assert.equal(mine.snapshot.lastOperationId, input.operationId);
  const { players, dealer, status } = mine.snapshot.board;
  const points = { A: players.A.points, B: players.B.points };
  // 無作為な初手でも、天和と複合役満による飛びで対戦終了になる場合がある。
  if (Math.min(points.A, points.B) >= 0) {
    next.send(input);
    assert.ok(JSON.stringify(await next.next("snapshot")) === JSON.stringify(mine));
    next.send({ type: "surrender", matchId, handId, version: 1 });
  }
  const { result } = await next.next("ended");
  assert.deepEqual((await other.next("ended")).result, result);
  assert.deepEqual(result.points, points);
  assert.equal(result.wins[dealer], Number(status === "win_settled"));
  assert.equal(result.chombos[dealer], Number(status === "chombo"));
  if (Math.min(points.A, points.B) >= 0) {
    assert.equal(result.kind, "surrender");
    assert.equal(result.loser, dealer);
  } else {
    assert.equal(result.kind, "settled");
    assert.ok(points[result.loser] < 0);
  }
});

test("T12/T17 見送り前後の引き継ぎと再送で両席の非公開情報と受付を守る", async () => {
  const { roomId, host, visitor, initial, opponent, active, other } = await start();
  const view = initial.snapshot;
  const client = view.board.seat === "A" ? visitor : host;
  const discard = command(view, "discard", [view.board.hand.drawn.id]);

  // 失敗時の差分にも手牌や操作IDを出さない。
  async function rejected(socket, input, before) {
    socket.send(input);
    assert.ok(isDeepStrictEqual(await socket.next("rejected"), { type: "rejected" }));
    assert.ok(isDeepStrictEqual(await socket.next("snapshot"), before));
  }
  await rejected(active, { ...discard, seat: opponent.snapshot.board.seat }, initial);
  await rejected(active, { ...discard, points: 1 }, initial);
  const foreign = opponent.snapshot.board.hand.concealed[0].id;
  await rejected(active, { ...discard, tileIds: [foreign] }, initial);
  active.send(discard);
  const mine = await active.next("snapshot");
  const seen = await other.next("snapshot");
  assert.ok(mine.snapshot.lastOperationId === discard.operationId);
  assert.ok(seen.snapshot.lastOperationId === null);
  assertPrivate(initial, seen);
  assertPrivate(mine, seen);
  assertPrivate(seen, mine);

  const peer = client.connect(roomId);
  await other.next("replaced");
  const pending = await peer.next("snapshot");
  assert.ok(isDeepStrictEqual(pending, { ...seen, generation: seen.generation + 1 }));
  await client.connect(roomId, seen.generation).next("replaced");
  const draw = command(pending.snapshot, "draw");
  assert.ok(draw.version > view.version);
  await rejected(peer, { ...draw, version: view.version }, pending);
  peer.send(draw);
  const drawn = await peer.next("snapshot");
  const visible = await active.next("snapshot");
  assert.ok(drawn.snapshot.lastOperationId === draw.operationId);
  assert.ok(visible.snapshot.lastOperationId === discard.operationId);
  assert.equal(drawn.snapshot.board.wallRemaining, 8);
  assert.equal(visible.snapshot.version, draw.version + 1);
  assertPrivate(drawn, visible);
  assertPrivate(initial, drawn);
  assertPrivate(visible, drawn);

  const next = client.connect(roomId);
  await peer.next("replaced");
  const resumed = await next.next("snapshot");
  assert.ok(isDeepStrictEqual(resumed, { ...drawn, generation: drawn.generation + 1 }));
  next.send(draw);
  assert.ok(isDeepStrictEqual(await next.next("snapshot"), resumed));
  await rejected(next, { ...draw, action: { type: "ron" } }, resumed);
  const put = command(resumed.snapshot, "discard", [resumed.snapshot.board.hand.drawn.id]);
  await rejected(next, { ...put, operationId: draw.operationId }, resumed);
  const { matchId, handId, version } = resumed.snapshot;
  next.send({ type: "surrender", matchId, handId, version });
  for (const socket of [next, active]) {
    const { result } = await socket.next("ended");
    assert.equal(result.kind, "surrender");
    assert.ok(isDeepStrictEqual(result.chombos, { A: 0, B: 0 }));
  }
});

test("T05/T12 重複指定を拒否した同じ受付で、異なる実牌4枚による誤暗槓だけを精算する", async () => {
  const { actor, active, other, roomId, initial } = await start();
  const { matchId, handId, version, decision, board } = initial.snapshot;
  const tiles = board.hand.concealed;
  const ids = [tiles[0], tiles[1], tiles[2], tiles.at(-1)].map((tile) => tile.id);
  const input = {
    matchId,
    handId,
    version,
    receiptId: decision.receiptId,
    operationId: crypto.randomUUID(),
    action: { type: "closedKan" },
    tileIds: ids,
  };
  active.send({ ...input, tileIds: [ids[0], ids[0], ids[2], ids[3]] });
  await active.next("rejected");
  assert.ok(
    JSON.stringify((await active.next("snapshot")).snapshot) === JSON.stringify(initial.snapshot),
  );
  active.send(input);
  const mine = (await active.next("snapshot")).snapshot;
  const theirs = (await other.next("snapshot")).snapshot;
  for (const snapshot of [mine, theirs]) {
    assert.equal(snapshot.board.status, "chombo");
    assert.equal(snapshot.board.outcome.offender, board.dealer);
    assert.equal(snapshot.board.outcome.reason, "invalid_kan");
    assert.equal(snapshot.board.players[board.dealer].points, 52000);
    assert.equal(snapshot.board.wallRemaining, 9);
    assert.ok(ids.every((id) => !JSON.stringify(snapshot).includes(id)));
  }
  const resumed = actor.connect(roomId);
  await active.next("replaced");
  assert.ok(JSON.stringify((await resumed.next("snapshot")).snapshot) === JSON.stringify(mine));
  resumed.send({ type: "surrender", matchId, handId, version: mine.version });
  assert.deepEqual((await resumed.next("ended")).result, (await other.next("ended")).result);
  const stats = await actor.statistics();
  assert.deepEqual(stats.overall, {
    wins: 0,
    losses: 1,
    draws: 0,
    bestStreak: 0,
    netPoints: -48000,
    busts: 0,
    knockouts: 0,
    scoredGames: 1,
  });
});

test("T11/T20 降参保存後のD1障害で次戦を止め、再接続で戦績を二重に加算せず両席を解放する", async () => {
  const { roomId, host, visitor, a, b, initial, stored } = await trackTable(() => start("保留"));
  const { matchId, handId, version } = initial.snapshot;
  const input = { type: "surrender", matchId, handId, version };
  a.send({ ...input, loser: "B" });
  await a.next("rejected");
  await a.next("snapshot");
  a.send(input);
  const { result } = await a.next("pending");
  assert.deepEqual((await b.next("pending")).result, result);
  assert.equal(result.kind, "surrender");
  assert.equal(result.loser, "A");
  assert.deepEqual(result.points, { A: 100000, B: 100000 });
  assert.deepEqual(result.wins, { A: 0, B: 0 });
  assert.deepEqual(result.chombos, { A: 0, B: 0 });
  assert.ok(result.durationMs >= 0);
  assert.deepEqual(Object.keys(result).sort(), [
    "at",
    "chombos",
    "durationMs",
    "kind",
    "loser",
    "points",
    "wins",
  ]);
  for (const client of [host, visitor]) {
    await client.call("create", {}, 409);
    assert.equal((await client.call("refresh")).room.roomId, roomId);
    assert.equal(
      (await client.call("rematch", { roomId, choice: "accept" })).rematch.status,
      "closed",
    );
  }
  assert.deepEqual(stored(), { room: 1, hand: 1 });
  const stranger = await guest("復旧");
  const resumed = host.connect(roomId);
  for (const socket of [resumed, a, b])
    assert.deepEqual((await socket.next("ended")).result, result);
  assert.equal((await stranger.call("refresh")).finished, null);
  assert.deepEqual(stored(), { room: 0, hand: 0 });
  for (const [client, seat] of [
    [host, "A"],
    [visitor, "B"],
  ]) {
    assert.deepEqual(await client.call("refresh"), {
      room: null,
      finished: { roomId, seat, result },
    });
    const unrelated = await client.call("refresh", { roomId: crypto.randomUUID() });
    assert.equal(unrelated.finished, null);
    assert.equal(unrelated.released, true);
    assert.deepEqual((await client.connect(roomId).next("ended")).result, result);
    assert.equal((await client.call("create")).room.seat, "A");
  }
});

test("T10 コードとURLで空席を取り合っても一人だけ着席し、他の席を兼ねられない", async () => {
  const host = await guest("部屋主");
  const players = [await guest("甲"), await guest("乙")];
  const { room, invitation } = await host.call("create");
  const { roomId } = room;
  const invites = [{ code: invitation.code }, { token: invitation.token }];
  const statuses = await Promise.all(
    players.map((player, i) => player.roomStatus("join", { roomId, invite: invites[i] })),
  );
  assert.deepEqual(statuses.toSorted(), [200, 409]);
  const winner = players[statuses.indexOf(200)];
  const loser = players[statuses.indexOf(409)];
  const { room: joined } = await winner.call("refresh");
  assert.equal(joined.seat, "B");
  assert.equal(joined.roomId, roomId);
  assert.ok((await loser.call("refresh")).room === null);
  await loser.connect(roomId).refused();
  await winner.call("create", {}, 409);
  await loser.call("join", { roomId, invite: invites[0] }, 409);
  const { connectionId, room: lobby } = await host.connect(roomId).next("lobby");
  assert.equal(lobby.names.B, statuses[0] === 200 ? "甲" : "乙");
  await host.call("leave", { roomId, revision: joined.revision, connectionId });
  assert.ok((await winner.call("refresh")).room === null);
});

for (const order of ["開始が先", "削除が先", "同時送信"]) {
  test(`T10 最後の準備と部屋削除は片方だけ成立する（${order}）`, async () => {
    const host = await guest("部屋主");
    const visitor = await guest("参加者");
    const { room, invitation, stored } = await trackTable(() => host.call("create"));
    const { roomId } = room;
    const invite = { token: invitation.token };
    const { room: joined } = await visitor.call("join", { roomId, invite });
    const a = host.connect(roomId);
    const b = visitor.connect(roomId);
    const left = {
      roomId,
      revision: joined.revision,
      connectionId: (await a.next("lobby")).connectionId,
    };
    const right = {
      roomId,
      revision: joined.revision,
      connectionId: (await b.next("lobby")).connectionId,
    };
    await host.call("ready", left);
    for (const socket of [a, b]) {
      assert.ok(isDeepStrictEqual((await socket.next("lobby")).room.ready, { A: true, B: false }));
    }
    const ready = () => visitor.roomStatus("ready", right);
    const remove = () => host.roomStatus("leave", left);
    let started;
    if (order === "開始が先") {
      assert.equal(await ready(), 200);
      assert.equal(await remove(), 409);
      started = true;
    } else if (order === "削除が先") {
      assert.equal(await remove(), 200);
      assert.equal(await ready(), 409);
      started = false;
    } else {
      const statuses = await Promise.all([ready(), remove()]);
      assert.deepEqual(statuses.toSorted(), [200, 409]);
      started = statuses[0] === 200;
    }
    if (started) {
      const { A, B } = await frames(a, b);
      assert.equal(A.matchId, B.matchId);
      assert.deepEqual(stored(), { room: 1, hand: 1 });
      const { matchId, handId, version } = A;
      a.send({ type: "surrender", matchId, handId, version });
      for (const socket of [a, b]) assert.equal((await socket.next("ended")).result.loser, "A");
    } else {
      for (const socket of [a, b])
        assert.equal((await socket.next("lobby")).room.status, "deleted");
    }
    for (const client of [host, visitor]) {
      assert.ok((await client.call("refresh")).room === null);
      const { overall } = await client.statistics();
      assert.equal(overall.scoredGames, Number(started));
      assert.equal(client === host ? overall.losses : overall.wins, Number(started));
    }
    await visitor.call("preview", { invite }, 404);
    assert.deepEqual(stored(), { room: 0, hand: 0 });
  });
}

test("T10/T17 待機室の引き継ぎ後は旧接続や他席からの準備・削除を受け付けない", async () => {
  const host = await guest("部屋主");
  const visitor = await guest("参加者");
  const {
    room: { roomId },
    invitation: { code },
  } = await host.call("create");
  const {
    room: { revision },
  } = await visitor.call("join", { roomId, invite: { code } });
  const old = host.connect(roomId);
  const previous = await old.next("lobby");
  const visitorSocket = visitor.connect(roomId);
  const other = await visitorSocket.next("lobby");
  const next = host.connect(roomId);
  const current = await next.next("lobby");
  assert.equal(current.generation, previous.generation + 1);
  await old.next("replaced");
  for (const type of ["ready", "leave"]) {
    await host.call(type, { roomId, revision, connectionId: previous.connectionId }, 409);
    await host.call(type, { roomId, revision, connectionId: other.connectionId }, 409);
    await host.call(type, { roomId, revision }, 400);
  }
  assert.ok(current.connectionId && !JSON.stringify(other).includes(current.connectionId));
  const refreshed = await host.call("refresh");
  assert.ok(!JSON.stringify(refreshed).includes(current.connectionId));
  assert.deepEqual(refreshed.room.ready, { A: false, B: false });
  await host.call("ready", { roomId, revision, connectionId: current.connectionId });
  const [ready, seen] = await Promise.all([next.next("lobby"), visitorSocket.next("lobby")]);
  assert.equal(ready.room.ready.A, true);
  assert.equal(seen.room.ready.A, true);
  assert.ok(
    ready.connectionId === current.connectionId && seen.connectionId === other.connectionId,
  );
  assert.ok(!JSON.stringify(ready).includes(other.connectionId));
  assert.ok(!JSON.stringify(seen).includes(current.connectionId));
  await host.call("leave", { roomId, revision, connectionId: current.connectionId });
  assert.equal((await visitor.call("refresh")).room, null);
});

test("T10/T22 退出した相手の席が未解放なら、部屋主の削除後も照合まで待機室を残す", async () => {
  const host = await guest("部屋主");
  const visitor = await guest("解放前に削除");
  const { room, invitation, stored } = await trackTable(() => host.call("create"));
  const { roomId } = room;
  const joined = await visitor.call("join", { roomId, invite: { code: invitation.code } });
  const a = await host.connect(roomId).next("lobby");
  const b = await visitor.connect(roomId).next("lobby");
  await visitor.call(
    "leave",
    { roomId, revision: joined.room.revision, connectionId: b.connectionId },
    503,
  );
  const { room: left } = await host.call("refresh");
  assert.equal(left.names.B, null);
  await host.call("leave", { roomId, revision: left.revision, connectionId: a.connectionId });
  assert.deepEqual(stored(), { room: 1, hand: 0 });
  await visitor.call("create", {}, 409);
  await guest("退出許可");
  assert.equal((await visitor.call("refresh")).room, null);
  assert.deepEqual(stored(), { room: 0, hand: 0 });
  assert.equal((await visitor.call("create")).room.seat, "A");
});

test("T10 退出で準備を解除し、削除後に両者の席と招待を残さない", async () => {
  const A = await guest("北");
  const B = await guest("南");
  const { room, invitation, stored } = await trackTable(() => A.call("create"));
  assert.deepEqual(stored(), { room: 1, hand: 0 });
  await A.session("rename", { nickname: "待機中" }, 409);
  const { roomId } = room;
  const invite = { token: invitation.token };
  const joined = await B.call("join", { roomId, invite });
  const revision = joined.room.revision;
  const { connectionId } = await A.connect(roomId).next("lobby");
  const visitor = await B.connect(roomId).next("lobby");
  await A.call("ready", { roomId, revision, connectionId });
  await B.call("leave", { roomId, revision, connectionId: visitor.connectionId });
  const reopened = await B.call("join", { roomId, invite });
  assert.deepEqual(reopened.room.ready, { A: false, B: false });
  await A.call("ready", { roomId, revision, connectionId }, 409);
  await A.call("leave", { roomId, revision: reopened.room.revision, connectionId });
  for (const client of [A, B]) assert.equal((await client.call("refresh")).room, null);
  await B.call("preview", { invite }, 404);
  assert.deepEqual(stored(), { room: 0, hand: 0 });
});

test("T11/T17/T22 復帰の保存直後に同期応答を失っても旧接続に戻さず、元の判断を引き継ぐ", async () => {
  const { roomId, visitor, a, b, initial, opponent } = await start("復帰保存障害");
  const previous = initial.snapshot.board.seat === "B" ? initial : opponent;
  await visitor.connect(roomId).refused();
  await b.next("replaced");
  await visitor.connect(roomId, previous.generation).next("replaced");
  const resumed = visitor.connect(roomId);
  const current = await resumed.next("snapshot");
  assert.equal(current.generation, previous.generation + 2);
  assert.ok(isDeepStrictEqual(current.snapshot, previous.snapshot));
  const { matchId, handId, version } = current.snapshot;
  resumed.send({ type: "surrender", matchId, handId, version });
  assert.equal((await resumed.next("ended")).result.loser, "B");
  assert.equal((await a.next("ended")).result.loser, "B");
});

test("T11/T22 片側の期限にAlarmで相手の復帰失敗を検出したら切断負けにしない", async () => {
  const { roomId, host, visitor, a, b, absentA } = await trackTable(() => start("復帰期限"));
  a.close();
  for (let i = 0; i < 80 && !absentA(); i++) await delay(25);
  assert.ok(absentA());
  await visitor.connect(roomId).refused();
  await b.next("replaced");
  for (const client of [host, visitor]) {
    const { invalid, room } = await client.call("refresh");
    assert.ok(room === null && invalid?.reason === "serviceFailure");
    const { wins, losses, draws, scoredGames } = (await client.statistics()).overall;
    assert.deepEqual([wins, losses, draws, scoredGames], [0, 0, 0, 0]);
  }
});

test("T11/T17/T22/T23 同期不能後の巡回または相手の切断で現世代の不在を検出する", async () => {
  const players = [];
  for (const inspect of [true, false]) {
    const { roomId, host, visitor, a, b, initial, opponent } = await start("復帰巡回待ち");
    const previous = initial.snapshot.board.seat === "B" ? initial : opponent;
    await visitor.connect(roomId).refused();
    // 旧接続が残っていても、現世代の接続には数えない。1回の巡回は最大8席。
    if (inspect) {
      for (let i = 0; i < 4; i++) await scheduled();
      await b.next("replaced");
    }
    a.close();
    if (!inspect) await b.next("replaced");
    await visitor.connect(roomId, previous.generation).next("replaced");
    players.push(host, visitor);
  }
  await delay(11_000);
  for (const client of players) {
    const { invalid, room } = await client.call("refresh");
    assert.ok(room === null && invalid?.reason === "bothMissing");
    assert.equal((await client.statistics()).overall.scoredGames, 0);
  }
});

test("T23 両者の接続を閉じて10秒経過後に卓の無効を確認する", async () => {
  const { roomId, host, visitor, a, b } = await start();
  const pendingAt = Date.now();
  const pending = await trackTable(() => start("無効保留"));
  a.close();
  b.close();
  pending.a.close();
  pending.b.close();
  await delay(11_000);
  const resumed = host.connect(roomId);
  const { result, releaseUnconfirmed } = await resumed.next("ended");
  assert.equal(result.kind, "invalid");
  assert.equal(releaseUnconfirmed, undefined);
  assert.equal(result.reason, "bothMissing");
  for (const client of [host, visitor]) {
    const refreshed = await client.call("refresh");
    assert.equal(refreshed.room, null, "invalid seat not released");
    assert.deepEqual(refreshed.invalid, result);
    assert.equal((await client.statistics()).overall.scoredGames, 0);
    assert.equal((await client.call("create")).room.seat, "A");
  }
  for (const client of [pending.host, pending.visitor]) {
    const notice = await client.connect(pending.roomId).next("ended");
    assert.equal(notice.result.kind, "invalid");
    assert.equal(notice.result.reason, "bothMissing");
    assert.equal(notice.releaseUnconfirmed, true);
  }
  await pending.visitor.call("create", {}, 409);
  assert.deepEqual(pending.stored(), { room: 1, hand: 1 });
  await guest("無効再開");
  // ほかの試験の待機席も含め、8席ずつの巡回で末尾と先頭を通る。
  for (let i = 0; i < 4; i++) await scheduled();
  assert.deepEqual(pending.stored(), { room: 0, hand: 0 });
  for (const client of [pending.host, pending.visitor]) {
    const { invalid, room } = await client.call("refresh");
    assert.equal(room, null);
    assert.equal(invalid.reason, "bothMissing");
    assert.ok(Date.now() - pendingAt < 30_000, "cannot exclude invalid release retry");
    const notice = await client.connect(pending.roomId).next("ended");
    assert.deepEqual(notice, { type: "ended", result: invalid });
    assert.equal((await client.statistics()).overall.scoredGames, 0);
    assert.equal((await client.call("create")).room.seat, "A");
  }
});
