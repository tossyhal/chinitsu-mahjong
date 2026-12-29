import assert from "node:assert/strict";
import { mkdtempDisposableSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test } from "node:test";
import { URL } from "node:url";
import { finishMatch, finishedNotice, type FinishedResult } from "./finished.ts";
import { recordResult } from "./results.ts";
import { purgeExpired } from "./retention.ts";
import { playerStatistics } from "./statistics.ts";
import { invalidNotice, releaseInvalid } from "./invalid.ts";

const members = {
  A: { playerId: "alice", reservationId: "ra" },
  B: { playerId: "bob", reservationId: "rb" },
};
const result: FinishedResult = {
  kind: "disconnect",
  loser: "A",
  at: 1_000,
  points: { A: 120_000, B: 80_000 },
  wins: { A: 2, B: 1 },
  chombos: { A: 0, B: 1 },
  durationMs: 30_000,
};

function fixture(path = ":memory:") {
  const db = new DatabaseSync(path);
  for (const file of [
    "results",
    "guests",
    "seats",
    "invalid",
    "finished",
    "statistics",
    "invalid-reason",
  ])
    db.exec(readFileSync(new URL(`./${file}.sql`, import.meta.url), "utf8"));
  db.exec(`INSERT INTO players VALUES ('alice','東',1), ('bob','西',1);
    INSERT INTO player_stats (player_id) VALUES ('alice'), ('bob');
    INSERT INTO seat_reservations VALUES
      ('alice','ra','room','A',1000,1,x'01','000001'),
      ('bob','rb','room','B',1000,1,NULL,NULL)`);
  return db;
}

function sqlite(db: DatabaseSync, fault?: { sql: RegExp; when: "before" | "after" }) {
  return {
    prepare(sql: string) {
      const statement = db.prepare(sql);
      return {
        bind(...values: SQLInputValue[]) {
          function execute<T>(run: () => T): T {
            if (fault?.sql.test(sql) && fault.when === "before")
              throw new Error("injected failure");
            const response = run();
            if (fault?.sql.test(sql) && fault.when === "after") throw new Error("response lost");
            return response;
          }
          return {
            async all() {
              return { results: execute(() => statement.all(...values)) };
            },
            async first<T>() {
              const row = execute(() => statement.get(...values));
              return row ? ({ ...row } as T) : null;
            },
            async run() {
              execute(() => statement.run(...values));
            },
          };
        },
      };
    },
  };
}

function counts(db: DatabaseSync) {
  return {
    seats: db.prepare("SELECT count(*) AS n FROM seat_reservations").get()?.n,
    receipts: db.prepare("SELECT count(*) AS n FROM result_receipts").get()?.n,
    notices: db.prepare("SELECT count(*) AS n FROM finished_notices").get()?.n,
  };
}

function reserve(db: DatabaseSync, room: string, a: string, b: string, code: string) {
  db.prepare(`INSERT INTO seat_reservations
    (player_id, reservation_id, room_id, seat, expires_at, confirmed, token_hash, code)
    VALUES (?, ?, ?, 'A', 9999, 1, ?, ?),
    (?, ?, ?, 'B', 9999, 1, NULL, NULL)`).run(
    "alice",
    a,
    room,
    new TextEncoder().encode(code),
    code,
    "bob",
    b,
    room,
  );
  return {
    A: { playerId: "alice", reservationId: a },
    B: { playerId: "bob", reservationId: b },
  };
}

test("T20 同じ対戦の形式を変更した再送は拒否し、初回の結果だけを反映する", async () => {
  using db = fixture();
  const store = sqlite(db);
  await finishMatch(store, "room", "match", members, result, "east");
  await assert.rejects(finishMatch(store, "room", "match", members, result, "half"), /UNIQUE/);
  assert.deepEqual(counts(db), { seats: 0, receipts: 1, notices: 2 });
});

