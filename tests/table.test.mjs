import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const origin = "http://127.0.0.1:8787";
const directory = mkdtempSync(join(tmpdir(), "chinitsu-table-"));
let server;
const sockets = new Set();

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

async function post(path, body, cookie = "", status = 200) {
  const response = await fetch(`${origin}/api/${path}`, {
    method: "POST",
    redirect: "error",
    headers: {
      Origin: origin,
      "Content-Type": "application/json",
      "X-Chinitsu": "1",
      Cookie: cookie,
    },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, status, `${body.type}: HTTP ${response.status}`);
  return response;
}

async function guest(nickname) {
  const registered = await post("session", { type: "guest", nickname }, "", 201);
  const cookie = registered.headers.get("Set-Cookie").split(";", 1)[0];
  const { sessionId } = await registered.json();
  const call = async (type, fields = {}, status = 200) =>
    (await post("room", { type, sessionId, ...fields }, cookie, status)).json();
  function connect(roomId, previous = null) {
    const ws = new WebSocket(`ws://127.0.0.1:8787/api/socket`, {
      headers: { Origin: origin, Cookie: cookie },
      protocols: [
        "chinitsu-v1",
        `s.${sessionId}`,
        `r.${roomId}`,
        previous === null ? "open" : `g.${previous}`,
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
    async function next(type) {
      while (!messages.length) {
        if (ws.readyState === WebSocket.CLOSED) throw Error(`closed before ${type}`);
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(Error(`missing ${type}`)), 4000);
          wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      }
      const msg = messages.shift();
      assert.equal(msg.type, type);
      return msg;
    }
    return { next, close: () => ws.close(), send: (input) => ws.send(JSON.stringify(input)) };
  }
  return { call, connect };
}

async function start() {
  const A = await guest("東"),
    B = await guest("西");
  const { room, invitation } = await A.call("create");
  const roomId = room.roomId;
  const { preview } = await B.call("preview", { invite: { token: invitation.token } });
  assert.equal(preview.roomId, roomId);
  assert.equal((await B.call("refresh")).room, null);
  const joined = await B.call("join", { roomId, invite: { code: invitation.code } });
  const revision = joined.room.revision;
  assert.equal(joined.room.seat, "B");
  assert.equal(joined.room.names.A, "東");
  const a = A.connect(roomId),
    b = B.connect(roomId);
  await Promise.all([a.next("lobby"), b.next("lobby")]);
  await A.call("ready", { roomId, revision });
  await Promise.all([a.next("lobby"), b.next("lobby")]);
  await B.call("ready", { roomId, revision });
  const [left, right] = await Promise.all([a.next("snapshot"), b.next("snapshot")]);
  assert.equal(left.snapshot.board.seat, "A");
  assert.equal(right.snapshot.board.seat, "B");
  assert.equal(left.snapshot.decision.receiptId, right.snapshot.decision.receiptId);
  assert.ok(!JSON.stringify(right).includes(left.snapshot.board.hand.concealed[0].id));
  const dealer = left.snapshot.board.dealer;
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
  };
}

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
  next.send(input);
  assert.ok(JSON.stringify(await next.next("snapshot")) === JSON.stringify(mine));
  next.close();
  other.close();
});

test("T10 退出で準備を解除し、削除後に両者の席と招待を残さない", async () => {
  const A = await guest("北");
  const B = await guest("南");
  const { room, invitation } = await A.call("create");
  const { roomId } = room;
  const invite = { token: invitation.token };
  const joined = await B.call("join", { roomId, invite });
  const revision = joined.room.revision;
  await A.call("ready", { roomId, revision });
  await B.call("leave", { roomId, revision });
  const reopened = await B.call("join", { roomId, invite });
  assert.deepEqual(reopened.room.ready, { A: false, B: false });
  await A.call("ready", { roomId, revision }, 409);
  await A.call("leave", { roomId, revision: reopened.room.revision });
  for (const client of [A, B]) assert.equal((await client.call("refresh")).room, null);
  await B.call("preview", { invite }, 404);
});

test("T23 両者の接続を閉じて10秒経過後に卓の無効を確認する", async () => {
  const { roomId, host, visitor, a, b } = await start();
  a.close();
  b.close();
  await delay(11_000);
  const resumed = host.connect(roomId);
  const { result } = await resumed.next("ended");
  assert.equal(result.kind, "invalid");
  assert.equal(result.reason, "bothMissing");
  for (const client of [host, visitor]) {
    assert.ok((await client.call("refresh")).room === null, "invalid seat not released");
    assert.equal((await client.call("create")).room.seat, "A");
  }
});
