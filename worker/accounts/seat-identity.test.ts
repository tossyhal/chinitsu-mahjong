import assert from "node:assert/strict";
import { test } from "node:test";
import { confirmSeat, releaseSeat, type SeatIdentity } from "./seats.ts";

test("confirm and release need only the four matching reservation keys", async () => {
  const identity: SeatIdentity = {
    playerId: "player",
    roomId: "room",
    seat: "B",
    reservationId: "reservation",
  };
  const calls: { sql: string; values: (string | number | Uint8Array | null)[] }[] = [];
  let found = true;
  const db = {
    prepare(sql: string) {
      return {
        bind(...values: (string | number | Uint8Array | null)[]) {
          calls.push({ sql, values });
          return {
            async first<T>() {
              return found ? ({} as T) : null;
            },
          };
        },
      };
    },
  };
  assert.equal(await confirmSeat(db, identity), true);
  found = false;
  assert.equal(await releaseSeat(db, identity), false);
  assert.deepEqual(calls, [
    {
      sql: "UPDATE seat_reservations SET confirmed = 1 WHERE player_id = ? AND room_id = ? AND seat = ? AND reservation_id = ? RETURNING reservation_id",
      values: ["player", "room", "B", "reservation"],
    },
    {
      sql: "DELETE FROM seat_reservations WHERE player_id = ? AND room_id = ? AND seat = ? AND reservation_id = ? RETURNING reservation_id",
      values: ["player", "room", "B", "reservation"],
    },
  ]);
});