function identity(db: DatabaseSync, playerId: string) {
  const guest = {
    playerId,
    nickname: "雀",
    nicknameVersion: 0,
    sessionId: `session-${playerId}`,
    generation: 1,
    expiresAt: 5000,
  };
  db.prepare(
    "INSERT INTO sessions (session_id, player_id, generation, expires_at, token_hash) VALUES (?, ?, 1, 5000, ?)",
  ).run(guest.sessionId, playerId, new TextEncoder().encode(playerId));
  return guest;
}

test("T13 本人専用集計は旧セッションと期限ちょうど、世代変更後の照会を拒否する", async () => {
  using db = fixture();
  const store = sqlite(db);
  const alice = identity(db, "alice");
  assert.equal((await playerStatistics(store, alice, 4999))?.overall.scoredGames, 0);
  assert.equal(await playerStatistics(store, { ...alice, playerId: "bob" }, 1000), null);
  assert.equal(await playerStatistics(store, { ...alice, generation: 2 }, 1000), null);
  assert.equal(await playerStatistics(store, alice, 5000), null);
  db.exec("UPDATE players SET session_generation = 2 WHERE player_id = 'alice'");
  assert.equal(await playerStatistics(store, alice, 1000), null);
});

test("T20 形式別に勝敗・連勝・収支と飛びを集計し、無効と遅延再送を除外する", async () => {
  using db = fixture();
  const store = sqlite(db);
  const alice = identity(db, "alice"),
    bob = identity(db, "bob");
  const bust: FinishedResult = {
    ...result,
    kind: "settled",
    loser: "B",
    points: { A: 201000, B: -1000 },
  };
  await Promise.all(
    Array.from({ length: 12 }, () => finishMatch(store, "room", "match", members, bust, "east")),
  );
  const next = reserve(db, "second", "ra2", "rb2", "000002");
  await finishMatch(store, "second", "second", next, result, "half");
  await recordResult(store, { kind: "invalid", matchId: "void" });
  const third = reserve(db, "third", "ra3", "rb3", "000003");
  await finishMatch(
    store,
    "third",
    "third",
    third,
    { ...result, kind: "surrender", loser: "B" },
    "east",
  );
  const fourth = reserve(db, "fourth", "ra4", "rb4", "000004");
  await finishMatch(
    store,
    "fourth",
    "fourth",
    fourth,
    { ...result, kind: "settled", loser: null },
    "deathmatch",
  );
  await finishMatch(store, "room", "match", members, bust, "east");
  const stats = await playerStatistics(store, alice, 1000);
  assert.ok(stats);
  assert.deepEqual(stats.overall, {
    wins: 2,
    losses: 1,
    draws: 1,
    bestStreak: 1,
    scoredGames: 4,
    netPoints: 161000,
    busts: 0,
    knockouts: 1,
  });
  assert.deepEqual(stats.east, {
    wins: 2,
    losses: 0,
    draws: 0,
    bestStreak: 2,
    scoredGames: 2,
    netPoints: 121000,
    busts: 0,
    knockouts: 1,
  });
  assert.equal(stats.half.losses, 1);
  assert.equal(stats.half.busts, 0);
  assert.equal(stats.deathmatch.draws, 1);
  const opponent = await playerStatistics(store, bob, 1000);
  assert.deepEqual(opponent?.overall, {
    wins: 1,
    losses: 2,
    draws: 1,
    bestStreak: 1,
    scoredGames: 4,
    netPoints: -161000,
    busts: 1,
    knockouts: 0,
  });
  db.exec("DELETE FROM player_stats WHERE player_id = 'alice'");
  await finishMatch(store, "room", "match", members, bust, "east");
  assert.equal(
    db.prepare("SELECT count(*) n FROM mode_stats WHERE player_id = 'alice'").get()?.n,
    0,
  );
  assert.deepEqual(await playerStatistics(store, bob, 1000), opponent);
});

