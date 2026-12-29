import assert from "node:assert/strict";
import { test } from "node:test";
import { chooseRandom, createHandRandomness } from "./random.ts";

test("候補3件の抽選で余りが生じる範囲を棄却してから選ぶ", (t) => {
  const samples = [0xffff_ffff, 1];
  t.mock.method(crypto, "getRandomValues", (buffer: Uint32Array) => {
    assert(buffer instanceof Uint32Array);
    const sample = samples.shift();
    assert(sample !== undefined);
    buffer[0] = sample;
    return buffer;
  });

  assert.equal(chooseRandom(["A", "B", "C"]), "B");
  assert.deepEqual(samples, []);
});

test("抽選の全候補数・全位置と棄却境界を扱う", (t) => {
  const samples: number[] = [];
  t.mock.method(crypto, "getRandomValues", (buffer: Uint32Array) => {
    assert(buffer instanceof Uint32Array);
    const sample = samples.shift();
    assert(sample !== undefined);
    buffer[0] = sample;
    return buffer;
  });

  for (let length = 1; length <= 36; length++) {
    const choices = Array.from({ length }, (_, index) => index);
    const limit = 2 ** 32 - (2 ** 32 % length);
    samples.push(...choices);
    for (const choice of choices) assert.equal(chooseRandom(choices), choice);
    samples.push(0, length - 1, limit - length, limit - 1);
    assert.equal(chooseRandom(choices), 0);
    assert.equal(chooseRandom(choices), length - 1);
    assert.equal(chooseRandom(choices), 0);
    assert.equal(chooseRandom(choices), length - 1);
    if (limit < 2 ** 32) {
      samples.push(limit, 0xffff_ffff, length - 1);
      assert.equal(chooseRandom(choices), length - 1);
    }
    assert.deepEqual(
      choices,
      Array.from({ length }, (_, index) => index),
    );
    assert.deepEqual(samples, []);
  }
});

test("起家とT18の合法な実牌候補から各候補を選べる", (t) => {
  const samples = [0, 1, 0, 1, 2];
  t.mock.method(crypto, "getRandomValues", (buffer: Uint32Array) => {
    assert(buffer instanceof Uint32Array);
    const sample = samples.shift();
    assert(sample !== undefined);
    buffer[0] = sample;
    return buffer;
  });
  const legalTiles = [1, 8, 35];
  assert.equal(chooseRandom(["A", "B"]), "A");
  assert.equal(chooseRandom(["A", "B"]), "B");
  assert.deepEqual(
    legalTiles.map(() => chooseRandom(legalTiles)),
    legalTiles,
  );
  assert.deepEqual(samples, []);
});

test("空・欠落・重複した候補は乱数を使わず拒否する", (t) => {
  t.mock.method(crypto, "getRandomValues", () => {
    throw new Error("unexpected random request");
  });
  assert.throws(() => chooseRandom([]), RangeError);
  assert.throws(() => chooseRandom([3, 3]), /Duplicate candidates/);
  assert.throws(() => chooseRandom(["A", "B", "A"]), /Duplicate candidates/);
  const sparse: number[] = [];
  sparse[1] = 1;
  sparse[2] = 2;
  assert.throws(() => chooseRandom(sparse), /Missing candidate/);
});

test("T01/T12 山順と無関係に実牌IDを添字として不透明IDを対応させる", (t) => {
  let samePosition = true;
  let shuffleCalls = 0;
  let nextId = 0;
  t.mock.method(crypto, "getRandomValues", (buffer: Uint32Array | Uint8Array) => {
    if (buffer instanceof Uint32Array) {
      buffer[0] = samePosition ? 35 - shuffleCalls : 0;
      shuffleCalls++;
    } else {
      assert.equal(buffer.length, 16);
      buffer.fill(nextId++);
    }
    return buffer;
  });

  const identity = createHandRandomness();
  assert.equal(shuffleCalls, 35);
  samePosition = false;
  shuffleCalls = 0;
  nextId = 0;
  const shifted = createHandRandomness();

  assert.deepEqual(
    identity.order,
    Array.from({ length: 36 }, (_, index) => index),
  );
  assert.deepEqual(shifted.order, [...identity.order.slice(1), 0]);
  assert.deepEqual(identity.tileIds, shifted.tileIds);
  assert.deepEqual(
    identity.tileIds,
    Array.from({ length: 36 }, (_, id) => id.toString(16).padStart(2, "0").repeat(16)),
  );
  assert.equal(shuffleCalls, 35);
});

