use super::{A, C, apply, discard_drawn, drawn, fixture, fixture_with_child_and_wall, in_hand};
use chinitsu_engine::round::{
    Action, Error, Outcome, Phase, Round, Scoring,
    Seat::{self, First, Second},
    WinningGroup, WinningShape,
    Yaku::{self, *},
    Yakuman::{self, *},
};

fn start(hand: &str, dealer: Seat, wall: &[u8]) -> Round {
    Round::start(
        fixture_with_child_and_wall(hand, wall),
        dealer,
        [100_000; 2],
        0,
        0,
    )
    .unwrap()
}

fn ron(hand: &str, rank: u8) -> Round {
    let response = discard_drawn(&start(hand, First, &[rank]), First);
    apply(&response, Second, Action::Ron)
}

fn score(round: &Round) -> &Scoring {
    let Phase::Ended(Outcome::Win {
        winner: Second,
        scoring,
        ..
    }) = round.phase()
    else {
        panic!("expected a win for Second, got {:?}", round.phase());
    };
    assert_eq!(round.deposits(), 0);
    assert_eq!(
        round.apply(Second, Action::Tsumo),
        Err(Error::WrongSeatOrPhase)
    );
    scoring
}

fn normal(round: &Round, roles: &[Yaku], total: u8, paid: i32, sticks: i32) -> WinningShape {
    let Scoring::Normal {
        yaku,
        han,
        payment,
        deposits,
        shape,
    } = score(round)
    else {
        panic!("expected ordinary yaku, got {:?}", score(round));
    };
    assert_eq!(yaku, roles);
    assert_eq!((*han, *payment, *deposits), (total, paid, sticks));
    *shape
}

fn limit(round: &Round, roles: &[Yakuman], times: u8, paid: i32, sticks: i32) {
    let Scoring::Settled {
        yakuman,
        multiplier,
        payment,
        deposits,
        ..
    } = score(round)
    else {
        panic!("expected yakuman, got {:?}", score(round));
    };
    assert_eq!(yakuman, roles);
    assert_eq!((*multiplier, *payment, *deposits), (times, paid, sticks));
}

#[test]
fn t06_single_riichi_after_ippatsu_expires_and_dealer_honba() {
    // Second declares on their second discard, then discards once more before winning.
    for (dealer, wall, method, han, payment) in [
        (First, &[1, 1, 1, 9, 9, 9, 5][..], Action::Ron, 7, 12_000),
        (First, &[1, 1, 1, 9, 9, 9, 9, 5], Action::Tsumo, 8, 16_000),
        (Second, &[1, 1, 1, 9, 9, 9, 5], Action::Tsumo, 8, 26_000),
    ] {
        let honba = if dealer == Second { 2 } else { 0 };
        let mut round = Round::start(
            fixture_with_child_and_wall(C, wall),
            dealer,
            [100_000; 2],
            0,
            honba,
        )
        .unwrap();
        let mut seat = dealer;
        for _ in 1..wall.len() {
            let tile = drawn(&round, seat);
            let action = if seat == Second && round.player(seat).river().len() == 1 {
                Action::Riichi(tile)
            } else {
                Action::Discard(tile)
            };
            round = apply(&round, seat, action);
            seat = seat.other();
            round = apply(&round, seat, Action::Pass);
        }
        if method == Action::Ron {
            round = discard_drawn(&round, First);
        }
        assert_eq!((round.points(), round.deposits()), ([100_000, 99_000], 1));
        let won = apply(&round, Second, method);
        let roles = if method == Action::Ron {
            &[Riichi, Chinitsu][..]
        } else {
            &[Riichi, MenzenTsumo, Chinitsu]
        };
        let shape = normal(&won, roles, han, payment, 1_000);
        assert_eq!(
            shape,
            WinningShape::Standard {
                pair: 7,
                melds: [[1, 2, 3], [2, 3, 4], [4, 5, 6], [6, 7, 8]],
                winning: WinningGroup::Meld(2),
            }
        );
        assert_eq!(won.points(), [100_000 - payment, 100_000 + payment]);
        assert_eq!(won, apply(&round, Second, method));
    }
}

#[test]
fn t06_collects_both_current_and_carried_deposits_even_if_payer_is_at_zero() {
    let mut round = Round::start(fixture(A, C, "685"), First, [1_000, 197_000], 2, 2).unwrap();
    for seat in [First, Second] {
        round = apply(&round, seat, Action::Riichi(drawn(&round, seat)));
        round = apply(&round, seat.other(), Action::Pass);
    }
    assert_eq!((round.points(), round.deposits()), ([0, 196_000], 4));
    let won = apply(&discard_drawn(&round, First), Second, Action::Ron);
    normal(&won, &[Ippatsu, DoubleRiichi, Chinitsu], 9, 18_000, 4_000);
    assert_eq!(won.points(), [-18_000, 218_000]);
}