test("T20 旧版の全結果を照合して席を解放し、未記録の形式や収支を補わない", async () => {
  using db = fixture();
  const store = sqlite(db);
  const alice = identity(db, "alice");
  const snapshot = {
    kind: result.kind,
    loser: result.loser,
    at: result.at,
    points: result.points,
    wins: result.wins,
    chombos: result.chombos,
    durationMs: result.durationMs,
  };
  await recordResult(store, {
    kind: "valid",
    matchId: "old",
    players: { A: "alice", B: "bob" },
    winner: "B",
    details: JSON.stringify(["room", "ra", "rb", snapshot]),
  });
  await finishMatch(store, "room", "old", members, result);
  assert.deepEqual(counts(db), { seats: 0, receipts: 1, notices: 2 });
  const stats = await playerStatistics(store, alice, 1000);
  assert.equal(stats?.overall.losses, 1);
  assert.equal(stats?.overall.scoredGames, 0);
  assert.equal(stats?.deathmatch.losses, 0);
});

test("T20 形式別の一方に書き込めなければ全体・相手・照合記録を巻き戻す", async () => {
  using db = fixture();
  const store = sqlite(db);
  db.exec(`CREATE TRIGGER fail_stats BEFORE INSERT ON mode_stats WHEN NEW.player_id = 'bob'
    BEGIN SELECT RAISE(ABORT, 'unavailable'); END`);
  await assert.rejects(finishMatch(store, "room", "match", members, result), /unavailable/);
  assert.deepEqual(counts(db), { seats: 2, receipts: 0, notices: 0 });
  assert.equal(db.prepare("SELECT sum(wins+losses+draws) n FROM player_stats").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM mode_stats").get()?.n, 0);
});

test("T11・T20 確定済み対戦は勝敗を一度反映して両席を解放し、本人に結果を返す", async () => {
  using db = fixture();
  const store = sqlite(db);
  await finishMatch(store, "room", "match", members, result);
  assert.deepEqual(
    db
      .prepare("SELECT player_id, wins, losses, draws FROM player_stats ORDER BY player_id")
      .all()
      .map((row) => ({ ...row })),
    [
      { player_id: "alice", wins: 0, losses: 1, draws: 0 },
      { player_id: "bob", wins: 1, losses: 0, draws: 0 },
    ],
  );
  assert.equal(db.prepare("SELECT count(*) AS n FROM seat_reservations").get()?.n, 0);
  assert.deepEqual(await finishedNotice(store, "alice", "room", result.at), {
    roomId: "room",
    seat: "A",
    result,
  });
  assert.deepEqual(await finishedNotice(store, "bob", null, result.at), {
    roomId: "room",
    seat: "B",
    result,
  });
});

test("T11・T20 各段階の失敗や応答消失は席を保留し、同じ結果の再送で収束する", async () => {
  for (const [sql, when, expected] of [
    [/INSERT INTO match_results/, "before", { seats: 2, receipts: 0, notices: 0 }],
    [/INSERT INTO match_results/, "after", { seats: 2, receipts: 1, notices: 0 }],
    [/INSERT OR REPLACE INTO finished_notices/, "before", { seats: 2, receipts: 1, notices: 0 }],
    [/INSERT OR REPLACE INTO finished_notices/, "after", { seats: 0, receipts: 1, notices: 2 }],
  ] as const) {
    using db = fixture();
    await assert.rejects(finishMatch(sqlite(db, { sql, when }), "room", "match", members, result));
    assert.deepEqual(counts(db), expected);
    await finishMatch(sqlite(db), "room", "match", members, result);
    assert.deepEqual(counts(db), { seats: 0, receipts: 1, notices: 2 });
    const stats = db.prepare("SELECT wins, losses FROM player_stats ORDER BY player_id").all();
    assert.deepEqual(
      stats.map((row) => ({ ...row })),
      [
        { wins: 0, losses: 1 },
        { wins: 1, losses: 0 },
      ],
    );
    assert.deepEqual(await finishedNotice(sqlite(db), "alice", null, result.at), {
      roomId: "room",
      seat: "A",
      result,
    });
  }
});

test("T20 片側の戦績更新が失敗した場合は両席を維持し、復旧後に両者を反映する", async () => {
  using db = fixture();
  const store = sqlite(db);
  db.exec("DELETE FROM player_stats WHERE player_id = 'bob'");
  await assert.rejects(
    finishMatch(store, "room", "match", members, result),
    /expected two players/,
  );
  assert.deepEqual(counts(db), { seats: 2, receipts: 0, notices: 0 });
  assert.equal(
    db.prepare("SELECT losses FROM player_stats WHERE player_id = 'alice'").get()?.losses,
    0,
  );
  db.exec("INSERT INTO player_stats (player_id) VALUES ('bob')");
  await finishMatch(store, "room", "match", members, result);
  assert.deepEqual(counts(db), { seats: 0, receipts: 1, notices: 2 });
});

test("T20 両席の通知・解放途中に片側が失敗しても部分更新しない", async () => {
  using db = fixture();
  const store = sqlite(db);
  db.exec(`CREATE TRIGGER fail_release BEFORE DELETE ON seat_reservations
    WHEN OLD.player_id = 'bob' BEGIN SELECT RAISE(ABORT, 'unavailable'); END`);
  await assert.rejects(finishMatch(store, "room", "match", members, result), /unavailable/);
  assert.deepEqual(counts(db), { seats: 2, receipts: 1, notices: 0 });
  db.exec("DROP TRIGGER fail_release");
  await finishMatch(store, "room", "match", members, result);
  assert.deepEqual(counts(db), { seats: 0, receipts: 1, notices: 2 });
});

test("T11・T20 応答消失後にDBを再起動しても二重計上せず通知・解放する", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "finished-retry-"));
  const path = join(dir.path, "finished.sqlite");
  {
    using db = fixture(path);
    await assert.rejects(
      finishMatch(
        sqlite(db, { sql: /INSERT INTO match_results/, when: "after" }),
        "room",
        "match",
        members,
        result,
      ),
      /response lost/,
    );
    assert.deepEqual(counts(db), { seats: 2, receipts: 1, notices: 0 });
  }
  using reopened = new DatabaseSync(path);
  await finishMatch(sqlite(reopened), "room", "match", members, result);
  assert.deepEqual(counts(reopened), { seats: 0, receipts: 1, notices: 2 });
  assert.equal(
    reopened.prepare("SELECT losses FROM player_stats WHERE player_id = 'alice'").get()?.losses,
    1,
  );
  assert.equal(
    reopened.prepare("SELECT wins FROM player_stats WHERE player_id = 'bob'").get()?.wins,
    1,
  );
});

