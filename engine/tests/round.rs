use chinitsu_engine::{
    round::{
        Action, ChomboReason, Error, Outcome, Phase, RiichiKind, Round, Scoring, Seat, WinMethod,
        Yaku, Yakuman,
    },
    tiles::{Deal, DealError, Tile},
};

#[path = "round/kan.rs"]
mod kan;
#[path = "round/scoring.rs"]
mod scoring;

const A: &str = "1112345678999";
const B: &str = "1122344567899";
const C: &str = "1223344667778";
const D: &str = "1223334455668";

fn fixture(first: &str, second: &str, wall_start: &str) -> Deal {
    let mut used = [0u8; 9];
    let mut order = Vec::new();
    for digit in first
        .bytes()
        .chain(second.bytes())
        .chain(wall_start.bytes())
    {
        let rank = usize::from(digit - b'1');
        assert!(
            rank < 9 && used[rank] < 4,
            "invalid fixture, rank {}",
            rank + 1
        );
        order.push(Tile::new(rank as u8 * 4 + used[rank]).unwrap());
        used[rank] += 1;
    }
    assert_eq!(first.len(), 13);
    assert_eq!(second.len(), 13);
    for (rank, used) in used.into_iter().enumerate() {
        for copy in used..4 {
            order.push(Tile::new(rank as u8 * 4 + copy).unwrap());
        }
    }
    Deal::new(order.try_into().unwrap()).unwrap()
}

fn fixture_with_child_and_wall(child: &str, wall_start: &[u8]) -> Deal {
    let mut used = [false; 36];
    let mut take = |rank: u8| {
        let tile = ((rank - 1) * 4..rank * 4)
            .find(|&id| !used[usize::from(id)])
            .map(|id| Tile::new(id).unwrap())
            .expect("fixture has enough copies");
        used[usize::from(tile.id())] = true;
        tile
    };
    let child: Vec<Tile> = child.bytes().map(|digit| take(digit - b'0')).collect();
    let reserved: Vec<Tile> = wall_start.iter().map(|&rank| take(rank)).collect();
    let remaining: Vec<Tile> = (0..36)
        .filter(|&id| !used[id as usize])
        .map(|id| Tile::new(id).unwrap())
        .collect();
    let order: Vec<Tile> = remaining[..13]
        .iter()
        .chain(&child)
        .chain(&reserved)
        .chain(&remaining[13..])
        .copied()
        .collect();
    Deal::new(order.try_into().unwrap()).unwrap()
}

fn start(first: &str, second: &str, wall: &str) -> Round {
    Round::start(
        fixture(first, second, wall),
        Seat::First,
        [100_000; 2],
        0,
        0,
    )
    .unwrap()
}

fn apply(round: &Round, seat: Seat, action: Action) -> Round {
    let next = round.apply(seat, action).unwrap();
    assert!(next.inventory_is_valid());
    assert_eq!(
        next.points().iter().sum::<i32>() + i32::from(next.deposits()) * 1_000,
        200_000
    );
    next
}

fn drawn(round: &Round, seat: Seat) -> Tile {
    round.player(seat).drawn().unwrap()
}

fn in_hand(round: &Round, seat: Seat, rank: u8) -> Tile {
    *round
        .player(seat)
        .concealed()
        .iter()
        .find(|tile| tile.rank() == rank)
        .unwrap()
}

fn discard_drawn(round: &Round, seat: Seat) -> Round {
    apply(round, seat, Action::Discard(drawn(round, seat)))
}

#[test]
fn t01_deal_and_draw_preserve_all_physical_tiles_and_reject_bad_decks() {
    let deal = fixture(A, C, "6852345589");
    assert_eq!(
        (
            deal.hand(Seat::First).len(),
            deal.hand(Seat::Second).len(),
            deal.wall_len()
        ),
        (13, 13, 10)
    );
    let round = Round::start(deal, Seat::First, [100_000; 2], 0, 0).unwrap();
    assert_eq!(
        (
            round.player(Seat::First).concealed().len(),
            round.player(Seat::Second).concealed().len(),
            round.wall_len()
        ),
        (13, 13, 9)
    );
    assert_eq!(drawn(&round, Seat::First).rank(), 6);
    assert!(round.inventory_is_valid());
    let mut bad: [Tile; 36] = std::array::from_fn(|i| Tile::new(i as u8).unwrap());
    bad[35] = bad[0];
    assert_eq!(Deal::new(bad), Err(DealError::DuplicateTile));
    assert_eq!(Tile::new(36), None);
    assert_eq!(
        Round::start(fixture(A, C, ""), Seat::First, [100_000, 99_999], 0, 0),
        Err(Error::InvalidBalances)
    );
}

