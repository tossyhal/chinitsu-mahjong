export type HandRandomness = {
  order: readonly number[];
  tileIds: readonly string[];
};

const RANDOM_RANGE = 2 ** 32;

/**
 * order は配牌と山の順序、tileIds[内部実牌ID] はその牌の不透明ID。
 * 両方を局内で保存し、秘密の対応表そのものは送らず許可された牌のIDだけを個別に公開する。
 */
export function createHandRandomness(): HandRandomness {
  const order = Array.from({ length: 36 }, (_, id) => id);
  for (let index = order.length - 1; index > 0; index--) {
    const selected = randomIndex(index + 1);
    [order[index], order[selected]] = [order[selected], order[index]];
  }

  const tileIds: string[] = [];
  const used = new Set<string>();
  while (tileIds.length < order.length) {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    const id = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    if (!used.has(id)) {
      used.add(id);
      tileIds.push(id);
    }
  }
  return { order, tileIds };
}

function randomIndex(length: number): number {
  const limit = RANDOM_RANGE - (RANDOM_RANGE % length);
  const sample = new Uint32Array(1);
  do {
    crypto.getRandomValues(sample);
  } while (sample[0] >= limit);
  return sample[0] % length;
}

/** 候補は呼び出し元が合法性を確認し、重複なく渡す。結果の保存も呼び出し元の責務。 */
export function chooseRandom<T>(choices: readonly T[]): T {
  if (choices.length === 0) throw new RangeError("No candidates");
  for (let index = 0; index < choices.length; index++) {
    if (!Object.hasOwn(choices, index)) throw new Error("Missing candidate");
  }
  if (new Set(choices).size !== choices.length) throw new Error("Duplicate candidates");
  return choices[randomIndex(choices.length)];
}
