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
   tiles. `Pass` responds to a discard and draws if the wall is nonempty.
4. Inspect `Outcome` only after it is produced. Every `Win` settles immediately.
   `Scoring::Normal` gives the yaku and total han (including counted yakuman);
   `Scoring::Settled` gives actual yakuman and their combined multiplier. Both
   report the opponent's `payment` including honba and the winner's additional
   `deposits`, in points. Do not apply them again. Chombo refunds only the
   current round's deposits. `ExhaustiveDraw` has no tenpai settlement yet.

`WinningShape` records the highest-paying interpretation, with ties resolved
by §5.1. Ranks are 1–9. Standard hands list the pair and four sorted melds,
including calls. The winning group is the pair or a zero-based meld index.
For seven pairs, `winning_pair` indexes the sorted ranks. The shape does not
own physical tiles: a ron tile remains in the discarder’s river.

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

- Normal and seven-pairs winning shapes and waits, closed or with chi/pon;
  physical tile and point conservation; draw/discard; riichi response order;
  ron/tsumo declarations; discard, temporary and riichi furiten; chi/pon,
  including kuikae; basic chombo and deposit refund.
- Scoring covers the §5.1 yaku reachable without kan. It considers every
  decomposition and winning-tile assignment, including seven pairs, and
  tracks ippatsu through the next draw unless a call interrupts it.
- Kan, rinshan, chankan, post-riichi kan, exhaustive-draw declarations and
  settlement, next-round/match progression, clocks, networking, random
  shuffling and persistent serialization are not implemented in this crate.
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
