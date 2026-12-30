import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomInt, randomUUID } from "node:crypto";
import {
  appendFileSync,
  cpSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

function retargetGateway(source, port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || port === 8787 || port === 8788)
    throw Error("Invalid table test port");
  for (const host of ["127.0.0.1", "localhost"]) {
    const original = `"http://${host}:8787"`;
    if (source.split(original).length !== 2)
      throw Error("Unexpected worker/gateway.ts local origin policy");
    source = source.replace(original, `"http://${host}:${port}"`);
  }
  return source;
}

function injectFaults(directory, waitingCode) {
  // 一時コピーの卓だけで、接続世代の保存が済んでから同期の応答を失わせる。
  const entry = join(directory, "worker/entry.ts");
  renameSync(entry, join(directory, "worker/original.ts"));
  writeFileSync(
    entry,
    `export { default } from "./original.ts";
    import { GameTable as Table } from "./original.ts";
    export class GameTable extends Table {
      async fetch(request) {
        if (new URL(request.url).pathname === "/lobby") {
          const storage = this.ctx.storage;
          const lobby = storage.kv.get("room")?.lobby;
          if (lobby?.members.A.nickname === "ReadyLoss" && !lobby.ready.A && !lobby.ready.B) {
            const command = await request.clone().json();
            if (command.type === "ready" && command.seat.seat === "A") {
              const sync = storage.sync;
              storage.sync = async () => {
                await sync.call(storage);
                const ready = storage.kv.get("room")?.lobby.ready;
                if (ready?.A && !ready.B) {
                  storage.sync = sync;
                  throw Error("ready save reply lost");
                }
              };
              try { return await super.fetch(request); }
              finally { storage.sync = sync; }
            }
          }
        }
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
        if (request.headers.get("Upgrade") === "websocket") {
          const storage = this.ctx.storage;
          const lobby = storage.kv.get("room")?.lobby;
          if (lobby?.status === "starting" && lobby.members.B?.nickname === "TxRollback" &&
              storage.sql.exec("SELECT 1 FROM sqlite_schema WHERE name = 'current_hand'").toArray().length) {
            const access = JSON.parse(request.headers.get("X-Table-Access") || "{}");
            const [before] = storage.sql.exec("SELECT json_extract(snapshot, '$.clock.connections.B.generation') AS generation, json_extract(snapshot, '$.clock.connections.B.disconnectedAt') AS disconnectedAt FROM current_hand WHERE id = 1").toArray();
            if (access.seat === "B" && before?.generation === 1 &&
                before.disconnectedAt !== null && access.previous === before.generation) {
              const transaction = storage.transaction;
              let injected = false;
              storage.transaction = (run) => transaction.call(storage, async () => {
                const result = await run();
                const [after] = storage.sql.exec("SELECT json_extract(snapshot, '$.clock.connections.B.generation') AS generation, json_extract(snapshot, '$.clock.connections.B.disconnectedAt') AS disconnectedAt FROM current_hand WHERE id = 1").toArray();
                if (!injected && after?.generation === before.generation + 1 && after.disconnectedAt === null) {
                  injected = true;
                  throw Error("reconnect transaction rolled back");
                }
                return result;
              });
              try { return await super.fetch(request); }
              finally {
                storage.transaction = transaction;
                if (injected) {
                  // This marker is outside the rollback so the test can prove the fault was reached.
                  storage.sql.exec("CREATE TABLE IF NOT EXISTS test_reconnect_fault (id INTEGER PRIMARY KEY)");
                  storage.sql.exec("INSERT INTO test_reconnect_fault DEFAULT VALUES");
                  await storage.sync();
                }
              }
            }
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
      async webSocketClose(ws) {
        await super.webSocketClose(ws);
        const storage = this.ctx.storage;
        const lobby = storage.kv.get("room")?.lobby;
        if (lobby?.status !== "starting" || lobby.members.B?.nickname !== "TxRollback" ||
            ws.deserializeAttachment()?.seat !== "B" ||
            !storage.sql.exec("SELECT 1 FROM sqlite_schema WHERE name = 'current_hand'").toArray().length) return;
        const [seat] = storage.sql.exec("SELECT json_extract(snapshot, '$.clock.connections.B.generation') AS generation, json_extract(snapshot, '$.clock.connections.B.disconnectedAt') AS disconnectedAt FROM current_hand WHERE id = 1").toArray();
        if (seat?.generation !== 1 || seat.disconnectedAt === null) return;
        const deadline = Date.now() + 4000;
        await storage.transaction(async () => {
          const result = storage.sql.exec("UPDATE current_hand SET snapshot = json_set(snapshot, '$.clock.connections.B.disconnectedAt', ?) WHERE id = 1", deadline - 60000);
          if (result.rowsWritten !== 1) throw Error("disconnect deadline not set");
          await storage.setAlarm(deadline);
        });
        await storage.sync();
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
}

function launch(command, args, cwd, env) {
  const child = spawn(command, args, { cwd, env, detached: true, stdio: "ignore" });
  const closed = new Promise((resolve) => child.once("close", resolve));
  const exited = new Promise((resolve) => {
    child.once("error", () => resolve(null));
    child.once("exit", resolve);
  });
  function signalGroup(signal) {
    if (!child.pid) return false;
    try {
      process.kill(-child.pid, signal);
      return true;
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
      return false;
    }
  }
  let stopping;
  return {
    exited,
    stop() {
      return (stopping ??= (async () => {
        if (signalGroup("SIGTERM")) {
          await delay(200);
          signalGroup("SIGKILL");
        }
        await closed;
      })());
    },
  };
}

async function freePort() {
  for (let attempt = 0; attempt < 100; attempt++) {
    const port = randomInt(49_152, 65_536);
    const reservation = createServer();
    try {
      await new Promise((resolve, reject) => {
        reservation.once("error", reject);
        reservation.listen(port, "127.0.0.1", resolve);
      });
    } catch (error) {
      if (error.code === "EADDRINUSE") continue;
      throw error;
    }
    await new Promise((resolve, reject) =>
      reservation.close((error) => (error ? reject(error) : resolve())),
    );
    return port;
  }
  throw Error("No free loopback port found for table tests");
}

export function createTableRig() {
  const waitingCode = String(randomInt(1_000_000)).padStart(6, "0");
  let directory;
  let processGroup;
  let stopping;
  let interrupted = false;
  const onInt = () => interrupt("SIGINT");
  const onTerm = () => interrupt("SIGTERM");

  async function stop() {
    return (stopping ??= (async () => {
      try {
        if (processGroup) await processGroup.stop();
        if (directory) rmSync(directory, { recursive: true, force: true });
      } finally {
        process.removeListener("SIGINT", onInt);
        process.removeListener("SIGTERM", onTerm);
      }
    })());
  }

  function interrupt(signal) {
    interrupted = true;
    void stop().finally(() => process.kill(process.pid, signal));
  }

  async function start() {
    process.once("SIGINT", onInt);
    process.once("SIGTERM", onTerm);
    try {
      directory = mkdtempSync(join(tmpdir(), "chinitsu-table-"));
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
        cpSync(path, join(directory, path), {
          recursive: true,
          filter: (source) => !/^(?:\.env(?:\.|$)|\.dev\.vars(?:\.|$))/.test(basename(source)),
        });
      }
      symlinkSync(resolve("node_modules"), join(directory, "node_modules"), "dir");
      const tmp = join(directory, "tmp");
      mkdirSync(tmp);
      const env = {
        PATH: process.env.PATH,
        HOME: directory,
        TMPDIR: tmp,
        XDG_CONFIG_HOME: join(directory, ".config"),
        XDG_CACHE_HOME: join(directory, ".cache"),
        XDG_DATA_HOME: join(directory, ".local/share"),
        CI: "1",
        DO_NOT_TRACK: "1",
        CLOUDFLARE_CF_FETCH_ENABLED: "false",
      };
      const port = await freePort();
      if (interrupted) throw Error("Table test interrupted");
      const origin = `http://127.0.0.1:${port}`;
      const local = `http://localhost:${port}`;
      const gateway = join(directory, "worker/gateway.ts");
      writeFileSync(gateway, retargetGateway(readFileSync(gateway, "utf8"), port));
      const marker = randomUUID();
      writeFileSync(join(directory, "index.html"), `<title>${marker}</title>`);
      injectFaults(directory, waitingCode);
      processGroup = launch("./.mise/tasks/db-local", [], directory, env);
      const migration = await processGroup.exited;
      await processGroup.stop();
      processGroup = undefined;
      if (interrupted) throw Error("Table test interrupted");
      if (migration !== 0) throw Error("Local D1 migration failed");
      processGroup = launch(
        "./node_modules/.bin/cf",
        ["dev", "--host", "127.0.0.1", "--port", String(port), "--strictPort"],
        directory,
        env,
      );
      let exited = false;
      processGroup.exited.then(() => {
        exited = true;
      });
      for (let retry = 0; retry < 100 && !exited && !interrupted; retry++) {
        let ready = true;
        for (const address of [origin, local]) {
          const response = await fetch(address, {
            signal: AbortSignal.timeout(1000),
            redirect: "manual",
          }).catch(() => null);
          if (!response) {
            ready = false;
            break;
          }
          assert.ok(
            response.ok && (await response.text()).includes(`<title>${marker}</title>`),
            "Selected port is busy",
          );
        }
        if (ready) {
          if (exited || interrupted) throw Error("Local cf dev exited during startup");
          return { origin, local };
        }
        await delay(150);
      }
      throw Error("Local cf dev failed to start");
    } catch (error) {
      await stop();
      throw error;
    }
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
    function reconnectState() {
      using db = new DatabaseSync(join(directory, added[0]), { readOnly: true });
      const row = db
        .prepare(`SELECT json_extract(snapshot, '$.kind') AS kind,
          json_extract(snapshot, '$.clock.decision') AS decision,
          json_extract(snapshot, '$.clock.connections.A.generation') AS generationA,
          json_extract(snapshot, '$.clock.connections.A.disconnectedAt') AS disconnectedAtA,
          json_extract(snapshot, '$.clock.connections.B.generation') AS generationB,
          json_extract(snapshot, '$.clock.connections.B.disconnectedAt') AS disconnectedAtB
          FROM current_hand WHERE id = 1`)
        .get();
      if (!row) return null;
      const faults = db
        .prepare("SELECT 1 FROM sqlite_schema WHERE name = 'test_reconnect_fault'")
        .get()
        ? db.prepare("SELECT count(*) AS n FROM test_reconnect_fault").get().n
        : 0;
      return {
        kind: row.kind,
        decision: row.decision === null ? null : JSON.parse(row.decision),
        connections: {
          A: { generation: row.generationA, disconnectedAt: row.disconnectedAtA },
          B: { generation: row.generationB, disconnectedAt: row.disconnectedAtB },
        },
        faults,
      };
    }
    return { ...result, stored, absentA, reconnectState };
  }

  function localAccounts() {
    const files = globSync(".cloudflare/state/v3/d1/*/*.sqlite", { cwd: directory });
    const file = files.find((path) => {
      using db = new DatabaseSync(join(directory, path), { readOnly: true });
      return db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'admission_capacity'").get();
    });
    return new DatabaseSync(join(directory, file), { readOnly: true });
  }

  return { start, stop, waitingCode, trackTable, localAccounts };
}
