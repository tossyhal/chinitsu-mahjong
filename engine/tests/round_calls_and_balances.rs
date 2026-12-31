use chinitsu_engine::{
    match_play::{
        Decision, EndReason, Error as MatchError, MatchProgress, MatchState, Mode, advance,
        settlement_from_round,
    },
    round::{Action, ChomboReason, Error, MeldKind, Outcome, Phase, Round, Seat, finalize},
    tiles::{Deal, Tile},
};

const TENPAI: &str = "1112345678999";
const NOTEN: &str = "1122344567899";
const RESPONDER: &str = "1223344667778";

fn deal(first: &str, second: &str, wall: &str) -> Deal {
    let mut used = [0u8; 9];
    let mut order = Vec::new();
    for digit in first.bytes().chain(second.bytes()).chain(wall.bytes()) {
        let rank = usize::from(digit - b'1');
        assert!(rank < 9 && used[rank] < 4);
        order.push(Tile::new(rank as u8 * 4 + used[rank]).unwrap());
        used[rank] += 1;
    }
    assert_eq!((first.len(), second.len()), (13, 13));
    for (rank, count) in used.into_iter().enumerate() {
        for copy in count..4 {
            order.push(Tile::new(rank as u8 * 4 + copy).unwrap());
        }
    }
    Deal::new(order.try_into().unwrap()).unwrap()
}

fn start(first: &str, second: &str, wall: &str) -> Round {
    Round::start(deal(first, second, wall), Seat::First, [100_000; 2], 0, 0).unwrap()
}

fn tiles(round: &Round, seat: Seat, rank: u8, count: usize) -> Vec<Tile> {
    let selected: Vec<_> = round
        .player(seat)
        .concealed()
        .iter()
        .copied()
        .filter(|tile| tile.rank() == rank)
        .take(count)
        .collect();
    assert_eq!(selected.len(), count);
    selected
}

#[test]
fn response_selection_errors_precede_riichi_and_combination_penalties() {
    for (first, tenpai) in [(TENPAI, true), (NOTEN, false)] {
        let round = start(first, RESPONDER, "5");
        let discard = round.player(Seat::First).drawn().unwrap();
        let pending = round.apply(Seat::First, Action::Riichi(discard)).unwrap();
        let snapshot = pending.clone();
        let owned = tiles(&pending, Seat::Second, 3, 1)[0];
        for action in [
            Action::Chi([owned, owned]),
            Action::Pon([owned, owned]),
            Action::OpenKan([owned, owned, discard]),
        ] {
            assert_eq!(
                pending.apply(Seat::Second, action),
                Err(Error::DuplicateTile)
            );
        }
        for action in [
            Action::Chi([discard, discard]),
            Action::Pon([owned, discard]),
            Action::OpenKan([owned, discard, owned]),
        ] {
            assert_eq!(
                pending.apply(Seat::Second, action),
                Err(Error::TileNotOwned)
            );
        }
        assert_eq!(
            pending.apply(Seat::Second, Action::Tsumo),
            Err(Error::WrongSeatOrPhase)
        );
        assert_eq!(pending, snapshot);

        let ron = pending.apply(Seat::Second, Action::Ron).unwrap();
        assert!(matches!(
            ron.phase(),
            Phase::Ended(Outcome::Win {
                winner: Seat::Second,
                ..
            })
        ));
        assert_eq!(ron.deposits(), 0);
        for (action, reason) in [
            (
                Action::Chi([
                    tiles(&pending, Seat::Second, 3, 1)[0],
                    tiles(&pending, Seat::Second, 6, 1)[0],
                ]),
                ChomboReason::InvalidCall,
            ),
            (
                Action::OpenKan([1, 2, 3].map(|rank| tiles(&pending, Seat::Second, rank, 1)[0])),
                ChomboReason::InvalidKan,
            ),
        ] {
            let result = pending.apply(Seat::Second, action).unwrap();
            let expected = if tenpai {
                (Seat::Second, reason)
            } else {
                (Seat::First, ChomboReason::NotenRiichi)
            };
            assert!(
                matches!(result.phase(), Phase::Ended(Outcome::Chombo { offender, reason, .. }) if (*offender, *reason) == expected)
            );
            assert_eq!(result.wall_len(), pending.wall_len());
            assert_eq!(result.deposits(), 0);
            assert!(result.inventory_is_valid());
        }
    }
}