test("T20 古い再送は同じ卓の新しい席と、同時刻に終了した新しい結果を壊さない", async () => {
  using db = fixture();
  const store = sqlite(db);
  await assert.rejects(
    finishMatch(
      sqlite(db, { sql: /INSERT OR REPLACE INTO finished_notices/, when: "after" }),
      "room",
      "first",
      members,
      result,
    ),
    /response lost/,
  );
  const newer = reserve(db, "room", "ra2", "rb2", "000002");
  const nextResult: FinishedResult = {
    ...result,
    kind: "surrender",
    loser: "B",
    points: { A: 70_000, B: 130_000 },
  };
  await finishMatch(store, "room", "second", newer, nextResult);
  const current = reserve(db, "room", "ra3", "rb3", "000003");
  await finishMatch(store, "room", "first", members, result);
  assert.deepEqual(
    db
      .prepare("SELECT player_id, reservation_id FROM seat_reservations ORDER BY player_id")
      .all()
      .map((row) => ({ ...row })),
    [
      { player_id: "alice", reservation_id: current.A.reservationId },
      { player_id: "bob", reservation_id: current.B.reservationId },
    ],
  );
  assert.deepEqual(await finishedNotice(store, "alice", "room", result.at), {
    roomId: "room",
    seat: "A",
    result: nextResult,
  });
  assert.deepEqual(await finishedNotice(store, "bob", null, result.at), {
    roomId: "room",
    seat: "B",
    result: nextResult,
  });
  assert.equal(db.prepare("SELECT count(*) AS n FROM result_receipts").get()?.n, 2);
});