#[test]
fn t02_real_deal_tsumo_and_false_tsumo_have_distinct_correct_results() {
    for (hand, wall, winning) in [(A, "6852345589", true), (B, "6851355899", false)] {
        let mut round = start(hand, C, wall);
        assert_eq!(drawn(&round, Seat::First).rank(), 6);
        round = discard_drawn(&round, Seat::First);
        round = apply(&round, Seat::Second, Action::Pass);
        assert_eq!(drawn(&round, Seat::Second).rank(), 8);
        round = discard_drawn(&round, Seat::Second);
        round = apply(&round, Seat::First, Action::Pass);
        assert_eq!(drawn(&round, Seat::First).rank(), 5);
        round = apply(&round, Seat::First, Action::Tsumo);
        if winning {
            assert!(matches!(
                round.phase(),
                Phase::Ended(Outcome::Win {
                    winner: Seat::First,
                    method: WinMethod::Tsumo,
                    scoring: Scoring::Settled {
                        multiplier: 2,
                        payment: 96_000,
                        ..
                    },
                    ..
                })
            ));
            assert_eq!(round.points(), [196_000, 4_000]);
        } else {
            assert!(matches!(
                round.phase(),
                Phase::Ended(Outcome::Chombo {
                    offender: Seat::First,
                    reason: ChomboReason::InvalidTsumo,
                    payment: 48_000,
                })
            ));
            assert_eq!(round.points(), [52_000, 148_000]);
        }
    }
}

#[test]
fn t03_ron_wins_or_penalizes_and_ron_tile_stays_in_the_river() {
    for (hand, winning) in [(A, true), (B, false)] {
        let mut round = start(C, hand, "5");
        round = discard_drawn(&round, Seat::First);
        let discarded = round.player(Seat::First).river()[0].tile;
        round = apply(&round, Seat::Second, Action::Ron);
        if winning {
            assert!(matches!(round.phase(), Phase::Ended(Outcome::Win {
                winner: Seat::Second, method: WinMethod::Ron, tile,
                scoring: Scoring::Settled { multiplier: 2, payment: 64_000, .. },
            }) if *tile == discarded));
            assert_eq!(round.points(), [36_000, 164_000]);
            assert!(!round.player(Seat::First).river()[0].claimed);
        } else {
            assert!(matches!(
                round.phase(),
                Phase::Ended(Outcome::Chombo {
                    offender: Seat::Second,
                    reason: ChomboReason::InvalidRon,
                    payment: 32_000,
                })
            ));
        }
    }
}

