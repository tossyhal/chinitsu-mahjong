use chinitsu_engine::{
    hand::waits,
    match_play::{
        ChomboCause, Decision, EndReason, Error, MatchProgress, MatchState, Mode, Offenders,
        SettledOutcome, Settlement, advance, settle_exhaustive_draw, settlement_from_round,
    },
    round::{Action, ChomboReason, Outcome, Phase, Round, Seat},
    tiles::{Deal, Tile},
};

const A: &str = "1112345678999";
const B: &str = "1122344567899";
const C: &str = "1223344667778";
const D: &str = "1223334455668";

fn fixture(first: &str, second: &str, wall: &str) -> Deal {
    let mut used = [0u8; 9];
    let mut order = Vec::new();
    for digit in first.bytes().chain(second.bytes()).chain(wall.bytes()) {
        let rank = usize::from(digit - b'1');
        assert!(rank < 9 && used[rank] < 4);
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

fn exhausted(
    hands: [&str; 2],
    wall: &str,
    dealer: Seat,
    points: [i32; 2],
    deposits: u16,
    declare_riichi: [bool; 2],
) -> Round {
    let mut round = Round::start(
        fixture(hands[0], hands[1], wall),
        dealer,
        points,
        deposits,
        4,
    )
    .unwrap();
    let mut seat = dealer;
    for _ in 0..10 {
        let player = round.player(seat);
        let tile = player.drawn().unwrap();
        let index = usize::from(seat == Seat::Second);
        let action = if declare_riichi[index] && player.riichi().is_none() {
            Action::Riichi(tile)
        } else {
            Action::Discard(tile)
        };
        round = round.apply(seat, action).unwrap();
        seat = seat.other();
        round = round.apply(seat, Action::Pass).unwrap();
    }
    assert_eq!(round.phase(), &Phase::Ended(Outcome::ExhaustiveDraw));
    assert!(round.inventory_is_valid());
    round
}

fn draw_round(points: [i32; 2], deposits: u16) -> Round {
    exhausted(
        [A, D],
        "2456777889",
        Seat::First,
        points,
        deposits,
        [false; 2],
    )
}

fn actual_tenpai(round: &Round) -> [bool; 2] {
    [Seat::First, Seat::Second].map(|seat| {
        let player = round.player(seat);
        let mut hand = [0; 9];
        let mut fixed = [0; 9];
        for tile in player.concealed() {
            hand[usize::from(tile.rank() - 1)] += 1;
        }
        for meld in player.melds() {
            for tile in &meld.tiles {
                fixed[usize::from(tile.rank() - 1)] += 1;
            }
        }
        !waits(hand, fixed, player.melds().len() as u8)
            .unwrap()
            .is_empty()
    })
}

#[test]
fn a_single_valid_tenpai_declaration_collects_three_thousand_points() {
    let round = draw_round([99_000, 100_000], 1);
    assert_eq!(actual_tenpai(&round), [true, false]);
    let result = settle_exhaustive_draw(&round, [true, false]).unwrap();
    assert_eq!(result.points(), [102_000, 97_000]);
    assert_eq!(result.deposits(), 1);
    assert_eq!(
        result.outcome(),
        SettledOutcome::Draw {
            declared_tenpai: [true, false]
        }
    );
    assert_eq!(round.points(), [99_000, 100_000]);
}

#[test]
fn dealer_tenpai_continues_the_same_hand_with_one_more_honba() {
    let round = draw_round([99_000, 100_000], 1);
    let settlement = settle_exhaustive_draw(&round, [true, false]).unwrap();
    let state = MatchState {
        mode: Mode::East,
        hand: 1,
        dealer: Seat::First,
        honba: 4,
    };
    assert_eq!(
        advance(state, &settlement, Decision::PlayOn),
        Ok(MatchProgress::NextRound {
            state: MatchState { honba: 5, ..state },
            points: [102_000, 97_000],
            deposits: 1,
        })
    );
}

#[test]
fn truthful_players_may_conceal_tenpai_and_both_same_declarations_move_nothing() {
    let round = exhausted(
        [A, C],
        "6852345589",
        Seat::First,
        [99_000, 99_000],
        2,
        [false; 2],
    );
    assert_eq!(actual_tenpai(&round), [true, true]);
    for (declarations, points) in [
        ([false, false], [99_000, 99_000]),
        ([true, true], [99_000, 99_000]),
        ([true, false], [102_000, 96_000]),
        ([false, true], [96_000, 102_000]),
    ] {
        let result = settle_exhaustive_draw(&round, declarations).unwrap();
        assert_eq!(result.points(), points);
        assert_eq!(result.deposits(), 2);
        assert_eq!(
            result.outcome(),
            SettledOutcome::Draw {
                declared_tenpai: declarations
            }
        );
    }
}

#[test]
fn false_tenpai_is_one_or_two_chombo_not_a_draw_payment() {
    for dealer in [Seat::First, Seat::Second] {
        let round = exhausted(
            [B, D],
            "1567778899",
            dealer,
            [100_000, 100_000],
            0,
            [false; 2],
        );
        assert_eq!(actual_tenpai(&round), [false, false]);
        for (declarations, offenders) in [
            ([true, false], Offenders::One(Seat::First)),
            ([false, true], Offenders::One(Seat::Second)),
            ([true, true], Offenders::Both),
        ] {
            let result = settle_exhaustive_draw(&round, declarations).unwrap();
            let first_penalty = if declarations[0] {
                if dealer == Seat::First {
                    48_000
                } else {
                    32_000
                }
            } else {
                0
            };
            let second_penalty = if declarations[1] {
                if dealer == Seat::Second {
                    48_000
                } else {
                    32_000
                }
            } else {
                0
            };
            assert_eq!(
                result.points(),
                [
                    100_000 - first_penalty + second_penalty,
                    100_000 - second_penalty + first_penalty,
                ]
            );
            assert_eq!(result.deposits(), 0);
            assert_eq!(
                result.outcome(),
                SettledOutcome::Chombo {
                    offenders,
                    cause: ChomboCause::FalseTenpai {
                        declared_tenpai: declarations
                    },
                }
            );
        }
    }
}

#[test]
fn both_chombo_are_netted_before_bankruptcy_and_noten_penalties() {
    let round = exhausted(
        [B, D],
        "1567778899",
        Seat::First,
        [16_000, 184_000],
        0,
        [false; 2],
    );
    let result = settle_exhaustive_draw(&round, [true, true]).unwrap();
    assert_eq!(result.points(), [0, 200_000]);
    assert_eq!(result.deposits(), 0);
    assert!(matches!(
        result.outcome(),
        SettledOutcome::Chombo {
            offenders: Offenders::Both,
            ..
        }
    ));
}

#[test]
fn riichi_forces_disclosure_and_refunds_current_deposits_on_chombo() {
    let round = exhausted(
        [A, D],
        "2456777889",
        Seat::First,
        [167_000, 32_000],
        1,
        [true, false],
    );
    assert_eq!(actual_tenpai(&round), [true, false]);
    assert_eq!((round.points(), round.deposits()), ([166_000, 32_000], 2));
    let truthful = settle_exhaustive_draw(&round, [false, false]).unwrap();
    assert_eq!(truthful.points(), [169_000, 29_000]);
    assert_eq!(truthful.deposits(), 2);
    assert_eq!(
        truthful.outcome(),
        SettledOutcome::Draw {
            declared_tenpai: [true, false]
        }
    );

    let false_claim = settle_exhaustive_draw(&round, [false, true]).unwrap();
    assert_eq!(
        (false_claim.points(), false_claim.deposits()),
        ([199_000, 0], 1)
    );
    assert_eq!(
        false_claim.outcome(),
        SettledOutcome::Chombo {
            offenders: Offenders::One(Seat::Second),
            cause: ChomboCause::FalseTenpai {
                declared_tenpai: [true, true]
            },
        }
    );
    assert_eq!((round.points(), round.deposits()), ([166_000, 32_000], 2));
}

#[test]
fn both_riichi_hands_are_forced_to_disclose_and_carry_their_sticks() {
    let round = exhausted(
        [A, C],
        "6852345589",
        Seat::First,
        [99_000, 100_000],
        1,
        [true, true],
    );
    assert_eq!((round.points(), round.deposits()), ([98_000, 99_000], 3));
    assert_eq!(actual_tenpai(&round), [true, true]);
    let result = settle_exhaustive_draw(&round, [false, false]).unwrap();
    assert_eq!((result.points(), result.deposits()), ([98_000, 99_000], 3));
    assert_eq!(
        result.outcome(),
        SettledOutcome::Draw {
            declared_tenpai: [true, true]
        }
    );
}

#[test]
fn only_exhaustive_draws_accept_declarations_and_existing_outcomes_are_not_paid_twice() {
    let active = Round::start(fixture(B, D, "1567778899"), Seat::First, [99_000; 2], 2, 4).unwrap();
    assert_eq!(
        settle_exhaustive_draw(&active, [false; 2]),
        Err(Error::WrongPhase)
    );
    assert_eq!(settlement_from_round(&active), Err(Error::WrongPhase));
    let chombo = active.apply(Seat::First, Action::Tsumo).unwrap();
    let result = settlement_from_round(&chombo).unwrap();
    assert_eq!((result.points(), result.deposits()), ([51_000, 147_000], 2));
    assert_eq!(
        result.outcome(),
        SettledOutcome::Chombo {
            offenders: Offenders::One(Seat::First),
            cause: ChomboCause::Action(ChomboReason::InvalidTsumo),
        }
    );

    let active = Round::start(fixture(C, A, "5"), Seat::First, [99_000; 2], 2, 4).unwrap();
    let win = active.apply(Seat::First, Action::Tsumo).unwrap();
    let result = settlement_from_round(&win).unwrap();
    assert_eq!(
        (result.points(), result.deposits()),
        (win.points(), win.deposits())
    );
    assert_eq!(
        result.outcome(),
        SettledOutcome::Win {
            winner: Seat::First
        }
    );
    assert_eq!(result.deposits(), 0);

    assert_eq!(
        settlement_from_round(&draw_round([100_000; 2], 0)),
        Err(Error::WrongPhase)
    );
}

fn winning_settlement(dealer: Seat, dealer_wins: bool, points: [i32; 2], honba: u32) -> Settlement {
    let hands = if dealer == Seat::First {
        [C, A]
    } else {
        [A, C]
    };
    let mut round =
        Round::start(fixture(hands[0], hands[1], "5"), dealer, points, 0, honba).unwrap();
    if dealer_wins {
        round = round.apply(dealer, Action::Tsumo).unwrap();
    } else {
        let tile = round.player(dealer).drawn().unwrap();
        round = round.apply(dealer, Action::Discard(tile)).unwrap();
        round = round.apply(dealer.other(), Action::Ron).unwrap();
    }
    let settlement = settlement_from_round(&round).unwrap();
    assert_eq!(
        settlement.outcome(),
        SettledOutcome::Win {
            winner: if dealer_wins { dealer } else { dealer.other() },
        }
    );
    settlement
}

#[test]
fn wins_and_draws_advance_the_dealer_hand_and_honba_in_every_mode() {
    for dealer in [Seat::First, Seat::Second] {
        let mut points = [80_000; 2];
        points[usize::from(dealer == Seat::First)] = 120_000;
        let dealer_win = winning_settlement(dealer, true, [100_000; 2], 4);
        let child_win = winning_settlement(dealer, false, points, 4);
        for mode in [Mode::Deathmatch, Mode::East, Mode::Half] {
            let state = MatchState {
                mode,
                hand: 1,
                dealer,
                honba: 4,
            };
            assert_eq!(
                advance(state, &dealer_win, Decision::PlayOn),
                Ok(MatchProgress::NextRound {
                    state: MatchState { honba: 5, ..state },
                    points: dealer_win.points(),
                    deposits: dealer_win.deposits(),
                })
            );
            assert_eq!(
                advance(state, &child_win, Decision::PlayOn),
                Ok(MatchProgress::NextRound {
                    state: MatchState {
                        hand: 2,
                        dealer: dealer.other(),
                        honba: 0,
                        ..state
                    },
                    points: child_win.points(),
                    deposits: child_win.deposits(),
                })
            );
        }
    }
    let round = draw_round([100_000; 2], 0);
    let no_claims = settle_exhaustive_draw(&round, [false, false]).unwrap();
    for (mode, hand) in [(Mode::Deathmatch, 37), (Mode::East, 1), (Mode::Half, 2)] {
        let state = MatchState {
            mode,
            hand,
            dealer: Seat::First,
            honba: 4,
        };
        assert_eq!(
            advance(state, &no_claims, Decision::PlayOn),
            Ok(MatchProgress::NextRound {
                state: MatchState {
                    hand: hand + 1,
                    dealer: Seat::Second,
                    honba: 5,
                    ..state
                },
                points: [100_000; 2],
                deposits: 0,
            })
        );
    }
}

#[test]
fn all_last_dealer_tenpai_finishes_only_as_sole_leader() {
    for (mode, last) in [(Mode::East, 2), (Mode::Half, 4)] {
        for (initial, expected, ends) in [
            ([99_000, 101_000], [102_000, 98_000], true),
            ([97_000, 103_000], [100_000, 100_000], false),
            ([96_000, 104_000], [99_000, 101_000], false),
        ] {
            let round = draw_round(initial, 0);
            let settlement = settle_exhaustive_draw(&round, [true, false]).unwrap();
            let state = MatchState {
                mode,
                hand: last,
                dealer: Seat::First,
                honba: 4,
            };
            let expected_progress = if ends {
                MatchProgress::Finished {
                    points: expected,
                    winner: Some(Seat::First),
                    reason: EndReason::Scheduled,
                }
            } else {
                MatchProgress::NextRound {
                    state: MatchState { honba: 5, ..state },
                    points: expected,
                    deposits: 0,
                }
            };
            assert_eq!(
                advance(state, &settlement, Decision::PlayOn),
                Ok(expected_progress)
            );
        }
        let round = draw_round([99_000; 2], 2);
        let settlement = settle_exhaustive_draw(&round, [false; 2]).unwrap();
        let state = MatchState {
            mode,
            hand: last,
            dealer: Seat::First,
            honba: 4,
        };
        assert_eq!(
            advance(state, &settlement, Decision::PlayOn),
            Ok(MatchProgress::Finished {
                points: [100_000; 2],
                winner: None,
                reason: EndReason::Scheduled,
            })
        );
    }
}

#[test]
fn second_seat_dealer_also_needs_a_sole_lead_for_tenpai_stop() {
    for (initial, expected, ends) in [
        ([101_000, 99_000], [98_000, 102_000], true),
        ([103_000, 97_000], [100_000, 100_000], false),
        ([104_000, 96_000], [101_000, 99_000], false),
    ] {
        let round = exhausted([D, A], "2456777889", Seat::Second, initial, 0, [false; 2]);
        assert_eq!(actual_tenpai(&round), [false, true]);
        let settlement = settle_exhaustive_draw(&round, [false, true]).unwrap();
        let state = MatchState {
            mode: Mode::Half,
            hand: 4,
            dealer: Seat::Second,
            honba: 4,
        };
        let progress = if ends {
            MatchProgress::Finished {
                points: expected,
                winner: Some(Seat::Second),
                reason: EndReason::Scheduled,
            }
        } else {
            MatchProgress::NextRound {
                state: MatchState { honba: 5, ..state },
                points: expected,
                deposits: 0,
            }
        };
        assert_eq!(advance(state, &settlement, Decision::PlayOn), Ok(progress));
    }
}

#[test]
fn all_last_dealer_win_ties_or_trails_then_repeats_but_child_win_ends() {
    for (mode, last) in [(Mode::East, 2), (Mode::Half, 4)] {
        for (initial, expected, ends) in [
            ([53_000, 147_000], [101_000, 99_000], true),
            ([52_000, 148_000], [100_000, 100_000], false),
            ([51_000, 149_000], [99_000, 101_000], false),
        ] {
            let settlement = winning_settlement(Seat::First, true, initial, 0);
            assert_eq!(settlement.points(), expected);
            let state = MatchState {
                mode,
                hand: last,
                dealer: Seat::First,
                honba: 0,
            };
            let expected_progress = if ends {
                MatchProgress::Finished {
                    points: expected,
                    winner: Some(Seat::First),
                    reason: EndReason::Scheduled,
                }
            } else {
                MatchProgress::NextRound {
                    state: MatchState { honba: 1, ..state },
                    points: expected,
                    deposits: 0,
                }
            };
            assert_eq!(
                advance(state, &settlement, Decision::PlayOn),
                Ok(expected_progress)
            );
        }
        let settlement = winning_settlement(Seat::First, false, [170_000, 30_000], 0);
        let state = MatchState {
            mode,
            hand: last,
            dealer: Seat::First,
            honba: 0,
        };
        assert_eq!(
            advance(state, &settlement, Decision::PlayOn),
            Ok(MatchProgress::Finished {
                points: [106_000, 94_000],
                winner: Some(Seat::First),
                reason: EndReason::Scheduled,
            })
        );
    }
}

#[test]
fn t15_chombo_repeats_all_last_before_dealer_tenpai_stop_unless_bankrupt() {
    for (initial, points, bankrupt) in [
        ([100_000, 100_000], [132_000, 68_000], false),
        ([168_000, 32_000], [200_000, 0], false),
        ([169_000, 31_000], [201_000, -1_000], true),
    ] {
        let round = draw_round(initial, 0);
        let settlement = settle_exhaustive_draw(&round, [true, true]).unwrap();
        for (mode, last) in [(Mode::East, 2), (Mode::Half, 4)] {
            let state = MatchState {
                mode,
                hand: last,
                dealer: Seat::First,
                honba: 4,
            };
            let expected = if bankrupt {
                MatchProgress::Finished {
                    points,
                    winner: Some(Seat::First),
                    reason: EndReason::Bankruptcy {
                        loser: Seat::Second,
                    },
                }
            } else {
                MatchProgress::NextRound {
                    state,
                    points,
                    deposits: 0,
                }
            };
            assert_eq!(advance(state, &settlement, Decision::PlayOn), Ok(expected));
        }
    }
}

#[test]
fn zero_after_refund_repeats_with_previous_deposits_and_honba() {
    let round = exhausted(
        [A, D],
        "2456777889",
        Seat::First,
        [167_000, 32_000],
        1,
        [true, false],
    );
    let settlement = settle_exhaustive_draw(&round, [false, true]).unwrap();
    let state = MatchState {
        mode: Mode::East,
        hand: 2,
        dealer: Seat::First,
        honba: 4,
    };
    assert_eq!(
        advance(state, &settlement, Decision::PlayOn),
        Ok(MatchProgress::NextRound {
            state,
            points: [199_000, 0],
            deposits: 1,
        })
    );
}

#[test]
fn t07_action_chombo_refunds_the_dealers_own_riichi_before_bankruptcy() {
    for (dealer_points, expected, bankrupt) in [
        (48_000, [0, 199_000], false),
        (47_000, [-1_000, 200_000], true),
    ] {
        let mut round = Round::start(
            fixture(A, C, "56"),
            Seat::First,
            [dealer_points, 199_000 - dealer_points],
            1,
            4,
        )
        .unwrap();
        let first_draw = round.player(Seat::First).drawn().unwrap();
        round = round
            .apply(Seat::First, Action::Riichi(first_draw))
            .unwrap();
        round = round.apply(Seat::Second, Action::Pass).unwrap();
        assert_eq!(round.points()[0], dealer_points - 1_000);
        let second_draw = round.player(Seat::Second).drawn().unwrap();
        round = round
            .apply(Seat::Second, Action::Discard(second_draw))
            .unwrap();
        round = round.apply(Seat::First, Action::Ron).unwrap();
        let settlement = settlement_from_round(&round).unwrap();
        assert_eq!((settlement.points(), settlement.deposits()), (expected, 1));
        let state = MatchState {
            mode: Mode::East,
            hand: 2,
            dealer: Seat::First,
            honba: 4,
        };
        let progress = advance(state, &settlement, Decision::PlayOn).unwrap();
        if bankrupt {
            assert_eq!(
                progress,
                MatchProgress::Finished {
                    points: [-1_000, 201_000],
                    winner: Some(Seat::Second),
                    reason: EndReason::Bankruptcy { loser: Seat::First },
                }
            );
        } else {
            assert_eq!(
                progress,
                MatchProgress::NextRound {
                    state,
                    points: expected,
                    deposits: 1
                }
            );
        }
    }
}

#[test]
fn simultaneous_chombo_and_noten_payment_check_negative_only_after_settlement() {
    for (initial, expected, bankrupt) in [
        ([16_000, 184_000], [0, 200_000], false),
        ([15_000, 185_000], [-1_000, 201_000], true),
    ] {
        let round = exhausted([B, D], "1567778899", Seat::First, initial, 0, [false; 2]);
        let settlement = settle_exhaustive_draw(&round, [true; 2]).unwrap();
        let state = MatchState {
            mode: Mode::Deathmatch,
            hand: 1,
            dealer: Seat::First,
            honba: 4,
        };
        let progress = advance(state, &settlement, Decision::PlayOn).unwrap();
        if bankrupt {
            assert_eq!(
                progress,
                MatchProgress::Finished {
                    points: expected,
                    winner: Some(Seat::Second),
                    reason: EndReason::Bankruptcy { loser: Seat::First }
                }
            );
        } else {
            assert_eq!(
                progress,
                MatchProgress::NextRound {
                    state,
                    points: expected,
                    deposits: 0
                }
            );
        }
    }
    for (initial, expected, bankrupt) in [
        ([197_000, 3_000], [200_000, 0], false),
        ([198_000, 2_000], [201_000, -1_000], true),
    ] {
        let round = draw_round(initial, 0);
        let settlement = settle_exhaustive_draw(&round, [true, false]).unwrap();
        let state = MatchState {
            mode: Mode::Deathmatch,
            hand: 1,
            dealer: Seat::First,
            honba: 4,
        };
        let progress = advance(state, &settlement, Decision::PlayOn).unwrap();
        if bankrupt {
            assert_eq!(
                progress,
                MatchProgress::Finished {
                    points: expected,
                    winner: Some(Seat::First),
                    reason: EndReason::Bankruptcy {
                        loser: Seat::Second
                    }
                }
            );
        } else {
            assert_eq!(
                progress,
                MatchProgress::NextRound {
                    state: MatchState { honba: 5, ..state },
                    points: expected,
                    deposits: 0
                }
            );
        }
    }
}

#[test]
fn agreed_draw_is_deathmatch_only_and_does_not_override_bankruptcy() {
    let round = draw_round([98_000, 100_000], 2);
    let settlement = settle_exhaustive_draw(&round, [false; 2]).unwrap();
    let state = MatchState {
        mode: Mode::Deathmatch,
        hand: 25,
        dealer: Seat::First,
        honba: 4,
    };
    assert_eq!(
        advance(state, &settlement, Decision::AgreeDraw),
        Ok(MatchProgress::Finished {
            points: [98_000, 102_000],
            winner: None,
            reason: EndReason::AgreedDraw,
        })
    );
    for mode in [Mode::East, Mode::Half] {
        assert_eq!(
            advance(
                MatchState {
                    mode,
                    hand: 1,
                    ..state
                },
                &settlement,
                Decision::AgreeDraw
            ),
            Err(Error::InvalidAgreement)
        );
    }
    let round = draw_round([198_000, 2_000], 0);
    let settlement = settle_exhaustive_draw(&round, [true, false]).unwrap();
    assert_eq!(
        advance(state, &settlement, Decision::AgreeDraw),
        Ok(MatchProgress::Finished {
            points: [201_000, -1_000],
            winner: Some(Seat::First),
            reason: EndReason::Bankruptcy {
                loser: Seat::Second
            },
        })
    );
}

#[test]
fn draw_settlements_and_progress_conserve_points_across_balance_ranges() {
    for deposits in [0u16, 1, 2, 10, 100, 199, 200] {
        for first in 0..=200 - i32::from(deposits) {
            let points = [first * 1_000, (200 - i32::from(deposits) - first) * 1_000];
            let round = draw_round(points, deposits);
            for declarations in [[false, false], [true, false], [false, true], [true, true]] {
                let settlement = settle_exhaustive_draw(&round, declarations).unwrap();
                let settled = settlement.points();
                assert_eq!(
                    settled[0] + settled[1] + i32::from(settlement.deposits()) * 1_000,
                    200_000
                );
                for (mode, hand) in [(Mode::Deathmatch, 1), (Mode::East, 2)] {
                    let state = MatchState {
                        mode,
                        hand,
                        dealer: Seat::First,
                        honba: 4,
                    };
                    match advance(state, &settlement, Decision::PlayOn).unwrap() {
                        MatchProgress::NextRound {
                            points, deposits, ..
                        } => {
                            assert!(settled.iter().all(|point| *point >= 0));
                            assert_eq!(points, settled);
                            assert_eq!(
                                points[0] + points[1] + i32::from(deposits) * 1_000,
                                200_000
                            );
                        }
                        MatchProgress::Finished { points, reason, .. } => {
                            assert_eq!(points[0] + points[1], 200_000);
                            assert_eq!(
                                matches!(reason, EndReason::Bankruptcy { .. }),
                                settled.iter().any(|point| *point < 0)
                            );
                        }
                    }
                }
            }
        }
    }
}

#[test]
fn invalid_states_are_rejected_instead_of_wrapping_counters_or_balances() {
    assert_eq!(
        Round::start(fixture(A, D, ""), Seat::First, [100_001, 99_999], 0, 0),
        Err(chinitsu_engine::round::Error::InvalidBalances)
    );
    let round = draw_round([100_000; 2], 0);
    let retained = settle_exhaustive_draw(&round, [true, false]).unwrap();
    let rotated = settle_exhaustive_draw(&round, [false; 2]).unwrap();
    for (mode, hand) in [
        (Mode::East, 0),
        (Mode::East, 3),
        (Mode::Half, 5),
        (Mode::Deathmatch, 0),
    ] {
        let state = MatchState {
            mode,
            hand,
            dealer: Seat::First,
            honba: 0,
        };
        assert_eq!(
            advance(state, &retained, Decision::PlayOn),
            Err(Error::InvalidRound)
        );
    }
    let max_honba = MatchState {
        mode: Mode::Deathmatch,
        hand: 1,
        dealer: Seat::First,
        honba: u32::MAX,
    };
    assert_eq!(
        advance(max_honba, &retained, Decision::PlayOn),
        Err(Error::CounterOverflow)
    );
    let max_hand = MatchState {
        hand: u64::MAX,
        honba: 0,
        ..max_honba
    };
    assert_eq!(
        advance(max_hand, &rotated, Decision::PlayOn),
        Err(Error::CounterOverflow)
    );
}
