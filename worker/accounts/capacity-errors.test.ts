import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CapacityUnavailable,
  isGuestCapacityError,
  isRematchCapacityError,
  isRoomCapacityError,
} from "./admission.ts";

test("capacity errors retain their distinct matching rules", () => {
  const cases: [unknown, boolean, boolean, boolean][] = [
    [new CapacityUnavailable(), false, true, false],
    [new CapacityUnavailable("guest capacity reached"), true, true, false],
    [new Error("D1_ERROR: guest capacity reached: SQLITE_CONSTRAINT"), true, false, false],
    [new Error("D1_ERROR: room capacity reached: SQLITE_CONSTRAINT"), false, true, false],
    [new Error("rematch capacity reached"), false, false, true],
    [
      new Error("D1_ERROR: rematch capacity reached: SQLITE_CONSTRAINT: detail"),
      false,
      false,
      true,
    ],
    [new Error("rematch capacity reached: storage unavailable"), false, false, false],
    [new Error("prefix rematch capacity reached"), false, false, false],
    [new Error("capacity reached"), false, false, false],
    [{ message: "guest capacity reached" }, false, false, false],
    ["room capacity reached", false, false, false],
    [null, false, false, false],
  ];
  for (const [error, guest, room, rematch] of cases) {
    assert.equal(isGuestCapacityError(error), guest);
    assert.equal(isRoomCapacityError(error), room);
    assert.equal(isRematchCapacityError(error), rematch);
  }
});
