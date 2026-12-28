use super::*;
use chinitsu_engine::round::{
    MeldKind, Seat::First as East, Seat::Second as South, WinningGroup, WinningShape,
};

fn copies<const N: usize>(round: &Round, seat: Seat, rank: u8) -> [Tile; N] {
    let player = round.player(seat);
    let mut tiles = player
        .concealed()
        .iter()
        .copied()
        .chain(player.drawn())
        .filter(|t| t.rank() == rank);
    std::array::from_fn(|_| tiles.next().unwrap())
}

fn closed(round: &Round, seat: Seat, rank: u8) -> Round {
    apply(round, seat, Action::ClosedKan(copies(round, seat, rank)))
}

fn penalty(round: &Round, seat: Seat, reason: ChomboReason) {
    assert!(
        matches!(round.phase(), Phase::Ended(Outcome::Chombo { offender, reason: actual, .. }) if *offender == seat && *actual == reason)
    );
}

fn normal(round: &Round) -> &[Yaku] {
    let Phase::Ended(Outcome::Win {
        scoring: Scoring::Normal { yaku, .. },
        ..
    }) = round.phase()
    else {
        panic!("expected normal win, got {:?}", round.phase());
    };
    yaku
}

#[test]
fn t04_open_kan_validates_ownership_then_riichi_then_the_combination() {
    for (dealer, tenpai) in [(A, true), (B, false)] {
        let round = start(dealer, C, "5");
        let pending = apply(&round, East, Action::Riichi(drawn(&round, East)));
        let [one, two, three] = [1, 2, 3].map(|r| in_hand(&round, South, r));
        assert_eq!(
            pending.apply(South, Action::OpenKan([one, two, one])),
            Err(Error::DuplicateTile)
        );
        assert_eq!(
            pending.apply(South, Action::OpenKan([one, two, drawn(&round, East)])),
            Err(Error::TileNotOwned)
        );
        let result = apply(&pending, South, Action::OpenKan([one, two, three]));
        if tenpai {
            penalty(&result, South, ChomboReason::InvalidKan);
        } else {
            penalty(&result, East, ChomboReason::NotenRiichi);
        }
        assert_eq!((result.wall_len(), result.deposits()), (9, 0));
    }
}

#[test]
fn t01_open_kan_moves_the_discard_once_and_cancels_ippatsu() {
    let round = start("1223344667788", "1112555678899", "5932346794");
    let tile = drawn(&round, East);
    let pending = apply(&round, East, Action::Riichi(tile));
    let selected = copies(&pending, South, 5);
    let round = apply(&pending, South, Action::OpenKan(selected));
    assert_eq!(round.deposits(), 1);
    assert_eq!(round.wall_len(), 8);
    assert_eq!(drawn(&round, South).rank(), 4);
    assert!(round.player(East).river()[0].claimed);
    let meld = &round.player(South).melds()[0];
    assert_eq!(meld.kind, MeldKind::OpenKan);
    assert_eq!(meld.tiles, [tile, selected[0], selected[1], selected[2]]);
    assert_eq!(
        round.apply(South, Action::Riichi(drawn(&round, South))),
        Err(Error::WrongSeatOrPhase)
    );
    let win = apply(&discard_drawn(&round, South), East, Action::Ron);
    assert!(normal(&win).contains(&Yaku::DoubleRiichi));
    assert!(!normal(&win).contains(&Yaku::Ippatsu));
}

#[test]
fn t05_riichi_kan_requires_the_triplet_in_every_decomposition_not_just_equal_waits() {
    for (hand, valid) in [("1113444566789", true), ("1112223335556", false)] {
        let round = start(hand, "2345677788899", "691");
        let pending = apply(&round, East, Action::Riichi(drawn(&round, East)));
        let child = apply(&pending, South, Action::Pass);
        let round = apply(&discard_drawn(&child, South), East, Action::Pass);
        let result = closed(&round, East, 1);
        if valid {
            assert_eq!(result.player(East).melds()[0].kind, MeldKind::ClosedKan);
            assert_eq!(result.wall_len(), 6);
            assert_eq!(result.deposits(), 1);
            let other = in_hand(&result, East, 3);
            assert_eq!(
                result.apply(East, Action::Discard(other)),
                Err(Error::WrongSeatOrPhase)
            );
        } else {
            penalty(&result, East, ChomboReason::InvalidKan);
            assert_eq!((result.wall_len(), result.deposits()), (7, 0));
            assert!(result.player(East).melds().is_empty());
        }
    }
}