test("T20 予約ID・本人・席・卓のすべてが一致した側だけを解放し通知する", async () => {
  using db = fixture();
  const store = sqlite(db);
  db.exec("UPDATE seat_reservations SET reservation_id = 'new-ra' WHERE player_id = 'alice'");
  await finishMatch(store, "room", "match", members, result);
  assert.deepEqual(
    db
      .prepare("SELECT player_id, reservation_id FROM seat_reservations")
      .all()
      .map((row) => ({ ...row })),
    [{ player_id: "alice", reservation_id: "new-ra" }],
  );
  assert.equal(await finishedNotice(store, "alice", null, result.at), null);
  assert.deepEqual(await finishedNotice(store, "bob", null, result.at), {
    roomId: "room",
    seat: "B",
    result,
  });
});

test("T20 予約が別の卓・別の席・別の本人に属するときは解放しない", async () => {
  for (const setup of [
    `UPDATE seat_reservations SET room_id = 'other'`,
    `DELETE FROM seat_reservations;
      INSERT INTO seat_reservations VALUES
        ('bob','rb','room','A',1000,1,x'01','000001'),
        ('alice','ra','room','B',1000,1,NULL,NULL)`,
    `DELETE FROM seat_reservations;
      INSERT INTO seat_reservations VALUES
        ('bob','ra','room','A',1000,1,x'01','000001'),
        ('alice','rb','room','B',1000,1,NULL,NULL)`,
  ]) {
    using db = fixture();
    db.exec(setup);
    await finishMatch(sqlite(db), "room", "match", members, result);
    assert.deepEqual(counts(db), { seats: 2, receipts: 1, notices: 0 });
  }
});

test("T20 参加者IDの並びが席と逆でも両席を解放する", async () => {
  using db = fixture();
  db.exec(`DELETE FROM seat_reservations;
    INSERT INTO seat_reservations VALUES
      ('bob','rb','room','A',1000,1,x'01','000001'),
      ('alice','ra','room','B',1000,1,NULL,NULL)`);
  const reversed = { A: members.B, B: members.A };
  await finishMatch(sqlite(db), "room", "match", reversed, result);
  assert.deepEqual(counts(db), { seats: 0, receipts: 1, notices: 2 });
  assert.deepEqual(await finishedNotice(sqlite(db), "bob", "room", result.at), {
    roomId: "room",
    seat: "A",
    result,
  });
  assert.deepEqual(await finishedNotice(sqlite(db), "alice", "room", result.at), {
    roomId: "room",
    seat: "B",
    result,
  });
});

test("T21 退会後の再送で本人の戦績や通知を復活させない", async () => {
  using db = fixture();
  const store = sqlite(db);
  await finishMatch(store, "room", "match", members, result);
  db.exec(
    "DELETE FROM player_stats WHERE player_id = 'alice'; DELETE FROM players WHERE player_id = 'alice'",
  );
  await finishMatch(store, "room", "match", members, result);
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM player_stats WHERE player_id = 'alice'").get()?.n,
    0,
  );
  assert.equal(await finishedNotice(store, "alice", null, result.at), null);
  assert.deepEqual(await finishedNotice(store, "bob", null, result.at), {
    roomId: "room",
    seat: "B",
    result,
  });
});