#[test]
fn t19_call_on_declaration_cancels_ippatsu_but_not_double_riichi() {
    let round = start(C, Second, &[1, 5, 5]);
    let declared = apply(&round, Second, Action::Riichi(drawn(&round, Second)));
    let passed = apply(&declared, First, Action::Pass);
    let response = discard_drawn(&passed, First);
    normal(
        &apply(&response, Second, Action::Ron),
        &[Ippatsu, DoubleRiichi, Chinitsu],
        9,
        24_000,
        1_000,
    );
    // A missed ron doesn't preclude the next draw, including ippatsu.
    let draw = apply(&response, Second, Action::Pass);
    normal(
        &apply(&draw, Second, Action::Tsumo),
        &[Ippatsu, MenzenTsumo, DoubleRiichi, Chinitsu],
        10,
        24_000,
        1_000,
    );

    let selected = [in_hand(&declared, First, 2), in_hand(&declared, First, 3)];
    let called = apply(&declared, First, Action::Chi(selected));
    let response = apply(&called, First, Action::Discard(in_hand(&called, First, 5)));
    normal(
        &apply(&response, Second, Action::Ron),
        &[DoubleRiichi, Chinitsu],
        8,
        24_000,
        1_000,
    );
}

#[test]
fn t19_more_han_at_same_price_and_lexicographic_pair_and_assignment() {
    let shape = normal(
        &ron("1122334455667", 7),
        &[Pinfu, Ryanpeikou, Chinitsu],
        10,
        16_000,
        0,
    );
    assert_eq!(
        shape,
        WinningShape::Standard {
            pair: 1,
            melds: [[2, 3, 4], [2, 3, 4], [5, 6, 7], [5, 6, 7]],
            winning: WinningGroup::Meld(2),
        }
    );
    let pairs = normal(
        &ron("1122445566889", 9),
        &[Chiitoitsu, Chinitsu],
        8,
        16_000,
        0,
    );
    assert_eq!(
        pairs,
        WinningShape::SevenPairs {
            pairs: [1, 2, 4, 5, 6, 8, 9],
            winning_pair: 6
        }
    );
}

#[test]
fn t19_yaku_list_breaks_tie_before_meld_order() {
    // 111 222 333 456 is also eight han with sanankou, and sorts first by meld.
    let shape = normal(
        &ron("1112223334577", 6),
        &[Pinfu, Iipeikou, Chinitsu],
        8,
        16_000,
        0,
    );
    assert_eq!(
        shape,
        WinningShape::Standard {
            pair: 7,
            melds: [[1, 2, 3], [1, 2, 3], [1, 2, 3], [4, 5, 6]],
            winning: WinningGroup::Meld(3),
        }
    );
}

#[test]
fn winning_tile_can_complete_different_waits_or_preserve_a_concealed_triplet() {
    // The same 3 can finish 123 (edge) or 345 (two-sided).
    let shape = normal(&ron("1222345567789", 3), &[Pinfu, Chinitsu], 7, 12_000, 0);
    assert!(matches!(
        shape,
        WinningShape::Standard {
            winning: WinningGroup::Meld(1),
            ..
        }
    ));
    let shape = normal(
        &ron("1112344466677", 1),
        &[Sanankou, Chinitsu],
        8,
        16_000,
        0,
    );
    assert_eq!(
        shape,
        WinningShape::Standard {
            pair: 7,
            melds: [[1, 1, 1], [1, 2, 3], [4, 4, 4], [6, 6, 6]],
            winning: WinningGroup::Meld(1),
        }
    );
}

#[test]
fn closed_reductions_edges_and_counted_yakuman_cap() {
    normal(&ron("1234678933322", 5), &[Ittsu, Chinitsu], 8, 16_000, 0);
    // 7 on 89 is an edge wait; 9 on 78 is two-sided.
    normal(
        &ron("1111223378899", 7),
        &[Ryanpeikou, Junchan, Chinitsu],
        12,
        24_000,
        0,
    );
    normal(
        &ron("1111223377889", 9),
        &[Pinfu, Ryanpeikou, Junchan, Chinitsu],
        13,
        32_000,
        0,
    );
    let start = start("1111223377889", Second, &[4, 5, 9]);
    let declared = apply(&start, Second, Action::Riichi(drawn(&start, Second)));
    let other = apply(&declared, First, Action::Pass);
    let draw = apply(&discard_drawn(&other, First), Second, Action::Pass);
    normal(
        &apply(&draw, Second, Action::Tsumo),
        &[
            Ippatsu,
            MenzenTsumo,
            Pinfu,
            DoubleRiichi,
            Ryanpeikou,
            Junchan,
            Chinitsu,
        ],
        17,
        48_000,
        1_000,
    );
}

#[test]
fn concealed_triplets_depend_on_method_and_actual_fourteenth_tile() {
    normal(
        &ron("1133355577799", 1),
        &[Toitoi, Sanankou, Chinitsu],
        10,
        16_000,
        0,
    );
    limit(
        &ron("1113335557779", 9),
        &[FourConcealedTripletsSingleWait],
        2,
        64_000,
        0,
    );
    let round = start("1133355577799", Second, &[2, 2, 1]);
    let other = apply(&discard_drawn(&round, Second), First, Action::Pass);
    let draw = apply(&discard_drawn(&other, First), Second, Action::Pass);
    limit(
        &apply(&draw, Second, Action::Tsumo),
        &[FourConcealedTriplets],
        1,
        48_000,
        0,
    );
}