#[test]
fn t05_riichi_kan_cannot_remove_a_wait_or_use_four_old_tiles() {
    for (hand, opponent, wall) in [
        (A, "2223334445566", "781"),
        ("1111234567899", "2223334456789", "678"),
    ] {
        let round = start(hand, opponent, wall);
        let pending = apply(&round, East, Action::Riichi(drawn(&round, East)));
        let child = apply(&pending, South, Action::Pass);
        let round = apply(&discard_drawn(&child, South), East, Action::Pass);
        penalty(&closed(&round, East, 1), East, ChomboReason::InvalidKan);
    }
}

#[test]
fn t19_closed_kan_preserves_menzen_but_breaks_double_riichi_and_ippatsu() {
    let round = start("1111234567899", "2223334456789", "6");
    let round = closed(&round, East, 1);
    let pending = apply(&round, East, Action::Riichi(drawn(&round, East)));
    let child = apply(&pending, South, Action::Pass);
    assert_eq!(child.player(East).riichi(), Some(RiichiKind::Single));

    let round = start("1113444566789", "2345677788899", "2912233556");
    let pending = apply(&round, East, Action::Riichi(drawn(&round, East)));
    let child = apply(&pending, South, Action::Pass);
    let round = apply(&discard_drawn(&child, South), East, Action::Pass);
    let win = apply(&closed(&round, East, 1), East, Action::Tsumo);
    assert!(normal(&win).contains(&Yaku::DoubleRiichi));
    assert!(normal(&win).contains(&Yaku::Rinshan));
    assert!(!normal(&win).contains(&Yaku::Ippatsu));
}

#[test]
fn t05_closed_kan_distinguishes_invalid_requests_from_wrong_combinations() {
    let round = start(A, C, "5");
    let [a, b, c] = copies(&round, East, 1);
    assert_eq!(
        round.apply(East, Action::ClosedKan([a, b, c, a])),
        Err(Error::DuplicateTile)
    );
    assert_eq!(
        round.apply(
            East,
            Action::ClosedKan([a, b, c, in_hand(&round, South, 1)])
        ),
        Err(Error::TileNotOwned)
    );
    let wrong = apply(
        &round,
        East,
        Action::ClosedKan([a, b, c, drawn(&round, East)]),
    );
    penalty(&wrong, East, ChomboReason::InvalidKan);
    assert_eq!(wrong.wall_len(), 9);
}

fn after_pon(hand: &str, riichi: bool) -> Round {
    let round = start(hand, "1112555678899", "593");
    let pending = discard_drawn(&round, East);
    let pon = apply(&pending, South, Action::Pon(copies(&pending, South, 5)));
    let tile = in_hand(&pon, South, 5);
    assert_eq!(
        pon.apply(South, Action::AddedKan { tile, pon: 0 }),
        Err(Error::WrongSeatOrPhase)
    );
    let discard = apply(&pon, South, Action::Discard(in_hand(&pon, South, 9)));
    let round = apply(&discard, East, Action::Pass);
    let tile = drawn(&round, East);
    let discard = apply(
        &round,
        East,
        if riichi {
            Action::Riichi(tile)
        } else {
            Action::Discard(tile)
        },
    );
    apply(&discard, South, Action::Pass)
}

#[test]
fn t05_added_kan_requires_an_owned_tile_and_an_existing_pon() {
    let round = after_pon(C, false);
    let tile = in_hand(&round, South, 5);
    assert_eq!(
        round.apply(South, Action::AddedKan { tile, pon: 1 }),
        Err(Error::WrongSeatOrPhase)
    );
    assert_eq!(
        round.apply(
            South,
            Action::AddedKan {
                tile: in_hand(&round, East, 2),
                pon: 0
            }
        ),
        Err(Error::TileNotOwned)
    );
    let wrong = apply(
        &round,
        South,
        Action::AddedKan {
            tile: drawn(&round, South),
            pon: 0,
        },
    );
    penalty(&wrong, South, ChomboReason::InvalidKan);
    assert_eq!(wrong.wall_len(), round.wall_len());
}