test("T20 同一IDは勝敗だけでなく対象卓・予約・時刻・全結果が同じ再送だけを受け付ける", async () => {
  using db = fixture();
  const store = sqlite(db);
  await finishMatch(store, "room", "match", members, result);
  const attempts: Array<[string, typeof members, FinishedResult]> = [
    ["other-room", members, result],
    ["room", { ...members, A: { ...members.A, reservationId: "other" } }, result],
    ["room", { A: members.B, B: members.A }, result],
    ["room", members, { ...result, at: result.at + 1 }],
    ["room", members, { ...result, points: { A: 121000, B: 79000 } }],
    ["room", members, { ...result, wins: { ...result.wins, A: 3 } }],
    ["room", members, { ...result, chombos: { ...result.chombos, B: 2 } }],
    ["room", members, { ...result, durationMs: result.durationMs + 1 }],
    ["room", members, { ...result, kind: "surrender" }],
    ["room", members, { ...result, loser: "B" }],
  ];
  for (const [room, matchMembers, matchResult] of attempts)
    await assert.rejects(finishMatch(store, room, "match", matchMembers, matchResult));
  await finishMatch(store, "room", "match", members, result);
  assert.deepEqual(counts(db), { seats: 0, receipts: 1, notices: 2 });
  assert.deepEqual(await finishedNotice(store, "alice", null, result.at), {
    roomId: "room",
    seat: "A",
    result,
  });
});

test("T20 過去に戦績だけ登録され全結果を照合できない対戦は席を解放しない", async () => {
  using db = fixture();
  const store = sqlite(db);
  await recordResult(store, {
    kind: "valid",
    matchId: "match",
    players: { A: "alice", B: "bob" },
    winner: "B",
  });
  for (let i = 0; i < 2; i++)
    await assert.rejects(finishMatch(store, "room", "match", members, result), /UNIQUE/);
  assert.deepEqual(counts(db), { seats: 2, receipts: 1, notices: 0 });
});

test("T20 同じ結果の並行再送は両者をそれぞれ1回だけ反映する", async () => {
  using db = fixture();
  const store = sqlite(db);
  await Promise.all(
    Array.from({ length: 12 }, () => finishMatch(store, "room", "match", members, result)),
  );
  assert.deepEqual(counts(db), { seats: 0, receipts: 1, notices: 2 });
  assert.equal(
    db.prepare("SELECT losses FROM player_stats WHERE player_id = 'alice'").get()?.losses,
    1,
  );
  assert.equal(db.prepare("SELECT wins FROM player_stats WHERE player_id = 'bob'").get()?.wins, 1);
});

test("T20 結果の決着に従い、点数と逆の降参・切断負けと合意引き分けを反映する", async () => {
  for (const [finished, alice, bob] of [
    [{ ...result, kind: "surrender", loser: "B" }, [1, 0, 0], [0, 1, 0]],
    [{ ...result, kind: "settled", loser: "A" }, [0, 1, 0], [1, 0, 0]],
    [{ ...result, kind: "settled", loser: null }, [0, 0, 1], [0, 0, 1]],
  ] as Array<[FinishedResult, number[], number[]]>) {
    using db = fixture();
    await finishMatch(sqlite(db), "room", "match", members, finished);
    const rows = db
      .prepare("SELECT wins, losses, draws FROM player_stats ORDER BY player_id")
      .all();
    assert.deepEqual([rows[0].wins, rows[0].losses, rows[0].draws], alice);
    assert.deepEqual([rows[1].wins, rows[1].losses, rows[1].draws], bob);
  }
});

test("T20 反映が確定するまで次の席を取れず、勝・敗・勝の連勝は1", async () => {
  using db = fixture();
  const store = sqlite(db);
  const win: FinishedResult = { ...result, kind: "surrender", loser: "B" };
  await finishMatch(store, "room", "first", members, win);
  const second = reserve(db, "second-room", "ra2", "rb2", "000002");
  await assert.rejects(
    finishMatch(
      sqlite(db, { sql: /INSERT INTO match_results/, when: "after" }),
      "second-room",
      "second",
      second,
      result,
    ),
    /response lost/,
  );
  assert.throws(() => reserve(db, "third-room", "ra3", "rb3", "000003"), /UNIQUE/);
  await finishMatch(store, "second-room", "second", second, result);
  const third = reserve(db, "third-room", "ra3", "rb3", "000003");
  await finishMatch(store, "third-room", "third", third, win);
  await finishMatch(store, "second-room", "second", second, result);
  assert.deepEqual(
    {
      ...db
        .prepare(
          "SELECT wins, losses, streak, best_streak FROM player_stats WHERE player_id = 'alice'",
        )
        .get(),
    },
    { wins: 2, losses: 1, streak: 1, best_streak: 1 },
  );
});