#[test]
fn t04_ron_beats_riichi_validity_but_other_responses_do_not() {
    for (first, tenpai) in [(A, true), (B, false)] {
        for (second, correct_ron) in [(C, true), (D, false)] {
            let round = start(first, second, "5");
            let round = apply(
                &round,
                Seat::First,
                Action::Riichi(drawn(&round, Seat::First)),
            );
            assert!(matches!(
                round.phase(),
                Phase::Response {
                    riichi_pending: true,
                    ..
                }
            ));
            assert_eq!(
                (round.wall_len(), round.points(), round.deposits()),
                (9, [100_000; 2], 0)
            );
            let ron = apply(&round, Seat::Second, Action::Ron);
            if correct_ron {
                assert!(matches!(
                    ron.phase(),
                    Phase::Ended(Outcome::Win {
                        winner: Seat::Second,
                        scoring: Scoring::Normal { yaku, han: 6, payment: 12_000, deposits: 0, .. },
                        ..
                    }) if yaku == &[Yaku::Chinitsu]
                ));
                assert_eq!(ron.points(), [88_000, 112_000]);
            } else {
                assert!(matches!(
                    ron.phase(),
                    Phase::Ended(Outcome::Chombo {
                        offender: Seat::Second,
                        reason: ChomboReason::InvalidRon,
                        ..
                    })
                ));
            }
            assert_eq!(ron.player(Seat::First).riichi(), None);
            assert_eq!(ron.deposits(), 0);

            let pass = apply(&round, Seat::Second, Action::Pass);
            if tenpai {
                assert_eq!(pass.player(Seat::First).riichi(), Some(RiichiKind::Double));
                assert_eq!(
                    (pass.wall_len(), pass.points(), pass.deposits()),
                    (8, [99_000, 100_000], 1)
                );
            } else {
                assert!(matches!(
                    pass.phase(),
                    Phase::Ended(Outcome::Chombo {
                        offender: Seat::First,
                        reason: ChomboReason::NotenRiichi,
                        ..
                    })
                ));
                assert_eq!(pass.wall_len(), 9);
            }
            let selected = [
                in_hand(&round, Seat::Second, 3),
                in_hand(&round, Seat::Second, 6),
            ];
            let chi = apply(&round, Seat::Second, Action::Chi(selected));
            let expected = if tenpai {
                (Seat::Second, ChomboReason::InvalidCall)
            } else {
                (Seat::First, ChomboReason::NotenRiichi)
            };
            assert!(
                matches!(chi.phase(), Phase::Ended(Outcome::Chombo { offender, reason, .. }) if (*offender, *reason) == expected)
            );
            assert_eq!((chi.wall_len(), chi.deposits()), (9, 0));
            assert_eq!(
                chi.points(),
                if tenpai {
                    [132_000, 68_000]
                } else {
                    [52_000, 148_000]
                }
            );
        }
    }
}

#[test]
fn chombo_returns_only_this_rounds_deposits_before_the_penalty() {
    let mut round = Round::start(fixture(A, C, "5"), Seat::First, [1_000, 198_000], 1, 2).unwrap();
    round = apply(
        &round,
        Seat::First,
        Action::Riichi(drawn(&round, Seat::First)),
    );
    let selected = [
        in_hand(&round, Seat::Second, 3),
        in_hand(&round, Seat::Second, 6),
    ];
    round = apply(&round, Seat::Second, Action::Chi(selected));
    assert_eq!((round.points(), round.deposits()), ([33_000, 166_000], 1));
}

#[test]
fn valid_call_after_riichi_moves_the_tile_and_keeps_the_deposit() {
    let round = start(A, C, "5");
    let round = apply(
        &round,
        Seat::First,
        Action::Riichi(drawn(&round, Seat::First)),
    );
    let selected = [
        in_hand(&round, Seat::Second, 3),
        in_hand(&round, Seat::Second, 4),
    ];
    let round = apply(&round, Seat::Second, Action::Chi(selected));
    assert_eq!(round.player(Seat::First).riichi(), Some(RiichiKind::Double));
    assert_eq!(
        (round.points(), round.deposits(), round.wall_len()),
        ([99_000, 100_000], 1, 9)
    );
    assert!(round.player(Seat::First).river()[0].claimed);
    assert_eq!(round.player(Seat::Second).melds().len(), 1);
}

#[test]
fn a_chombo_refunds_both_players_riichi_deposits() {
    let mut round = start(A, C, "56");
    round = apply(
        &round,
        Seat::First,
        Action::Riichi(drawn(&round, Seat::First)),
    );
    round = apply(&round, Seat::Second, Action::Pass);
    round = apply(
        &round,
        Seat::Second,
        Action::Riichi(drawn(&round, Seat::Second)),
    );
    round = apply(&round, Seat::First, Action::Pass);
    assert_eq!((round.points(), round.deposits()), ([99_000, 99_000], 2));
    round = discard_drawn(&round, Seat::First);
    round = apply(&round, Seat::Second, Action::Ron);
    assert!(matches!(
        round.phase(),
        Phase::Ended(Outcome::Chombo {
            offender: Seat::Second,
            reason: ChomboReason::InvalidRon,
            ..
        })
    ));
    assert_eq!((round.points(), round.deposits()), ([132_000, 68_000], 0));
}