#[test]
fn t18_pon_origin_blocks_ron_on_the_added_tile_and_the_other_wait_after_passing() {
    let round = after_pon("1223344446788", false);
    let tile = in_hand(&round, South, 5);
    let pending = apply(&round, South, Action::AddedKan { tile, pon: 0 });
    assert_eq!(
        pending.phase(),
        &Phase::RobKan {
            declarer: South,
            tile,
            pon: 0
        }
    );
    assert_eq!(pending.player(South), round.player(South));
    assert_eq!(pending.wall_len(), 7);
    assert_eq!(
        pending.apply(South, Action::Pass),
        Err(Error::WrongSeatOrPhase)
    );
    assert_eq!(
        pending.apply(East, Action::Tsumo),
        Err(Error::WrongSeatOrPhase)
    );
    // East waits on 5 and 8, but necessarily discarded the pon's 5.
    let ron = apply(&pending, East, Action::Ron);
    penalty(&ron, East, ChomboReason::InvalidRon);
    assert_eq!(ron.player(South), round.player(South));
    assert_eq!(ron.wall_len(), 7);
    let passed = apply(&pending, East, Action::Pass);
    assert_eq!(passed.wall_len(), 6);
    assert_eq!(passed.player(East).drawn(), None);
    assert_eq!(passed.player(South).melds()[0].kind, MeldKind::AddedKan);
    assert_eq!(passed.player(South).melds()[0].tiles[3], tile);
    assert!(
        passed
            .player(South)
            .concealed()
            .contains(&drawn(&round, South))
    );
    let discard = apply(&passed, South, Action::Discard(in_hand(&passed, South, 8)));
    penalty(
        &apply(&discard, East, Action::Ron),
        East,
        ChomboReason::InvalidRon,
    );
}

#[test]
fn t19_only_a_completed_added_kan_interrupts_ippatsu() {
    let round = after_pon("1223344667788", true);
    let tile = in_hand(&round, South, 5);
    let pending = apply(&round, South, Action::AddedKan { tile, pon: 0 });
    assert_eq!(pending.player(East), round.player(East));
    let completed = apply(&pending, East, Action::Pass);
    let discard = apply(
        &completed,
        South,
        Action::Discard(in_hand(&completed, South, 1)),
    );
    let ron = apply(&discard, East, Action::Ron);
    assert!(normal(&ron).contains(&Yaku::Riichi));
    assert!(!normal(&ron).contains(&Yaku::Ippatsu));
}

#[test]
fn t19_last_rinshan_excludes_haitei_but_the_next_discard_counts_as_houtei() {
    let mut round = start("1111234567899", "2223334456789", "4658587967");
    for seat in [East, South].into_iter().cycle().take(8) {
        round = apply(&discard_drawn(&round, seat), seat.other(), Action::Pass);
    }
    assert_eq!(round.wall_len(), 1);
    let round = closed(&round, East, 1);
    assert_eq!(round.wall_len(), 0);
    let win = apply(&round, East, Action::Tsumo);
    assert!(normal(&win).contains(&Yaku::Rinshan));
    assert!(normal(&win).contains(&Yaku::MenzenTsumo));
    assert!(!normal(&win).contains(&Yaku::Haitei));
    let hand = round.player(East).concealed();
    assert_eq!(
        round.apply(East, Action::ClosedKan(hand[..4].try_into().unwrap())),
        Err(Error::WrongSeatOrPhase)
    );
    let discarded = discard_drawn(&round, East);
    let ron = apply(&discarded, South, Action::Ron);
    assert!(normal(&ron).contains(&Yaku::Houtei));
    assert!(!normal(&ron).contains(&Yaku::Rinshan));
}