test("T10 終了通知は結果に対応する卓IDを返す", async () => {
  using db = fixture();
  const store = sqlite(db);
  await finishMatch(store, "room", "match", members, result);
  const notice = await finishedNotice(store, "alice", null, result.at);
  assert.equal(notice?.roomId, "room");
  assert.equal(await finishedNotice(store, "bob", "other", result.at), null);
});

test("通知は本人の最新1件のみ、対象卓または無指定で終了から30分未満に限る", async () => {
  using db = fixture();
  const store = sqlite(db);
  await finishMatch(store, "room", "match", members, result);
  const expected = { roomId: "room", seat: "A", result };
  assert.equal(await finishedNotice(store, "alice", null, result.at - 1), null);
  assert.deepEqual(await finishedNotice(store, "alice", null, result.at), expected);
  assert.deepEqual(
    await finishedNotice(store, "alice", "room", result.at + 30 * 60_000 - 1),
    expected,
  );
  assert.equal(await finishedNotice(store, "alice", "room", result.at + 30 * 60_000), null);
  assert.equal(await finishedNotice(store, "alice", "other", result.at), null);
  assert.equal(await finishedNotice(store, "outsider", null, result.at), null);
});

function cleanupStore(db: DatabaseSync) {
  for (const file of [
    "passkeys",
    "challenges",
    "seat-login",
    "key-management",
    "deletion",
    "retention",
    "room-mode",
    "capacity",
    "next-hand",
    "rematch",
  ])
    db.exec(readFileSync(new URL(`./${file}.sql`, import.meta.url), "utf8"));
  return {
    ...sqlite(db),
    async batch(statements: { run(): Promise<void> }[]) {
      for (const statement of statements) await statement.run();
    },
  };
}

test("T20/T22 終了から30分で通知だけを回収し、遅着した再送で復活させない", async () => {
  for (const invalid of [false, true]) {
    using db = fixture();
    const store = sqlite(db);
    const finish = () =>
      invalid
        ? releaseInvalid(store, "room", ["ra", "rb"], result.at)
        : finishMatch(store, "room", "match", members, result);
    await finish();
    const stats = db.prepare("SELECT * FROM player_stats ORDER BY player_id");
    const before = stats.all();
    const table = invalid ? "invalid_notices" : "finished_notices";
    const notices = db.prepare(`SELECT count(*) AS n FROM ${table}`);
    const cleanup = cleanupStore(db);
    const expiry = result.at + 30 * 60_000;
    await purgeExpired(cleanup, expiry - 1);
    assert.equal(notices.get()?.n, 2);
    await purgeExpired(cleanup, expiry);
    assert.equal(notices.get()?.n, 0);
    reserve(db, "room", "next-a", "next-b", "000002");
    await finish();
    assert.equal(notices.get()?.n, 0);
    assert.deepEqual(counts(db), { seats: 2, receipts: invalid ? 0 : 1, notices: 0 });
    assert.deepEqual(stats.all(), before);
  }
});