#[test]
fn non_pure_nine_gates_settles_honba_and_carried_deposits_once() {
    let deal = fixture("1112345567899", C, "689");
    let mut round = Round::start(deal, Seat::First, [99_000, 100_000], 1, 2).unwrap();
    round = discard_drawn(&round, Seat::First);
    round = apply(&round, Seat::Second, Action::Pass);
    round = discard_drawn(&round, Seat::Second);
    round = apply(&round, Seat::First, Action::Pass);
    assert_eq!(drawn(&round, Seat::First).rank(), 9);
    round = apply(&round, Seat::First, Action::Tsumo);
    assert!(matches!(round.phase(), Phase::Ended(Outcome::Win {
        scoring: Scoring::Settled { yakuman, multiplier: 1, payment: 50_000, deposits: 1_000, .. }, ..
    }) if yakuman == &[Yakuman::NineGates]));
    assert_eq!((round.points(), round.deposits()), ([150_000, 50_000], 0));
}

#[test]
fn second_seat_can_be_dealer_and_receives_the_first_draw_and_dealer_payment() {
    let round = Round::start(fixture(C, A, "5"), Seat::Second, [100_000; 2], 0, 0).unwrap();
    assert_eq!(drawn(&round, Seat::Second).rank(), 5);
    assert_eq!(round.player(Seat::First).drawn(), None);
    let round = apply(&round, Seat::Second, Action::Tsumo);
    assert_eq!(round.points(), [-44_000, 244_000]);
}

#[test]
fn child_first_draw_can_combine_earthly_hand_with_pure_nine_gates() {
    let mut round = start(C, A, "65");
    round = discard_drawn(&round, Seat::First);
    round = apply(&round, Seat::Second, Action::Pass);
    let round = apply(&round, Seat::Second, Action::Tsumo);
    assert!(matches!(round.phase(), Phase::Ended(Outcome::Win {
        scoring: Scoring::Settled { yakuman, multiplier: 3, payment: 96_000, .. }, ..
    }) if yakuman == &[Yakuman::EarthlyHand, Yakuman::PureNineGates]));
    assert_eq!(round.points(), [4_000, 196_000]);
}

#[test]
fn pure_nine_gates_on_first_draw_combines_with_heavenly_hand() {
    let round = start(A, C, "5");
    let round = apply(&round, Seat::First, Action::Tsumo);
    assert!(matches!(round.phase(), Phase::Ended(Outcome::Win {
        scoring: Scoring::Settled { yakuman, multiplier: 3, payment: 144_000, .. }, ..
    }) if yakuman == &[Yakuman::HeavenlyHand, Yakuman::PureNineGates]));
    assert_eq!(round.points(), [244_000, -44_000]);
}

fn missed_ron_then_own_discard(riichi: bool) -> Round {
    let mut round = start(A, C, "6852345589");
    round = discard_drawn(&round, Seat::First);
    round = apply(&round, Seat::Second, Action::Pass);
    round = if riichi {
        apply(
            &round,
            Seat::Second,
            Action::Riichi(drawn(&round, Seat::Second)),
        )
    } else {
        discard_drawn(&round, Seat::Second)
    };
    round = apply(&round, Seat::First, Action::Pass);
    assert_eq!(drawn(&round, Seat::First).rank(), 5);
    round = discard_drawn(&round, Seat::First);
    round = apply(&round, Seat::Second, Action::Pass);
    assert_eq!(drawn(&round, Seat::Second).rank(), 2);
    round = discard_drawn(&round, Seat::Second);
    round = apply(&round, Seat::First, Action::Pass);
    assert_eq!(drawn(&round, Seat::First).rank(), 3);
    round = discard_drawn(&round, Seat::First);
    round = apply(&round, Seat::Second, Action::Pass);
    round = discard_drawn(&round, Seat::Second);
    round = apply(&round, Seat::First, Action::Pass);
    assert_eq!(drawn(&round, Seat::First).rank(), 5);
    discard_drawn(&round, Seat::First)
}

#[test]
fn temporary_furiten_clears_on_own_discard_but_riichi_furiten_does_not() {
    let before_riichi = missed_ron_then_own_discard(false);
    let outcome = apply(&before_riichi, Seat::Second, Action::Ron);
    assert!(matches!(
        outcome.phase(),
        Phase::Ended(Outcome::Win {
            winner: Seat::Second,
            scoring: Scoring::Normal { yaku, han: 6, payment: 12_000, deposits: 0, .. },
            ..
        }) if yaku == &[Yaku::Chinitsu]
    ));
    assert_eq!(outcome.points(), [88_000, 112_000]);

    let after_riichi = missed_ron_then_own_discard(true);
    let outcome = apply(&after_riichi, Seat::Second, Action::Ron);
    assert!(matches!(
        outcome.phase(),
        Phase::Ended(Outcome::Chombo {
            offender: Seat::Second,
            reason: ChomboReason::InvalidRon,
            ..
        })
    ));
    assert_eq!(outcome.deposits(), 0);
}

