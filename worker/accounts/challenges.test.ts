import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test } from "node:test";
import { URL } from "node:url";
import { challengeLifetime, consumeChallenge, issueChallenge } from "./challenges.ts";

function setup() {
  const db = new DatabaseSync(":memory:");
  for (const file of ["guests", "challenges"]) {
    db.exec(readFileSync(new URL(`./${file}.sql`, import.meta.url), "utf8"));
  }
  db.exec("INSERT INTO players VALUES ('a', '東', 1), ('b', '南', 1)");
  return {
    db,
    prepare(sql: string) {
      const statement = db.prepare(sql);
      return {
        bind(...values: SQLInputValue[]) {
          return {
            async first<T>() {
              const row = statement.get(...values);
              return row ? ({ ...row } as T) : null;
            },
          };
        },
      };
    },
    [Symbol.dispose]() {
      db.close();
    },
  };
}

const guest = {
  playerId: "a",
  nickname: "東",
  nicknameVersion: 0,
  sessionId: "s",
  generation: 1,
  expiresAt: 999999,
};
const registration = { challenge: "first", user: { id: "handle" } };

test("T21 用途・本人・世代・セッション・発行値が一致すると一度だけ使える", async () => {
  using store = setup();
  assert.ok(await issueChallenge(store, guest, registration, 0));
  for (const other of [{ playerId: "b" }, { generation: 2 }, { sessionId: "other" }]) {
    assert.equal(
      await consumeChallenge(store, { ...guest, ...other }, "register", "first", 1),
      null,
    );
  }
  assert.equal(await consumeChallenge(store, guest, "login", "first", 1), null);
  assert.equal(await consumeChallenge(store, guest, "register", "other", 1), null);
  const consume = () => consumeChallenge(store, guest, "register", "first", challengeLifetime - 1);
  assert.deepEqual(await Promise.all([consume(), consume()]), [{ userHandle: "handle" }, null]);
  assert.equal(await issueChallenge(store, guest, registration, 2999), false);
  assert.ok(await issueChallenge(store, guest, { challenge: "second" }, 3000));
  assert.equal(await consumeChallenge(store, guest, "register", "first", 3001), null);
  assert.equal(
    await consumeChallenge(store, guest, "login", "second", 3000 + challengeLifetime),
    null,
  );
});

test("T13 未認証のログインは一時セッションで分離し、期限切れを次の発行で回収する", async () => {
  using store = setup();
  const owner = { anonymous: "s" };
  assert.ok(await issueChallenge(store, owner, { challenge: "login" }, 0));
  assert.equal(await consumeChallenge(store, guest, "login", "login", 1), null);
  assert.equal(await consumeChallenge(store, { anonymous: "other" }, "login", "login", 1), null);
  assert.deepEqual(await consumeChallenge(store, owner, "login", "login", 1), { userHandle: null });
  assert.ok(await issueChallenge(store, guest, registration, challengeLifetime));
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM passkey_challenges").get()?.n, 1);
  store.db.exec("DELETE FROM players WHERE player_id = 'a'");
  assert.equal(
    await consumeChallenge(store, guest, "register", "first", challengeLifetime + 1),
    null,
  );
});