test("T20 予約中の人の通知が先頭に並んでも、次の32件ずつを回収する", async () => {
  using db = fixture();
  const store = cleanupStore(db);
  db.exec(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<65)
    INSERT INTO players SELECT 'p'||i, '東', 1 FROM seq;
    INSERT INTO invalid_notices (player_id, room_id, ended_at)
      SELECT player_id, 'old', CAST(substr(player_id, 2) AS INTEGER) FROM players WHERE player_id LIKE 'p%';
    INSERT INTO seat_reservations (player_id, reservation_id, room_id, seat, expires_at)
      SELECT player_id, player_id, player_id, 'B', 0 FROM invalid_notices ORDER BY ended_at LIMIT 32`);
  const notices = db.prepare("SELECT count(*) AS n, max(ended_at) AS last FROM invalid_notices");
  for (const [n, last] of [
    [33, 65],
    [32, 32],
    [32, 32],
  ]) {
    await purgeExpired(store, 2_000_000);
    assert.deepEqual({ ...notices.get() }, { n, last });
  }
  assert.equal(counts(db).seats, 34);
});

test("T22 障害無効の応答が失われても再送で新しい席や前の戦績を変更しない", async () => {
  using db = fixture();
  const store = sqlite(db);
  await finishMatch(store, "room", "first", members, result);
  reserve(db, "room2", "ra2", "rb2", "000002");
  const stats = db.prepare("SELECT * FROM player_stats ORDER BY player_id");
  const before = stats.all();
  const lost = sqlite(db, { sql: /INSERT OR REPLACE INTO invalid_notices/, when: "after" });
  await assert.rejects(
    releaseInvalid(lost, "room2", ["ra2", "rb2"], result.at, "serviceFailure"),
    /response lost/,
  );
  reserve(db, "room3", "ra3", "rb3", "000003");
  await releaseInvalid(store, "room2", ["ra2", "rb2"], result.at, "serviceFailure");
  assert.deepEqual(counts(db), { seats: 2, receipts: 1, notices: 0 });
  assert.deepEqual(stats.all(), before);
  for (const player of ["alice", "bob"]) {
    assert.deepEqual(await invalidNotice(store, player, "room2", result.at), {
      kind: "invalid",
      reason: "serviceFailure",
      at: result.at,
    });
  }
});

test("T23 有効・無効をまたいだ直近の通知だけを残し、古い再送では更新しない", async () => {
  using db = fixture();
  const store = sqlite(db);
  await finishMatch(store, "room", "first", members, result);
  reserve(db, "room2", "ra2", "rb2", "000002");
  await releaseInvalid(store, "room2", ["ra2", "rb2"], result.at);
  await finishMatch(store, "room", "first", members, result);
  assert.equal(await finishedNotice(store, "alice", null, result.at), null);
  assert.ok(await invalidNotice(store, "alice", "room2", result.at));
  const next = reserve(db, "room3", "ra3", "rb3", "000003");
  await finishMatch(store, "room3", "third", next, result);
  await releaseInvalid(store, "room2", ["ra2", "rb2"], result.at);
  assert.equal(await invalidNotice(store, "alice", "room2", result.at), null);
  assert.deepEqual(await finishedNotice(store, "alice", null, result.at), {
    roomId: "room3",
    seat: "A",
    result,
  });
});

test("通知は終了結果の定義済み項目だけを返す", async () => {
  using db = fixture();
  const store = sqlite(db);
  const richer = {
    ...result,
    points: { ...result.points, privateData: "hidden" },
    privateData: "hidden",
  };
  await finishMatch(store, "room", "match", members, richer);
  assert.deepEqual(await finishedNotice(store, "alice", null, result.at), {
    roomId: "room",
    seat: "A",
    result,
  });
});

test("不正な勝敗・数値・本人の重複は戦績と席に触れる前に拒否する", async () => {
  using db = fixture();
  const store = sqlite(db);
  for (const invalid of [
    { ...result, loser: null },
    { ...result, at: Number.NaN },
    { ...result, durationMs: -1 },
    { ...result, wins: { A: -1, B: 0 } },
    { ...result, points: { A: Infinity, B: 0 } },
    { ...result, points: { A: 100000, B: 99000 } },
    { ...result, points: { A: 99999, B: 100001 } },
    { ...result, points: { A: -1000, B: 201000 } },
    { ...result, kind: "settled" as const, points: { A: 201000, B: -1000 } },
  ])
    await assert.rejects(
      finishMatch(store, "room", "match", members, invalid),
      /Invalid finished match/,
    );
  await assert.rejects(
    finishMatch(
      store,
      "room",
      "match",
      { ...members, B: { ...members.B, playerId: "alice" } },
      result,
    ),
    /Invalid finished match/,
  );
  assert.deepEqual(counts(db), { seats: 2, receipts: 0, notices: 0 });
});