#[test]
fn own_discard_furiten_blocks_any_wait_but_not_tsumo() {
    let mut round = start(A, C, "6852345589");
    round = discard_drawn(&round, Seat::First);
    round = apply(&round, Seat::Second, Action::Pass);
    round = discard_drawn(&round, Seat::Second);
    round = apply(&round, Seat::First, Action::Pass);
    let tsumo = apply(&round, Seat::First, Action::Tsumo);
    assert!(matches!(
        tsumo.phase(),
        Phase::Ended(Outcome::Win {
            winner: Seat::First,
            ..
        })
    ));
    round = discard_drawn(&round, Seat::First);
    round = apply(&round, Seat::Second, Action::Pass);
    round = discard_drawn(&round, Seat::Second);
    round = apply(&round, Seat::First, Action::Ron);
    assert!(matches!(
        round.phase(),
        Phase::Ended(Outcome::Chombo {
            offender: Seat::First,
            reason: ChomboReason::InvalidRon,
            ..
        })
    ));
}

#[test]
fn chombo_preserves_the_difference_between_zero_and_negative_points() {
    for (initial, expected) in [(48_000, 0), (47_000, -1_000)] {
        let round = Round::start(
            fixture(B, C, "5"),
            Seat::First,
            [initial, 200_000 - initial],
            0,
            0,
        )
        .unwrap();
        let round = apply(&round, Seat::First, Action::Tsumo);
        assert_eq!(round.points()[0], expected);
        assert!(matches!(
            round.phase(),
            Phase::Ended(Outcome::Chombo { .. })
        ));
    }
}

#[test]
fn invalid_input_does_not_end_or_change_a_round() {
    let round = start(A, C, "5");
    assert_eq!(
        round.apply(Seat::Second, Action::Tsumo),
        Err(Error::WrongSeatOrPhase)
    );
    let foreign = in_hand(&round, Seat::Second, 3);
    assert_eq!(
        round.apply(Seat::First, Action::Discard(foreign)),
        Err(Error::TileNotOwned)
    );
    let pending = apply(
        &round,
        Seat::First,
        Action::Riichi(drawn(&round, Seat::First)),
    );
    let owned = in_hand(&pending, Seat::Second, 3);
    assert_eq!(
        pending.apply(Seat::Second, Action::Chi([owned, owned])),
        Err(Error::DuplicateTile)
    );
    assert!(matches!(
        pending.phase(),
        Phase::Response {
            riichi_pending: true,
            ..
        }
    ));
    assert_eq!((pending.points(), pending.wall_len()), ([100_000; 2], 9));
}

#[test]
fn t18_claimed_discard_is_not_duplicated_and_own_discard_clears_furiten() {
    let deal = fixture_with_child_and_wall("1123446677889", &[5, 3]);
    let mut round = Round::start(deal, Seat::First, [100_000; 2], 0, 0).unwrap();
    round = discard_drawn(&round, Seat::First);
    let selected = [
        in_hand(&round, Seat::Second, 3),
        in_hand(&round, Seat::Second, 4),
    ];
    round = apply(&round, Seat::Second, Action::Chi(selected));
    assert!(round.player(Seat::First).river()[0].claimed);
    assert_eq!(round.player(Seat::Second).melds().len(), 1);
    let forbidden = in_hand(&round, Seat::Second, 2);
    assert_eq!(
        round.apply(Seat::Second, Action::Discard(forbidden)),
        Err(Error::ForbiddenDiscard)
    );
    let nine = in_hand(&round, Seat::Second, 9);
    round = apply(&round, Seat::Second, Action::Discard(nine));
    round = apply(&round, Seat::First, Action::Pass);
    assert_eq!(drawn(&round, Seat::First).rank(), 3);
    round = discard_drawn(&round, Seat::First);
    round = apply(&round, Seat::Second, Action::Ron);
    assert!(matches!(
        round.phase(),
        Phase::Ended(Outcome::Win {
            winner: Seat::Second,
            scoring: Scoring::Normal { yaku, han: 5, payment: 8_000, deposits: 0, .. },
            ..
        }) if yaku == &[Yaku::Chinitsu]
    ));
    assert_eq!(round.points(), [92_000, 108_000]);
}