#[test]
fn response_phase_restrictions_precede_selection_checks() {
    let mut round = start(TENPAI, RESPONDER, "6852345589");
    let mut seat = Seat::First;
    for draw in 0..10 {
        let tile = round.player(seat).drawn().unwrap();
        round = round.apply(seat, Action::Discard(tile)).unwrap();
        let responder = seat.other();
        if draw == 9 {
            let owned = round.player(responder).concealed()[0];
            for action in [
                Action::Chi([owned, owned]),
                Action::Pon([owned, owned]),
                Action::OpenKan([owned, owned, owned]),
            ] {
                assert_eq!(round.apply(responder, action), Err(Error::WrongSeatOrPhase));
            }
        }
        round = round.apply(responder, Action::Pass).unwrap();
        seat = responder;
    }
    assert_eq!(round.phase(), &Phase::Ended(Outcome::ExhaustiveDraw));

    let mut round = start(TENPAI, RESPONDER, "56");
    let tile = round.player(Seat::First).drawn().unwrap();
    round = round.apply(Seat::First, Action::Riichi(tile)).unwrap();
    round = round.apply(Seat::Second, Action::Pass).unwrap();
    let tile = round.player(Seat::Second).drawn().unwrap();
    round = round.apply(Seat::Second, Action::Riichi(tile)).unwrap();
    round = round.apply(Seat::First, Action::Pass).unwrap();
    let tile = round.player(Seat::First).drawn().unwrap();
    round = round.apply(Seat::First, Action::Discard(tile)).unwrap();
    let owned = round.player(Seat::Second).concealed()[0];
    for action in [
        Action::Chi([owned, owned]),
        Action::Pon([owned, owned]),
        Action::OpenKan([owned, owned, owned]),
    ] {
        assert_eq!(
            round.apply(Seat::Second, action),
            Err(Error::WrongSeatOrPhase)
        );
    }

    let mut round = start("2222333344446", "1111555577778", "6899998866");
    for rank in [2, 3, 4, 6] {
        let player = round.player(Seat::First);
        let selected: Vec<_> = player
            .concealed()
            .iter()
            .copied()
            .chain(player.drawn())
            .filter(|tile| tile.rank() == rank)
            .collect();
        round = round
            .apply(Seat::First, Action::ClosedKan(selected.try_into().unwrap()))
            .unwrap();
    }
    let tile = round.player(Seat::First).drawn().unwrap();
    round = round.apply(Seat::First, Action::Discard(tile)).unwrap();
    let owned = round.player(Seat::Second).concealed()[0];
    assert_eq!(
        round.apply(Seat::Second, Action::OpenKan([owned, owned, owned])),
        Err(Error::WrongSeatOrPhase)
    );
}

#[test]
fn calls_move_exact_physical_tiles_once_and_keep_their_distinct_turns() {
    for kind in [MeldKind::Chi, MeldKind::Pon, MeldKind::OpenKan] {
        let (first, second, wall) = if kind == MeldKind::Chi {
            (TENPAI, RESPONDER, "5")
        } else {
            ("1223344667788", "1112555678899", "5932346794")
        };
        let round = start(first, second, wall);
        let discard = round.player(Seat::First).drawn().unwrap();
        let pending = round.apply(Seat::First, Action::Discard(discard)).unwrap();
        let selected = match kind {
            MeldKind::Chi => vec![
                tiles(&pending, Seat::Second, 3, 1)[0],
                tiles(&pending, Seat::Second, 4, 1)[0],
            ],
            MeldKind::Pon => tiles(&pending, Seat::Second, 5, 2),
            MeldKind::OpenKan => tiles(&pending, Seat::Second, 5, 3),
            _ => unreachable!(),
        };
        let action = match kind {
            MeldKind::Chi => Action::Chi(selected.clone().try_into().unwrap()),
            MeldKind::Pon => Action::Pon(selected.clone().try_into().unwrap()),
            MeldKind::OpenKan => Action::OpenKan(selected.clone().try_into().unwrap()),
            _ => unreachable!(),
        };
        let result = pending.apply(Seat::Second, action).unwrap();
        let player = result.player(Seat::Second);
        let mut expected_tiles = vec![discard];
        expected_tiles.extend_from_slice(&selected);
        assert_eq!(player.melds().len(), 1);
        assert_eq!(player.melds()[0].kind, kind);
        assert_eq!(player.melds()[0].tiles, expected_tiles);
        assert!(
            selected
                .iter()
                .all(|tile| !player.concealed().contains(tile))
        );
        assert!(result.player(Seat::First).river()[0].claimed);
        assert!(!pending.player(Seat::First).river()[0].claimed);
        assert!(matches!(
            result.phase(),
            Phase::Discard {
                seat: Seat::Second,
                ..
            }
        ));
        assert_eq!(player.drawn().is_some(), kind == MeldKind::OpenKan);
        assert_eq!(
            result.wall_len(),
            pending.wall_len() - usize::from(kind == MeldKind::OpenKan)
        );
        assert_eq!((result.points(), result.deposits()), ([100_000; 2], 0));
        assert!(pending.inventory_is_valid());
        assert!(result.inventory_is_valid());
    }
}