#[test]
fn t19_green_triplets_stack_to_four_without_kan_and_settle_once() {
    limit(
        &ron("2223334446668", 8),
        &[AllGreen, FourConcealedTripletsSingleWait],
        3,
        96_000,
        0,
    );
    let deal = fixture_with_child_and_wall("2223334446668", &[8]);
    let round = Round::start(deal, Second, [100_000, 97_000], 3, 2).unwrap();
    let won = apply(&round, Second, Action::Tsumo);
    limit(
        &won,
        &[HeavenlyHand, AllGreen, FourConcealedTripletsSingleWait],
        4,
        194_000,
        3_000,
    );
    assert_eq!(won.points(), [-94_000, 294_000]);
}

fn open_ron(hand: &str, called: u8, selected: [u8; 2], discard: u8, rank: u8) -> Round {
    let response = discard_drawn(&start(hand, First, &[called, rank]), First);
    let tiles = response.player(Second).concealed();
    let a = in_hand(&response, Second, selected[0]);
    let b = *tiles
        .iter()
        .find(|&&tile| tile != a && tile.rank() == selected[1])
        .unwrap();
    let call = if selected[0] == selected[1] {
        Action::Pon([a, b])
    } else {
        Action::Chi([a, b])
    };
    let claimed = apply(&response, Second, call);
    let discarded = apply(
        &claimed,
        Second,
        Action::Discard(in_hand(&claimed, Second, discard)),
    );
    let draw = apply(&discarded, First, Action::Pass);
    apply(&discard_drawn(&draw, First), Second, Action::Ron)
}

#[test]
fn called_meld_counts_for_the_hand_but_not_concealment_or_winning_assignment() {
    normal(
        &open_ron("2394678933322", 1, [3, 2], 9, 5),
        &[Ittsu, Chinitsu],
        6,
        12_000,
        0,
    );
    normal(
        &open_ron("2351238978911", 1, [2, 3], 5, 7),
        &[Junchan, Chinitsu],
        7,
        12_000,
        0,
    );
    normal(
        &open_ron("3493466677788", 5, [3, 4], 9, 2),
        &[Tanyao, Chinitsu],
        6,
        12_000,
        0,
    );
    normal(
        &open_ron("1123335557779", 1, [1, 1], 2, 9),
        &[Toitoi, Sanankou, Chinitsu],
        9,
        16_000,
        0,
    );
    normal(
        &open_ron("1123355577799", 1, [1, 1], 2, 3),
        &[Toitoi, Chinitsu],
        7,
        12_000,
        0,
    );
    limit(
        &open_ron("6612342342348", 6, [6, 6], 1, 8),
        &[AllGreen],
        1,
        32_000,
        0,
    );
    let shape = normal(
        &open_ron("2354566688811", 1, [2, 3], 5, 3),
        &[Chinitsu],
        5,
        8_000,
        0,
    );
    assert!(matches!(
        shape,
        WinningShape::Standard {
            winning: WinningGroup::Meld(1),
            ..
        }
    ));
}

#[test]
fn t06_open_tsumo_after_a_call_pays_as_much_as_ron_and_is_not_earthly_hand() {
    let hand = "2354566688811";
    let response = discard_drawn(&start(hand, First, &[1, 9, 3]), First);
    let selected = [in_hand(&response, Second, 2), in_hand(&response, Second, 3)];
    let claimed = apply(&response, Second, Action::Chi(selected));
    let discarded = apply(
        &claimed,
        Second,
        Action::Discard(in_hand(&claimed, Second, 5)),
    );
    let other = apply(&discarded, First, Action::Pass);
    let draw = apply(&discard_drawn(&other, First), Second, Action::Pass);
    let tsumo = apply(&draw, Second, Action::Tsumo);
    normal(&tsumo, &[Chinitsu], 5, 8_000, 0);
    assert_eq!(score(&tsumo), score(&open_ron(hand, 1, [2, 3], 5, 3)));
}

#[test]
fn last_draw_and_last_discard_have_distinct_yaku() {
    for dealer in [First, Second] {
        let mut round = start(C, dealer, &[1, 1, 1, 9, 9, 9, 9, 8, 2, 5]);
        let mut seat = dealer;
        while round.wall_len() != 0 {
            round = discard_drawn(&round, seat);
            seat = seat.other();
            round = apply(&round, seat, Action::Pass);
        }
        if seat == Second {
            normal(
                &apply(&round, Second, Action::Tsumo),
                &[MenzenTsumo, Haitei, Chinitsu],
                8,
                16_000,
                0,
            );
        } else {
            let response = discard_drawn(&round, First);
            normal(
                &apply(&response, Second, Action::Ron),
                &[Houtei, Chinitsu],
                7,
                18_000,
                0,
            );
        }
    }
}
