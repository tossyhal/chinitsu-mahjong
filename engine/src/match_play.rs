//! Deterministic settlement and progression after a round.
//!
//! This module handles secret hand information and is for trusted server use only.

use crate::round::{self, ChomboReason, Outcome, Phase, Round, Seat};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Error {
    WrongPhase,
    InvalidBalances,
    InvalidRound,
    InvalidAgreement,
    CounterOverflow,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Offenders {
    One(Seat),
    Both,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ChomboCause {
    Action(ChomboReason),
    FalseTenpai { declared_tenpai: [bool; 2] },
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SettledOutcome {
    Win {
        winner: Seat,
    },
    Draw {
        declared_tenpai: [bool; 2],
    },
    Chombo {
        offenders: Offenders,
        cause: ChomboCause,
    },
}

/// A single settled round. Points exclude the deposits still carried forward.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Settlement {
    points: [i32; 2],
    deposits: u16,
    outcome: SettledOutcome,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Mode {
    Deathmatch,
    East,
    Half,
}

/// The hand number is one-based: East 1/2 then South 1/2 in scheduled modes.
/// In a deathmatch it increases on each dealer change, without an all-last hand.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct MatchState {
    pub mode: Mode,
    pub hand: u64,
    pub dealer: Seat,
    pub honba: u32,
}

impl MatchState {
    fn last_hand(self) -> Option<u64> {
        match self.mode {
            Mode::Deathmatch => None,
            Mode::East => Some(2),
            Mode::Half => Some(4),
        }
    }

    pub fn is_valid(self) -> bool {
        self.hand > 0 && self.last_hand().is_none_or(|last| self.hand <= last)
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Decision {
    PlayOn,
    AgreeDraw,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum EndReason {
    Bankruptcy { loser: Seat },
    Scheduled,
    AgreedDraw,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum MatchProgress {
    NextRound {
        state: MatchState,
        points: [i32; 2],
        deposits: u16,
    },
    Finished {
        points: [i32; 2],
        winner: Option<Seat>,
        reason: EndReason,
    },
}

/// Decide the next hand or final match result after an atomic settlement.
///
/// `state` must describe the settled round. `AgreeDraw` is allowed only in a
/// deathmatch, after both players have agreed between rounds. The table owns
/// agreement deadlines, unique round IDs, persistence and duplicate prevention.
pub fn advance(
    state: MatchState,
    settlement: &Settlement,
    decision: Decision,
) -> Result<MatchProgress, Error> {
    if !state.is_valid() {
        return Err(Error::InvalidRound);
    }
    if state.honba > Round::MAX_HONBA {
        return Err(Error::CounterOverflow);
    }
    if decision == Decision::AgreeDraw && state.mode != Mode::Deathmatch {
        return Err(Error::InvalidAgreement);
    }
    let balances = round::validate_balances(settlement.points, settlement.deposits)
        .map_err(|_| Error::InvalidBalances)?;
    let bankrupt = balances.bankrupt();
    if bankrupt.is_some() || decision == Decision::AgreeDraw {
        let (winner, reason) = match bankrupt {
            Some(loser) => (Some(loser.other()), EndReason::Bankruptcy { loser }),
            None => (None, EndReason::AgreedDraw),
        };
        return Ok(MatchProgress::Finished {
            points: balances.finalize().points,
            winner,
            reason,
        });
    }

    let dealer_continues = match settlement.outcome {
        SettledOutcome::Win { winner } => winner == state.dealer,
        SettledOutcome::Draw { declared_tenpai } => declared_tenpai[state.dealer.index()],
        SettledOutcome::Chombo { .. } => {
            return Ok(MatchProgress::NextRound {
                state,
                points: settlement.points,
                deposits: settlement.deposits,
            });
        }
    };
    if state.last_hand() == Some(state.hand)
        && (!dealer_continues
            || settlement.points[state.dealer.index()]
                > settlement.points[state.dealer.other().index()])
    {
        let final_balances = balances.finalize();
        let winner = match final_balances.points[0].cmp(&final_balances.points[1]) {
            std::cmp::Ordering::Greater => Some(Seat::First),
            std::cmp::Ordering::Less => Some(Seat::Second),
            std::cmp::Ordering::Equal => None,
        };
        return Ok(MatchProgress::Finished {
            points: final_balances.points,
            winner,
            reason: EndReason::Scheduled,
        });
    }
    let mut next = state;
    if !dealer_continues {
        next.dealer = state.dealer.other();
        next.hand = state.hand.checked_add(1).ok_or(Error::CounterOverflow)?;
    }
    next.honba = match settlement.outcome {
        SettledOutcome::Win { .. } if !dealer_continues => 0,
        SettledOutcome::Win { .. } | SettledOutcome::Draw { .. } => {
            if state.honba == Round::MAX_HONBA {
                return Err(Error::CounterOverflow);
            }
            state.honba + 1
        }
        SettledOutcome::Chombo { .. } => unreachable!(),
    };
    Ok(MatchProgress::NextRound {
        state: next,
        points: settlement.points,
        deposits: settlement.deposits,
    })
}

impl Settlement {
    pub fn points(&self) -> [i32; 2] {
        self.points
    }

    pub fn deposits(&self) -> u16 {
        self.deposits
    }

    pub fn outcome(&self) -> SettledOutcome {
        self.outcome
    }
}

/// Read an already-settled win or action chombo without applying its payment again.
/// Exhaustive draws must instead be resolved with `settle_exhaustive_draw`.
pub fn settlement_from_round(round: &Round) -> Result<Settlement, Error> {
    let outcome = match round.phase() {
        Phase::Ended(Outcome::Win { winner, .. }) => SettledOutcome::Win { winner: *winner },
        Phase::Ended(Outcome::Chombo {
            offender, reason, ..
        }) => SettledOutcome::Chombo {
            offenders: Offenders::One(*offender),
            cause: ChomboCause::Action(*reason),
        },
        _ => return Err(Error::WrongPhase),
    };
    round::validate_balances(round.points(), round.deposits())
        .map_err(|_| Error::InvalidBalances)?;
    Ok(Settlement {
        points: round.points(),
        deposits: round.deposits(),
        outcome,
    })
}

/// Resolve a wall-exhausted round after both declarations are fixed.
///
/// Arrays are ordered First, Second. Riichi players
/// are forced to declare tenpai regardless of the supplied declarations.
/// The original round is unchanged, and the table must persist the result once.
pub fn settle_exhaustive_draw(round: &Round, declarations: [bool; 2]) -> Result<Settlement, Error> {
    if !matches!(round.phase(), Phase::Ended(Outcome::ExhaustiveDraw)) || round.wall_len() != 0 {
        return Err(Error::WrongPhase);
    }
    let mut points = round.points();
    let mut deposits = round.deposits();
    round::validate_balances(points, deposits).map_err(|_| Error::InvalidBalances)?;
    if points.iter().any(|&point| point < 0) {
        return Err(Error::InvalidBalances);
    }

    let seats = [Seat::First, Seat::Second];
    let declared_tenpai =
        seats.map(|seat| declarations[seat.index()] || round.player(seat).riichi().is_some());
    let false_tenpai =
        seats.map(|seat| declared_tenpai[seat.index()] && round.player(seat).waits().is_empty());
    let offenders = match false_tenpai {
        [true, true] => Some(Offenders::Both),
        [true, false] => Some(Offenders::One(Seat::First)),
        [false, true] => Some(Offenders::One(Seat::Second)),
        [false, false] => None,
    };
    let outcome = if let Some(offenders) = offenders {
        (points, deposits) = round.chombo_balances(false_tenpai);
        SettledOutcome::Chombo {
            offenders,
            cause: ChomboCause::FalseTenpai { declared_tenpai },
        }
    } else {
        if declared_tenpai[0] != declared_tenpai[1] {
            let winner = usize::from(!declared_tenpai[0]);
            points[winner] += 3_000;
            points[1 - winner] -= 3_000;
        }
        SettledOutcome::Draw { declared_tenpai }
    };
    round::validate_balances(points, deposits).map_err(|_| Error::InvalidBalances)?;
    Ok(Settlement {
        points,
        deposits,
        outcome,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn advance_rejects_invalid_balances_before_continuing_or_finishing() {
        let state = MatchState {
            mode: Mode::Deathmatch,
            hand: 1,
            dealer: Seat::First,
            honba: 0,
        };
        for (points, deposits) in [
            ([100_000, 99_000], 0),
            ([100_001, 99_999], 0),
            ([-2_147_284_000, 2_147_483_000], 1),
        ] {
            let settlement = Settlement {
                points,
                deposits,
                outcome: SettledOutcome::Draw {
                    declared_tenpai: [false; 2],
                },
            };
            for decision in [Decision::PlayOn, Decision::AgreeDraw] {
                assert_eq!(
                    advance(state, &settlement, decision),
                    Err(Error::InvalidBalances)
                );
            }
        }
    }
}
