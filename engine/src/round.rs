//! A deterministic, server-only subset of one round.

mod scoring;

pub use scoring::{Scoring, WinningGroup, WinningShape, Yaku, Yakuman};
use std::collections::VecDeque;

use crate::{
    hand::{is_complete, waits},
    tiles::{Deal, Tile},
};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Seat {
    First,
    Second,
}

impl Seat {
    pub(crate) fn index(self) -> usize {
        match self {
            Self::First => 0,
            Self::Second => 1,
        }
    }

    pub fn other(self) -> Self {
        match self {
            Self::First => Self::Second,
            Self::Second => Self::First,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Discard {
    pub tile: Tile,
    pub claimed: bool,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum MeldKind {
    Chi,
    Pon,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Meld {
    pub kind: MeldKind,
    pub tiles: [Tile; 3],
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RiichiKind {
    Single,
    Double,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Player {
    concealed: Vec<Tile>,
    drawn: Option<Tile>,
    river: Vec<Discard>,
    melds: Vec<Meld>,
    riichi: Option<RiichiKind>,
    ippatsu: bool,
    temporary_furiten: bool,
    riichi_furiten: bool,
    draws: u8,
}

impl Player {
    pub fn concealed(&self) -> &[Tile] {
        &self.concealed
    }

    pub fn drawn(&self) -> Option<Tile> {
        self.drawn
    }

    pub fn river(&self) -> &[Discard] {
        &self.river
    }

    pub fn melds(&self) -> &[Meld] {
        &self.melds
    }

    pub fn riichi(&self) -> Option<RiichiKind> {
        self.riichi
    }

    fn counts(&self) -> [u8; 9] {
        counts(self.concealed.iter().copied())
    }

    fn waits(&self) -> Vec<u8> {
        let fixed = counts(self.melds.iter().flat_map(|meld| meld.tiles));
        waits(self.counts(), fixed, self.melds.len() as u8)
            .expect("round maintains valid hand and meld lengths")
    }

    fn can_ron(&self, tile: Tile) -> bool {
        let waits = self.waits();
        waits.contains(&tile.rank())
            && !self.temporary_furiten
            && !self.riichi_furiten
            && !self
                .river
                .iter()
                .any(|discard| waits.contains(&discard.tile.rank()))
    }
}

fn counts(tiles: impl IntoIterator<Item = Tile>) -> [u8; 9] {
    let mut result = [0; 9];
    for tile in tiles {
        result[usize::from(tile.rank() - 1)] += 1;
    }
    result
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Action {
    Discard(Tile),
    Riichi(Tile),
    Tsumo,
    Ron,
    Pass,
    Chi([Tile; 2]),
    Pon([Tile; 2]),
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Phase {
    Discard {
        seat: Seat,
        /// Ranks prohibited by a preceding chi or pon; indexed by rank minus one.
        forbidden: [bool; 9],
    },
    Response {
        discarder: Seat,
        tile: Tile,
        riichi_pending: bool,
    },
    Ended(Outcome),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ChomboReason {
    InvalidTsumo,
    InvalidRon,
    NotenRiichi,
    InvalidCall,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum WinMethod {
    Tsumo,
    Ron,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Outcome {
    Win {
        winner: Seat,
        method: WinMethod,
        tile: Tile,
        scoring: Scoring,
    },
    Chombo {
        offender: Seat,
        reason: ChomboReason,
        payment: i32,
    },
    /// Tile exhaustion only. Tenpai declarations and their settlement are pending.
    ExhaustiveDraw,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Error {
    InvalidBalances,
    WrongSeatOrPhase,
    TileNotOwned,
    DuplicateTile,
    ForbiddenDiscard,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct FinalBalances {
    pub points: [i32; 2],
    pub bankrupt: Option<Seat>,
}

/// Distribute remaining deposits at match end, without deciding the match winner.
/// Inputs must be in 1,000-point units and conserve 200,000 points with deposits.
/// `bankrupt` is determined from the settled balances before distributing deposits.
pub fn finalize(mut points: [i32; 2], deposits: u16) -> Result<FinalBalances, Error> {
    if deposits > 200
        || points.iter().any(|point| point % 1_000 != 0)
        || points.iter().all(|&point| point < 0)
        || i64::from(points[0]) + i64::from(points[1]) + i64::from(deposits) * 1_000 != 200_000
    {
        return Err(Error::InvalidBalances);
    }
    let bankrupt = if points[0] < 0 {
        Some(Seat::First)
    } else if points[1] < 0 {
        Some(Seat::Second)
    } else {
        None
    };
    match points[0].cmp(&points[1]) {
        std::cmp::Ordering::Greater => {
            points[0] = points[0]
                .checked_add(i32::from(deposits) * 1_000)
                .ok_or(Error::InvalidBalances)?;
        }
        std::cmp::Ordering::Less => {
            points[1] = points[1]
                .checked_add(i32::from(deposits) * 1_000)
                .ok_or(Error::InvalidBalances)?;
        }
        std::cmp::Ordering::Equal => {
            if !deposits.is_multiple_of(2) {
                return Err(Error::InvalidBalances);
            }
            let share = i32::from(deposits) * 500;
            points[0] = points[0].checked_add(share).ok_or(Error::InvalidBalances)?;
            points[1] = points[1].checked_add(share).ok_or(Error::InvalidBalances)?;
        }
    }
    Ok(FinalBalances { points, bankrupt })
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Round {
    players: [Player; 2],
    wall: VecDeque<Tile>,
    dealer: Seat,
    points: [i32; 2],
    deposits: u16,
    round_deposits: [bool; 2],
    honba: u16,
    calls_made: bool,
    phase: Phase,
}

impl Round {
    /// Start from a validated deal. The dealer's first draw is automatic.
    /// Initial points plus carried deposits must total 200,000.
    pub fn start(
        deal: Deal,
        dealer: Seat,
        points: [i32; 2],
        carried_deposits: u16,
        honba: u16,
    ) -> Result<Self, Error> {
        if points.iter().any(|&n| n < 0)
            || i64::from(points[0]) + i64::from(points[1]) + i64::from(carried_deposits) * 1_000
                != 200_000
        {
            return Err(Error::InvalidBalances);
        }
        let [first, second] = deal.hands;
        let player = |concealed| Player {
            concealed,
            drawn: None,
            river: Vec::new(),
            melds: Vec::new(),
            riichi: None,
            ippatsu: false,
            temporary_furiten: false,
            riichi_furiten: false,
            draws: 0,
        };
        let mut result = Self {
            players: [player(first), player(second)],
            wall: deal.wall,
            dealer,
            points,
            deposits: carried_deposits,
            round_deposits: [false; 2],
            honba,
            calls_made: false,
            phase: Phase::Discard {
                seat: dealer,
                forbidden: [false; 9],
            },
        };
        result.draw(dealer);
        Ok(result)
    }

    pub fn player(&self, seat: Seat) -> &Player {
        &self.players[seat.index()]
    }

    pub fn phase(&self) -> &Phase {
        &self.phase
    }

    pub fn points(&self) -> [i32; 2] {
        self.points
    }

    pub fn deposits(&self) -> u16 {
        self.deposits
    }

    pub fn wall_len(&self) -> usize {
        self.wall.len()
    }

    /// The engine state is secret. A table must build a separate allowlisted view.
    pub fn inventory_is_valid(&self) -> bool {
        let mut identities = [0u8; 36];
        let mut record = |tile: Tile| identities[usize::from(tile.id())] += 1;
        for &tile in &self.wall {
            record(tile);
        }
        for player in &self.players {
            for &tile in &player.concealed {
                record(tile);
            }
            if let Some(tile) = player.drawn {
                record(tile);
            }
            for discard in &player.river {
                if !discard.claimed {
                    record(discard.tile);
                }
            }
            for meld in &player.melds {
                for &tile in &meld.tiles {
                    record(tile);
                }
            }
        }
        identities.iter().all(|&n| n == 1)
    }

    /// Compute a new state from a confirmed action. Errors leave `self` unchanged.
    /// Authentication, receipt IDs, deadlines and retries belong to the table.
    pub fn apply(&self, actor: Seat, action: Action) -> Result<Self, Error> {
        let mut next = self.clone();
        next.apply_inner(actor, action)?;
        Ok(next)
    }

    fn apply_inner(&mut self, actor: Seat, action: Action) -> Result<(), Error> {
        match self.phase.clone() {
            Phase::Discard { seat, forbidden } if seat == actor => match action {
                Action::Discard(tile) => self.discard(seat, tile, forbidden, false),
                Action::Riichi(tile) => self.discard(seat, tile, forbidden, true),
                Action::Tsumo => self.tsumo(seat),
                _ => Err(Error::WrongSeatOrPhase),
            },
            Phase::Response {
                discarder,
                tile,
                riichi_pending,
            } if discarder.other() == actor => {
                self.respond(actor, action, discarder, tile, riichi_pending)
            }
            _ => Err(Error::WrongSeatOrPhase),
        }
    }

    fn draw(&mut self, seat: Seat) {
        let tile = self
            .wall
            .pop_front()
            .expect("draw only from a nonempty wall");
        let player = &mut self.players[seat.index()];
        player.drawn = Some(tile);
        player.draws += 1;
        self.phase = Phase::Discard {
            seat,
            forbidden: [false; 9],
        };
    }

    fn discard(
        &mut self,
        seat: Seat,
        tile: Tile,
        forbidden: [bool; 9],
        declare_riichi: bool,
    ) -> Result<(), Error> {
        let player = &self.players[seat.index()];
        if !player.concealed.contains(&tile) && player.drawn != Some(tile) {
            return Err(Error::TileNotOwned);
        }
        if forbidden[usize::from(tile.rank() - 1)] {
            return Err(Error::ForbiddenDiscard);
        }
        if player.riichi.is_some() && player.drawn != Some(tile) {
            return Err(Error::WrongSeatOrPhase);
        }
        if declare_riichi
            && (player.riichi.is_some()
                || player.drawn.is_none()
                || !player.melds.is_empty()
                || self.points[seat.index()] < 1_000
                || self.wall.is_empty())
        {
            return Err(Error::WrongSeatOrPhase);
        }
        let player = &mut self.players[seat.index()];
        if player.drawn == Some(tile) {
            player.drawn = None;
        } else {
            let index = player.concealed.iter().position(|&t| t == tile).unwrap();
            player.concealed.remove(index);
            if let Some(drawn) = player.drawn.take() {
                player.concealed.push(drawn);
            }
        }
        player.temporary_furiten = false;
        player.ippatsu = false;
        player.river.push(Discard {
            tile,
            claimed: false,
        });
        self.phase = Phase::Response {
            discarder: seat,
            tile,
            riichi_pending: declare_riichi,
        };
        Ok(())
    }

    fn tsumo(&mut self, seat: Seat) -> Result<(), Error> {
        let player = &self.players[seat.index()];
        let tile = player.drawn.ok_or(Error::WrongSeatOrPhase)?;
        let mut hand = player.counts();
        hand[usize::from(tile.rank() - 1)] += 1;
        if is_complete(hand, player.melds.len() as u8) {
            self.win(seat, WinMethod::Tsumo, tile);
        } else {
            self.chombo(seat, ChomboReason::InvalidTsumo);
        }
        Ok(())
    }

    fn respond(
        &mut self,
        actor: Seat,
        action: Action,
        discarder: Seat,
        tile: Tile,
        riichi_pending: bool,
    ) -> Result<(), Error> {
        if action == Action::Ron {
            if self.players[actor.index()].can_ron(tile) {
                self.win(actor, WinMethod::Ron, tile);
            } else {
                self.chombo(actor, ChomboReason::InvalidRon);
            }
            return Ok(());
        }
        match action {
            Action::Pass => {}
            Action::Chi(selected) | Action::Pon(selected) => {
                if self.wall.is_empty() || self.players[actor.index()].riichi.is_some() {
                    return Err(Error::WrongSeatOrPhase);
                }
                if selected[0] == selected[1] {
                    return Err(Error::DuplicateTile);
                }
                if selected
                    .iter()
                    .any(|t| !self.players[actor.index()].concealed.contains(t))
                {
                    return Err(Error::TileNotOwned);
                }
            }
            _ => return Err(Error::WrongSeatOrPhase),
        }
        if riichi_pending {
            if self.players[discarder.index()].waits().is_empty() {
                self.chombo(discarder, ChomboReason::NotenRiichi);
                return Ok(());
            }
            let double = self.players[discarder.index()].river.len() == 1 && !self.calls_made;
            self.players[discarder.index()].riichi = Some(if double {
                RiichiKind::Double
            } else {
                RiichiKind::Single
            });
            self.players[discarder.index()].ippatsu = true;
            self.points[discarder.index()] -= 1_000;
            self.deposits += 1;
            self.round_deposits[discarder.index()] = true;
        }
        let player = &mut self.players[actor.index()];
        if player.riichi.is_some() {
            if player.can_ron(tile) {
                player.riichi_furiten = true;
            }
        } else if player.waits().contains(&tile.rank()) {
            player.temporary_furiten = true;
        }
        match action {
            Action::Pass => {
                if self.wall.is_empty() {
                    self.phase = Phase::Ended(Outcome::ExhaustiveDraw);
                } else {
                    self.draw(actor);
                }
            }
            Action::Chi(selected) => self.claim(actor, discarder, tile, selected, MeldKind::Chi),
            Action::Pon(selected) => self.claim(actor, discarder, tile, selected, MeldKind::Pon),
            _ => unreachable!(),
        }
        Ok(())
    }

    fn claim(
        &mut self,
        actor: Seat,
        discarder: Seat,
        tile: Tile,
        selected: [Tile; 2],
        kind: MeldKind,
    ) {
        let mut ranks = [tile.rank(), selected[0].rank(), selected[1].rank()];
        ranks.sort_unstable();
        let valid = match kind {
            MeldKind::Chi => ranks[0] + 1 == ranks[1] && ranks[1] + 1 == ranks[2],
            MeldKind::Pon => ranks[0] == ranks[2],
        };
        let mut forbidden = [false; 9];
        forbidden[usize::from(tile.rank() - 1)] = true;
        if kind == MeldKind::Chi && valid {
            if tile.rank() == ranks[2] && ranks[0] > 1 {
                forbidden[usize::from(ranks[0] - 2)] = true;
            }
            if tile.rank() == ranks[0] && ranks[2] < 9 {
                forbidden[usize::from(ranks[2])] = true;
            }
        }
        let has_discard = self.players[actor.index()]
            .concealed
            .iter()
            .any(|t| !selected.contains(t) && !forbidden[usize::from(t.rank() - 1)]);
        if !valid || !has_discard {
            self.chombo(actor, ChomboReason::InvalidCall);
            return;
        }
        self.players[discarder.index()]
            .river
            .last_mut()
            .unwrap()
            .claimed = true;
        let player = &mut self.players[actor.index()];
        player.concealed.retain(|t| !selected.contains(t));
        player.melds.push(Meld {
            kind,
            tiles: [tile, selected[0], selected[1]],
        });
        self.calls_made = true;
        for player in &mut self.players {
            player.ippatsu = false;
        }
        self.phase = Phase::Discard {
            seat: actor,
            forbidden,
        };
    }

    fn chombo(&mut self, offender: Seat, reason: ChomboReason) {
        for seat in [Seat::First, Seat::Second] {
            if self.round_deposits[seat.index()] {
                self.points[seat.index()] += 1_000;
                self.deposits -= 1;
                self.round_deposits[seat.index()] = false;
            }
        }
        let payment = if offender == self.dealer {
            48_000
        } else {
            32_000
        };
        self.points[offender.index()] -= payment;
        self.points[offender.other().index()] += payment;
        self.phase = Phase::Ended(Outcome::Chombo {
            offender,
            reason,
            payment,
        });
    }

    fn win(&mut self, winner: Seat, method: WinMethod, tile: Tile) {
        let scoring = self.score(winner, method, tile.rank());
        let payment = scoring.payment();
        self.points[winner.other().index()] -= payment;
        self.points[winner.index()] += payment + i32::from(self.deposits) * 1_000;
        self.deposits = 0;
        self.round_deposits = [false; 2];
        self.phase = Phase::Ended(Outcome::Win {
            winner,
            method,
            tile,
            scoring,
        });
    }
}