test("洗牌の各段階でそれぞれの候補数に応じた棄却境界を使う", (t) => {
  const samples: number[] = [];
  for (let index = 35; index > 0; index--) {
    const length = index + 1;
    const limit = 2 ** 32 - (2 ** 32 % length);
    if (limit < 2 ** 32) samples.push(limit, 0xffff_ffff);
    samples.push(index);
  }
  let nextId = 0;
  t.mock.method(crypto, "getRandomValues", (buffer: Uint32Array | Uint8Array) => {
    if (buffer instanceof Uint32Array) {
      const sample = samples.shift();
      assert(sample !== undefined);
      buffer[0] = sample;
    } else {
      buffer.fill(nextId++);
    }
    return buffer;
  });

  const { order } = createHandRandomness();
  assert.deepEqual(
    order,
    Array.from({ length: 36 }, (_, index) => index),
  );
  assert.deepEqual(samples, []);
  assert.equal(nextId, 36);
});

test("不透明IDの衝突は棄却して再生成する", (t) => {
  let idCalls = 0;
  t.mock.method(crypto, "getRandomValues", (buffer: Uint32Array | Uint8Array) => {
    if (buffer instanceof Uint32Array) buffer[0] = 0;
    else buffer.fill(Math.max(0, idCalls++ - 1));
    return buffer;
  });

  const { tileIds } = createHandRandomness();
  assert.equal(idCalls, 37);
  assert.equal(new Set(tileIds).size, 36);
  assert.equal(tileIds[0], "00".repeat(16));
  assert.equal(tileIds[1], "01".repeat(16));
  assert.equal(tileIds[35], "23".repeat(16));
});

test("乱数源が失敗したときは代替せずエラーを返す", (t) => {
  const failure = new Error("random source failed");
  let failIndex = true;
  t.mock.method(crypto, "getRandomValues", (buffer: Uint32Array | Uint8Array) => {
    if (failIndex || buffer instanceof Uint8Array) throw failure;
    buffer[0] = 0;
    return buffer;
  });
  assert.throws(
    () => chooseRandom(["A", "B"]),
    (error) => error === failure,
  );
  assert.throws(
    () => createHandRandomness(),
    (error) => error === failure,
  );
  failIndex = false;
  assert.throws(
    () => createHandRandomness(),
    (error) => error === failure,
  );
});

test("実乱数で36枚の置換と固定長・局内一意なIDを生成できる", () => {
  for (let attempt = 0; attempt < 8; attempt++) {
    const { order, tileIds } = createHandRandomness();
    assert.deepEqual(
      [...order].sort((a, b) => a - b),
      Array.from({ length: 36 }, (_, index) => index),
    );
    assert.deepEqual(
      [order.slice(0, 13).length, order.slice(13, 26).length, order.slice(26).length],
      [13, 13, 10],
    );
    for (let rank = 0; rank < 9; rank++) {
      assert.equal(order.filter((id) => Math.floor(id / 4) === rank).length, 4);
    }
    assert.equal(tileIds.length, 36);
    assert.equal(new Set(tileIds).size, 36);
    assert(tileIds.every((id) => /^[0-9a-f]{32}$/.test(id)));
    const restored = JSON.parse(JSON.stringify({ order, tileIds })) as {
      order: number[];
      tileIds: string[];
    };
    assert.deepEqual(restored, { order, tileIds });
    for (const id of order) assert.equal(restored.tileIds.indexOf(tileIds[id]), id);
    assert(["A", "B"].includes(chooseRandom(["A", "B"])));
    assert([0, 17, 35].includes(chooseRandom([0, 17, 35])));
  }
});
