use super::{Action, Round, Seat::*, Tile};
use crate::tiles::Deal;

#[test]
fn t18_passing_on_an_added_kan_sets_temporary_furiten_until_own_discard() {
    // First waits on 5 and 8. The claimed 5 also makes any ron fail independently,
    // so only an internal check can distinguish the two causes of furiten.
    let order = [
        0, 1, 4, 5, 8, 9, 12, 13, 20, 21, 24, 25, 28, 2, 3, 14, 15, 16, 17, 18, 22, 23, 26, 29, 30,
        32, 19, 6, 10, 7, 11, 27, 31, 33, 34, 35,
    ]
    .map(|id| Tile::new(id).unwrap());
    let mut round = Round::start(Deal::new(order).unwrap(), First, [100_000; 2], 0, 0).unwrap();
    for (seat, action) in [
        (First, Action::Discard(order[26])),
        (Second, Action::Pon([order[17], order[18]])),
        (Second, Action::Discard(order[25])),
        (First, Action::Pass),
        (First, Action::Discard(order[27])),
        (Second, Action::Pass),
        (
            Second,
            Action::AddedKan {
                tile: order[19],
                pon: 0,
            },
        ),
    ] {
        round = round.apply(seat, action).unwrap();
    }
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
