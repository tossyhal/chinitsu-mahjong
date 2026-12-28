# Chinitsu rules engine — initial subset

This crate is server-only and is **not a complete game engine**. `Round` contains
both hands, the wall and private furiten state. Do not ship it or its debug
output to clients. Internal `Tile` IDs reveal their rank; a network protocol
must use separate opaque identifiers and construct an allowlisted view.

## Calling the engine

1. The trusted server supplies an unbiased, cryptographically shuffled
   permutation of all 36 `Tile` IDs. `Deal::new` rejects duplicate IDs and
   exposes the 13 + 13 + 10 deal. The crate does not generate randomness.
2. `Round::start` validates balances and carried deposits, then performs the
   dealer's automatic first draw. `Seat::First` and `Seat::Second` identify the
   two positions; the dealer is supplied separately.
3. `Round::apply(seat, action)` returns a new state. The original is unchanged,
   including on error. `Phase` identifies the next decision. `Discard` and
   `Riichi` carry a physical `Tile`; `Chi` and `Pon` carry two distinct owned
   tiles. `OpenKan` takes three tiles in response to a discard. `ClosedKan`
   takes four after a draw. `AddedKan` takes one and a zero-based index into
   the player's entire `melds` list. `Pass` on a discard draws from the front
   of a nonempty wall. A completed kan draws from the back automatically.
4. Inspect `Outcome` only after it is produced. Every `Win` settles immediately.
   `Scoring::Normal` gives the yaku and total han (including counted yakuman);
   `Scoring::Settled` gives actual yakuman and their combined multiplier. Both
   report the opponent's `payment` including honba and the winner's additional
   `deposits`, in points. Do not apply them again. Chombo refunds only the
   current round's deposits.
5. For `ExhaustiveDraw`, call `match_play::settle_exhaustive_draw(&round, declarations)`
   once both seats have answered or timed out. The engine checks actual waits
   and forces disclosure for riichi. For wins and action penalties, use
   `settlement_from_round` instead. Call `advance` with the current mode,
   one-based hand number, dealer and honba to get `NextRound` or `Finished`.

`WinningShape` records the highest-paying interpretation, with ties resolved
by §5.1. Ranks are 1–9. Standard hands list the pair and four sorted melds,
including calls. A kan appears as a triplet in this shape but has four
physical IDs in `Meld::tiles`. A claimed discard is always the first ID. The winning
group is the pair or a zero-based meld index.
For seven pairs, `winning_pair` indexes the sorted ranks. The shape does not
own physical tiles: a ron tile remains in the discarder’s river.

`Phase::RobKan` leaves the pon, the selected tile, ippatsu and the wall
unchanged. Only the opponent may respond. `Pass` completes the kan; `Ron`
uses the same furiten check as a discard. Under §4.2 the opponent necessarily
discarded the tile claimed for the pon, and claimed discards count toward
furiten. Therefore a successful chankan is unreachable in this two-player
ruleset. A confirmed ron here is `InvalidRon`, not `InvalidKan`, and does
not draw a replacement tile. Always offer the response, regardless of waits.

`round::finalize(points, deposits)` computes final match balances and identifies
the seat below zero in the input, if any. It awards carried deposits to the
points leader, or splits them for a tie. Inputs must be in 1,000-point units,
with at most 200 deposits and a total of 200,000 points including deposits;
impossible or unrepresentable balances return `Error::InvalidBalances`.
It does not choose a winner: surrender and disconnection outcomes belong to the
table and are not recorded as bankruptcy. Only use its returned balances when
the match actually ends. If checking
`bankrupt` on a nonterminal settlement, retain the original points and deposits.
The table selects settled balances or the opening balances of an interrupted,
unsettled round and ensures finalization is persisted only once.

The table must authenticate the seat and enforce connection generation,
receipt/operation IDs, deadlines, retries, persistence and safe notifications
before or around these calls. The engine cannot distinguish a valid request
from a stale or duplicated network message on its own. Do not expose waits,
furiten, the wall, detailed engine errors or declaration validity to clients.

## Scope and limitations

- Normal and seven-pairs shapes, waits, physical tile and point conservation,
  riichi response order, ron/tsumo, furiten, chi/pon with kuikae, all three
  kan declarations, chombo and deposit refunds. After riichi, the drawn tile
  must complete a triplet fixed in every decomposition of every wait; the
  fourth copy must not itself be a wait.
- Scoring considers every decomposition and winning-tile assignment. Closed
  kans preserve menzen. All completed kans interrupt ippatsu. A last-tile
  rinshan excludes haitei but the subsequent discard can score houtei.
- The table owns declaration timing, agreement between players, fresh hand IDs,
  clocks, networking, random shuffling and persistent serialization.
- The [server-only Wasm adapter](../engine-wasm/README.md) runs the same
  engine. Use `mise run test-wasm` to compare native and Wasm replay.
- The crate does not decide which actions to display. The table and client must
  satisfy the no-hints and public-information rules independently.

Run from the repository root:

```sh
CARGO_BUILD_JOBS=2 cargo fmt --manifest-path engine/Cargo.toml --check
CARGO_BUILD_JOBS=2 cargo clippy --manifest-path engine/Cargo.toml --all-targets -- -D warnings
CARGO_BUILD_JOBS=2 cargo test --manifest-path engine/Cargo.toml
CARGO_BUILD_JOBS=2 cargo build --manifest-path engine/Cargo.toml --target wasm32-unknown-unknown
```
