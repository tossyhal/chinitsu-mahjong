use super::{Action, ChomboReason, MeldKind, Outcome, Phase, Round, Seat, Seat::*, Tile};
use crate::tiles::Deal;

fn pending_kan(responder: Seat, riichi: bool, complete: bool) -> (Round, [Tile; 36]) {
    let order = [
        0, 1, 4, 5, 8, 9, 12, 13, 20, 21, 24, 25, 28, 2, 3, 14, 15, 16, 17, 18, 22, 23, 26, 29, 30,
        32, 19, 6, 10, 7, 11, 27, 31, 33, 34, 35,
    ]
    .map(|id| Tile::new(id).unwrap());
    let mut deal = order;
    if !complete {
        deal.swap(12, 31);
    }
    if responder == Second {
        deal[..26].rotate_left(13);
        deal[26..30].rotate_right(1);
    }
    let mut round = Round::start(Deal::new(deal).unwrap(), First, [100_000; 2], 0, 0).unwrap();
    if responder == Second {
        round = round.apply(First, Action::Discard(order[29])).unwrap();
        round = round.apply(Second, Action::Pass).unwrap();
    }
    let declarer = responder.other();
    let discard = if riichi {
        Action::Riichi
    } else {
        Action::Discard
    };
    for (seat, action) in [
        (responder, Action::Discard(order[26])),
        (declarer, Action::Pon([order[17], order[18]])),
        (declarer, Action::Discard(order[25])),
        (responder, Action::Pass),
        (responder, discard(order[27])),
        (declarer, Action::Pass),
        (
            declarer,
            Action::AddedKan {
                tile: order[19],
                pon: 0,
            },
        ),
    ] {
        round = round.apply(seat, action).unwrap();
    }
    (round, order)
}

#[test]
fn t05_t19_ron_on_added_kan_is_always_a_false_declaration() {
    for responder in [First, Second] {
        for (riichi, complete) in [(false, false), (false, true), (true, true)] {
            let (round, order) = pending_kan(responder, riichi, complete);
            let declarer = responder.other();
            let player = round.player(responder);
            assert_eq!(player.waits().contains(&order[19].rank()), complete);
            assert!(player.river()[0].claimed);
            assert_eq!(
                player.river()[0].tile,
                round.player(declarer).melds()[0].tiles[0]
            );
            assert_eq!(player.river()[0].tile.rank(), order[19].rank());
            assert_eq!(player.ippatsu, riichi);

            let ron = round.apply(responder, Action::Ron).unwrap();
            assert_eq!(
                ron.phase(),
                &Phase::Ended(Outcome::Chombo {
                    offender: responder,
                    reason: ChomboReason::InvalidRon,
                    payment: if responder == First { 48_000 } else { 32_000 },
                })
            );
            assert_eq!(ron.deposits(), 0);
            assert_eq!(ron.player(responder), player);
            assert_eq!(ron.player(declarer), round.player(declarer));
            assert!(ron.wall == round.wall);
            assert!(ron.inventory_is_valid());

            let passed = round.apply(responder, Action::Pass).unwrap();
            assert_eq!(passed.player(declarer).melds()[0].kind, MeldKind::AddedKan);
            assert_eq!(passed.player(declarer).drawn(), round.wall.back().copied());
            assert!(!passed.player(responder).ippatsu);
            assert!(passed.inventory_is_valid());
        }
    }
}

#[test]
fn t18_passing_on_an_added_kan_sets_temporary_furiten_until_own_discard() {
    // The claimed 5 also makes any ron fail independently, so only an internal
    // check can distinguish the two causes of furiten.
    let (mut round, order) = pending_kan(First, false, true);
    assert_eq!(round.player(First).waits(), [5, 8]);
    assert!(!round.player(First).temporary_furiten);
    round = round.apply(First, Action::Pass).unwrap();
    assert!(round.player(First).temporary_furiten);
    round = round.apply(Second, Action::Discard(order[23])).unwrap();
    assert!(round.player(First).temporary_furiten);
    round = round.apply(First, Action::Pass).unwrap();
    let drawn = round.player(First).drawn().unwrap();
    round = round.apply(First, Action::Discard(drawn)).unwrap();
    assert!(!round.player(First).temporary_furiten);
}