#[test]
fn pon_requires_matching_owned_tiles_and_moves_the_discard_once() {
    let deal = fixture_with_child_and_wall("1122344556678", &[5]);
    let mut round = Round::start(deal, Seat::First, [100_000; 2], 0, 0).unwrap();
    round = discard_drawn(&round, Seat::First);
    let wrong = [
        in_hand(&round, Seat::Second, 3),
        in_hand(&round, Seat::Second, 4),
    ];
    let penalty = apply(&round, Seat::Second, Action::Pon(wrong));
    assert!(matches!(
        penalty.phase(),
        Phase::Ended(Outcome::Chombo {
            offender: Seat::Second,
            reason: ChomboReason::InvalidCall,
            ..
        })
    ));
    let fives: Vec<_> = round
        .player(Seat::Second)
        .concealed()
        .iter()
        .copied()
        .filter(|tile| tile.rank() == 5)
        .collect();
    round = apply(&round, Seat::Second, Action::Pon([fives[0], fives[1]]));
    assert!(round.player(Seat::First).river()[0].claimed);
    assert_eq!(round.player(Seat::Second).melds().len(), 1);
}

#[test]
fn final_discard_allows_ron_or_pass_but_not_another_draw_or_call() {
    let mut round = start(A, C, "6852345589");
    let mut seat = Seat::First;
    for draw in 0..10 {
        if draw == 9 {
            let last = drawn(&round, seat);
            assert_eq!(
                round.apply(seat, Action::Riichi(last)),
                Err(Error::WrongSeatOrPhase)
            );
        }
        round = discard_drawn(&round, seat);
        if draw == 9 {
            let response = seat.other();
            let owned = round.player(response).concealed();
            assert_eq!(
                round.apply(response, Action::Chi([owned[0], owned[1]])),
                Err(Error::WrongSeatOrPhase)
            );
        }
        seat = seat.other();
        round = apply(&round, seat, Action::Pass);
    }
    assert_eq!(round.phase(), &Phase::Ended(Outcome::ExhaustiveDraw));
    assert_eq!((round.wall_len(), round.points()), (0, [100_000; 2]));
}

#[test]
fn deterministic_varied_turn_sequences_keep_tiles_and_points_conserved() {
    let mut random = 0x9347_a5c2_u32;
    for _ in 0..500 {
        let mut order: [Tile; 36] = std::array::from_fn(|i| Tile::new(i as u8).unwrap());
        for i in (1..36).rev() {
            random = random.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            order.swap(i, random as usize % (i + 1));
        }
        let mut round =
            Round::start(Deal::new(order).unwrap(), Seat::First, [100_000; 2], 0, 0).unwrap();
        loop {
            random = random.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            match round.phase().clone() {
                Phase::Discard { seat, forbidden } => {
                    let player = round.player(seat);
                    let mut choices: Vec<Tile> = player
                        .concealed()
                        .iter()
                        .copied()
                        .filter(|tile| !forbidden[usize::from(tile.rank() - 1)])
                        .collect();
                    if let Some(tile) = player.drawn() {
                        choices.push(tile);
                    }
                    if player.riichi().is_some() {
                        choices = vec![player.drawn().unwrap()];
                    }
                    let tile = choices[random as usize % choices.len()];
                    round = apply(&round, seat, Action::Discard(tile));
                }
                Phase::Response { discarder, .. } => {
                    let seat = discarder.other();
                    let player = round.player(seat);
                    let action = if random.is_multiple_of(5)
                        && player.concealed().len() >= 2
                        && round.wall_len() > 0
                    {
                        let first = random as usize % player.concealed().len();
                        let second = (first + 1) % player.concealed().len();
                        Action::Chi([player.concealed()[first], player.concealed()[second]])
                    } else {
                        Action::Pass
                    };
                    round = apply(&round, seat, action);
                }
                Phase::RobKan { declarer, .. } => {
                    round = apply(&round, declarer.other(), Action::Pass);
                }
                Phase::Ended(_) => break,
            }
        }
    }
}