#[test]
fn t19_open_and_added_kans_count_as_open_triplets_even_on_rinshan() {
    let round = start("6666777788889", "1112223334445", "1253499955");
    let response = discard_drawn(&round, East);
    let open = apply(
        &response,
        South,
        Action::OpenKan(copies(&response, South, 1)),
    );
    let pon = apply(&response, South, Action::Pon(copies(&response, South, 1)));
    let discard = apply(&pon, South, Action::Discard(in_hand(&pon, South, 5)));
    let dealer = apply(&discard, East, Action::Pass);
    let child = apply(&discard_drawn(&dealer, East), South, Action::Pass);
    let tile = in_hand(&child, South, 1);
    let pending = apply(&child, South, Action::AddedKan { tile, pon: 0 });
    let added = apply(&pending, East, Action::Pass);
    for round in [open, added] {
        let win = apply(&round, South, Action::Tsumo);
        assert_eq!(
            normal(&win),
            &[Yaku::Rinshan, Yaku::Toitoi, Yaku::Sanankou, Yaku::Chinitsu]
        );
        assert_eq!(win.points(), [84_000, 116_000]);
    }
}

#[test]
fn t19_three_closed_kans_score_as_both_kans_and_concealed_triplets() {
    let mut round = start("1111222233334", "5556667777888", "4489999654");
    for rank in 1..=3 {
        round = closed(&round, East, rank);
    }
    let win = apply(&round, East, Action::Tsumo);
    assert_eq!(
        normal(&win),
        &[
            Yaku::MenzenTsumo,
            Yaku::Rinshan,
            Yaku::Sanankou,
            Yaku::Sankantsu,
            Yaku::Chinitsu
        ]
    );
    assert_eq!(win.points(), [136_000, 64_000]);
}

#[test]
fn t19_four_kans_are_not_an_abort_and_stack_to_four_yakuman() {
    let mut round = start("2222333344446", "1111555577778", "6899998866");
    for (rank, replacement) in [(2, 6), (3, 6), (4, 8), (6, 8)] {
        round = closed(&round, East, rank);
        assert_eq!(drawn(&round, East).rank(), replacement);
    }
    assert_eq!(round.wall_len(), 5);
    let result = apply(&round, East, Action::Tsumo);
    let Phase::Ended(Outcome::Win { scoring, .. }) = result.phase() else {
        panic!("expected four yakuman");
    };
    assert_eq!(
        scoring,
        &Scoring::Settled {
            yakuman: vec![
                Yakuman::Suukantsu,
                Yakuman::AllGreen,
                Yakuman::FourConcealedTripletsSingleWait
            ],
            multiplier: 4,
            payment: 192_000,
            deposits: 0,
            shape: WinningShape::Standard {
                pair: 8,
                melds: [[2; 3], [3; 3], [4; 3], [6; 3]],
                winning: WinningGroup::Pair,
            },
        }
    );
    assert_eq!(result.points(), [292_000, -92_000]);
    let response = discard_drawn(&round, East);
    let next = apply(&response, South, Action::Pass);
    assert_eq!(
        next.apply(South, Action::ClosedKan(copies(&next, South, 1))),
        Err(Error::WrongSeatOrPhase)
    );
}

#[test]
fn t05_the_four_kan_limit_is_shared_by_both_seats() {
    let mut round = start("1111222233334", "5555666677778", "4");
    for rank in 1..=3 {
        round = closed(&round, East, rank);
    }
    let round = apply(&discard_drawn(&round, East), South, Action::Pass);
    let round = closed(&round, South, 5);
    assert_eq!(
        round.apply(South, Action::ClosedKan(copies(&round, South, 6))),
        Err(Error::WrongSeatOrPhase)
    );
    let response = discard_drawn(&round, South);
    assert_eq!(apply(&response, East, Action::Pass).wall_len(), 3);
}

#[test]
fn t18_fourth_chi_with_only_forbidden_discards_is_an_invalid_call() {
    let deal = fixture_with_child_and_wall("1166772345899", &[1, 6, 7, 5]);
    let mut round = Round::start(deal, East, [100_000; 2], 0, 0).unwrap();
    for (rank, discard) in [(1, 8), (6, 9), (7, 9)] {
        round = discard_drawn(&round, East);
        round = apply(&round, South, Action::Pon(copies(&round, South, rank)));
        round = apply(
            &round,
            South,
            Action::Discard(in_hand(&round, South, discard)),
        );
        round = apply(&round, East, Action::Pass);
    }
    let response = discard_drawn(&round, East);
    let wrong = apply(
        &response,
        South,
        Action::Chi([3, 4].map(|r| in_hand(&round, South, r))),
    );
    penalty(&wrong, South, ChomboReason::InvalidCall);
}