#[test]
fn final_balances_validate_units_conservation_and_distribution_overflow() {
    for (points, deposits) in [
        ([100_001, 99_999], 0),
        ([99_500, 99_500], 1),
        ([99_000, 99_000], 1),
        ([-1_000, -1_000], 202),
        ([-2_147_284_000, 2_147_483_000], 1),
        ([2_147_284_000, -2_147_284_000], 200),
    ] {
        assert_eq!(finalize(points, deposits), Err(Error::InvalidBalances));
    }
    for (points, deposits, expected, bankrupt) in [
        (
            [-2_147_283_000, 2_147_482_000],
            1,
            [-2_147_283_000, 2_147_483_000],
            Some(Seat::First),
        ),
        (
            [2_147_283_000, -2_147_283_000],
            200,
            [2_147_483_000, -2_147_283_000],
            Some(Seat::Second),
        ),
        ([99_000, 99_000], 2, [100_000, 100_000], None),
        ([0, 199_000], 1, [0, 200_000], None),
    ] {
        let result = finalize(points, deposits).unwrap();
        assert_eq!((result.points, result.bankrupt), (expected, bankrupt));
    }
}

#[test]
fn progression_carries_deposits_until_end_and_bankruptcy_beats_agreement() {
    let state = MatchState {
        mode: Mode::Deathmatch,
        hand: 1,
        dealer: Seat::First,
        honba: 0,
    };
    for (first, settled, finished, bankrupt) in [
        (99_000, [51_000, 148_000], [51_000, 149_000], false),
        (47_000, [-1_000, 200_000], [-1_000, 201_000], true),
    ] {
        let round = Round::start(
            deal(NOTEN, RESPONDER, "5"),
            Seat::First,
            [first, 199_000 - first],
            1,
            0,
        )
        .unwrap();
        let round = round.apply(Seat::First, Action::Tsumo).unwrap();
        let settlement = settlement_from_round(&round).unwrap();
        assert_eq!((settlement.points(), settlement.deposits()), (settled, 1));
        if !bankrupt {
            assert_eq!(
                advance(state, &settlement, Decision::PlayOn),
                Ok(MatchProgress::NextRound {
                    state,
                    points: settled,
                    deposits: 1
                })
            );
        }
        assert_eq!(
            advance(state, &settlement, Decision::AgreeDraw),
            Ok(MatchProgress::Finished {
                points: finished,
                winner: bankrupt.then_some(Seat::Second),
                reason: if bankrupt {
                    EndReason::Bankruptcy { loser: Seat::First }
                } else {
                    EndReason::AgreedDraw
                },
            })
        );
        let invalid = MatchState {
            mode: Mode::East,
            hand: 0,
            honba: u32::MAX,
            ..state
        };
        assert_eq!(
            advance(invalid, &settlement, Decision::AgreeDraw),
            Err(MatchError::InvalidRound)
        );
        let invalid = MatchState { hand: 1, ..invalid };
        assert_eq!(
            advance(invalid, &settlement, Decision::AgreeDraw),
            Err(MatchError::CounterOverflow)
        );
        let invalid = MatchState {
            honba: 0,
            ..invalid
        };
        assert_eq!(
            advance(invalid, &settlement, Decision::AgreeDraw),
            Err(MatchError::InvalidAgreement)
        );
    }
}
