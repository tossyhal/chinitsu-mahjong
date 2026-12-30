//! A deterministic, server-only subset of one round.

mod kan;
#[cfg(test)]
#[path = "../tests/round/kan_state.rs"]
mod kan_state;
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
    OpenKan,
    ClosedKan,
    AddedKan,
}

impl MeldKind {
    fn is_kan(self) -> bool {
        matches!(self, Self::OpenKan | Self::ClosedKan | Self::AddedKan)
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Meld {
    pub kind: MeldKind,
    /// Three tiles for chi/pon, four for kan. A claimed discard always comes first.
    pub tiles: Vec<Tile>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RiichiKind {
    Single,
    Double,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum DrawSource {
    Normal,
    Rinshan,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Player {
    concealed: Vec<Tile>,
    drawn: Option<(Tile, DrawSource)>,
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
        self.drawn.map(|(tile, _)| tile)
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

    fn closed(&self) -> bool {
        self.melds.iter().all(|m| m.kind == MeldKind::ClosedKan)
    }

    fn check_selection(&self, selected: &[Tile]) -> Result<(), Error> {
        for (i, tile) in selected.iter().enumerate() {
            if selected[..i].contains(tile) {
                return Err(Error::DuplicateTile);
            }
            if !self.concealed.contains(tile) && self.drawn() != Some(*tile) {
                return Err(Error::TileNotOwned);
            }
        }
        Ok(())
    }

    fn remove_selected(&mut self, selected: &[Tile]) {
        self.concealed.extend(self.drawn());
        self.drawn = None;
        self.concealed.retain(|tile| !selected.contains(tile));
    }

    fn counts(&self) -> [u8; 9] {
        counts(self.concealed.iter().copied())
    }

    pub(crate) fn waits(&self) -> Vec<u8> {
        let fixed = counts(self.melds.iter().flat_map(|meld| &meld.tiles).copied());
        waits(self.counts(), fixed, self.melds.len() as u8)
            .expect("round maintains valid hand and meld lengths")
    }

    fn miss_ron(&mut self, tile: Tile) {
        if self.riichi.is_some() {
            self.riichi_furiten |= self.can_ron(tile);
        } else if self.waits().contains(&tile.rank()) {
            self.temporary_furiten = true;
        }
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
    OpenKan([Tile; 3]),
    ClosedKan([Tile; 4]),
    AddedKan { tile: Tile, pon: usize },
}

enum Response {
    Pass,
    Chi([Tile; 2]),
    Pon([Tile; 2]),
    OpenKan([Tile; 3]),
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
    RobKan {
        declarer: Seat,
        tile: Tile,
        pon: usize,
    },
    Ended(Outcome),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ChomboReason {
    InvalidTsumo,
    InvalidRon,
    NotenRiichi,
    InvalidCall,
    InvalidKan,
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

pub(crate) struct ValidatedBalances {
    final_points: [i32; 2],
    bankrupt: Option<Seat>,
}

impl ValidatedBalances {
    pub(crate) fn bankrupt(&self) -> Option<Seat> {
        self.bankrupt
    }

    pub(crate) fn finalize(self) -> FinalBalances {
        FinalBalances {
            points: self.final_points,
            bankrupt: self.bankrupt,
        }
    }
}

pub(crate) fn validate_balances(
    points: [i32; 2],
    deposits: u16,
) -> Result<ValidatedBalances, Error> {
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
    let total = i32::from(deposits) * 1_000;
    let awards = match points[0].cmp(&points[1]) {
        std::cmp::Ordering::Greater => [total, 0],
        std::cmp::Ordering::Less => [0, total],
        std::cmp::Ordering::Equal => {
            if !deposits.is_multiple_of(2) {
                return Err(Error::InvalidBalances);
            }
            [total / 2; 2]
        }
    };
    // Validate the projected award without changing a continuing settlement.
    let mut final_points = points;
    for (point, award) in final_points.iter_mut().zip(awards) {
        *point = point.checked_add(award).ok_or(Error::InvalidBalances)?;
    }
    Ok(ValidatedBalances {
        final_points,
        bankrupt,
    })
}

/// Distribute remaining deposits at match end, without deciding the match winner.
/// Inputs must be in 1,000-point units and conserve 200,000 points with deposits.
/// `bankrupt` is determined from the settled balances before distributing deposits.
pub fn finalize(points: [i32; 2], deposits: u16) -> Result<FinalBalances, Error> {
    validate_balances(points, deposits).map(ValidatedBalances::finalize)
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Round {
    players: [Player; 2],
    wall: VecDeque<Tile>,
    dealer: Seat,
    points: [i32; 2],
    deposits: u16,
    round_deposits: [bool; 2],
    honba: u32,
    calls_made: bool,
    phase: Phase,
}

impl Round {
    // Leave room for all 200,000 points and even the sum of all listed yakuman.
    pub(crate) const MAX_HONBA: u32 = (i32::MAX as u32 - 200_000 - 10 * 48_000) / 1_000;

    /// Start from a validated deal. The dealer's first draw is automatic.
    /// Initial points plus carried deposits must total 200,000.
    pub fn start(
        deal: Deal,
        dealer: Seat,
        points: [i32; 2],
        carried_deposits: u16,
        honba: u32,
    ) -> Result<Self, Error> {
        if honba > Self::MAX_HONBA
            || points.iter().any(|&n| n < 0 || n % 1_000 != 0)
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
        result.draw(dealer, DrawSource::Normal);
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
            if let Some(tile) = player.drawn() {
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
                Action::ClosedKan(selected) => self.closed_kan(seat, selected),
                Action::AddedKan { tile, pon } => self.declare_added_kan(seat, tile, pon),
                _ => Err(Error::WrongSeatOrPhase),
            },
            Phase::Response {
                discarder,
                tile,
                riichi_pending,
            } if discarder.other() == actor => {
                self.respond(actor, action, discarder, tile, riichi_pending)
            }
            Phase::RobKan {
                declarer,
                tile,
                pon,
            } if declarer.other() == actor => {
                match action {
                    Action::Ron => self.chombo(actor, ChomboReason::InvalidRon),
                    Action::Pass => {
                        self.players[actor.index()].miss_ron(tile);
                        self.complete_added_kan(declarer, tile, pon);
                    }
                    _ => return Err(Error::WrongSeatOrPhase),
                }
                Ok(())
            }
            _ => Err(Error::WrongSeatOrPhase),
        }
    }

    fn draw(&mut self, seat: Seat, source: DrawSource) {
        let tile = match source {
            DrawSource::Normal => self.wall.pop_front(),
            DrawSource::Rinshan => self.wall.pop_back(),
        }
        .expect("draw only from a nonempty wall");
        let player = &mut self.players[seat.index()];
        player.drawn = Some((tile, source));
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
        player.check_selection(&[tile])?;
        if forbidden[usize::from(tile.rank() - 1)] {
            return Err(Error::ForbiddenDiscard);
        }
        if player.riichi.is_some() && player.drawn() != Some(tile) {
            return Err(Error::WrongSeatOrPhase);
        }
        if declare_riichi
            && (player.riichi.is_some()
                || player.drawn.is_none()
                || !player.closed()
                || self.points[seat.index()] < 1_000
                || self.wall.is_empty())
        {
            return Err(Error::WrongSeatOrPhase);
        }
        let player = &mut self.players[seat.index()];
        player.remove_selected(&[tile]);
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
        let tile = player.drawn().ok_or(Error::WrongSeatOrPhase)?;
        let mut hand = player.counts();
        hand[usize::from(tile.rank() - 1)] += 1;
        if is_complete(hand, player.melds.len() as u8) {
            self.win(seat, WinMethod::Tsumo, tile);
        } else {
            self.chombo(seat, ChomboReason::InvalidTsumo);
        }
        Ok(())
    }

    fn ron(&mut self, actor: Seat, tile: Tile) {
        if self.player(actor).can_ron(tile) {
            self.win(actor, WinMethod::Ron, tile);
        } else {
            self.chombo(actor, ChomboReason::InvalidRon);
        }
    }

    fn respond(
        &mut self,
        actor: Seat,
        action: Action,
        discarder: Seat,
        tile: Tile,
        riichi_pending: bool,
    ) -> Result<(), Error> {
        let response = match action {
            Action::Ron => {
                self.ron(actor, tile);
                return Ok(());
            }
            Action::Pass => Response::Pass,
            Action::Chi(tiles) => {
                self.check_response_selection(actor, &tiles)?;
                Response::Chi(tiles)
            }
            Action::Pon(tiles) => {
                self.check_response_selection(actor, &tiles)?;
                Response::Pon(tiles)
            }
            Action::OpenKan(tiles) if self.kan_available() => {
                self.check_response_selection(actor, &tiles)?;
                Response::OpenKan(tiles)
            }
            _ => return Err(Error::WrongSeatOrPhase),
        };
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
        self.players[actor.index()].miss_ron(tile);
        match response {
            Response::Pass => {
                if self.wall.is_empty() {
                    self.phase = Phase::Ended(Outcome::ExhaustiveDraw);
                } else {
                    self.draw(actor, DrawSource::Normal);
                }
            }
            Response::Chi(selected) => self.claim(actor, discarder, tile, selected, MeldKind::Chi),
            Response::Pon(selected) => self.claim(actor, discarder, tile, selected, MeldKind::Pon),
            Response::OpenKan(selected) => self.open_kan(actor, discarder, tile, selected),
        }
        Ok(())
    }

    fn check_response_selection(&self, actor: Seat, selected: &[Tile]) -> Result<(), Error> {
        if self.wall.is_empty() || self.player(actor).riichi.is_some() {
            return Err(Error::WrongSeatOrPhase);
        }
        self.player(actor).check_selection(selected)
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
            _ => unreachable!("only chi and pon need a kuikae check"),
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
        self.move_claimed_tiles(actor, discarder, tile, &selected, kind);
        self.record_call();
        self.phase = Phase::Discard {
            seat: actor,
            forbidden,
        };
    }

    fn move_claimed_tiles(
        &mut self,
        actor: Seat,
        discarder: Seat,
        tile: Tile,
        selected: &[Tile],
        kind: MeldKind,
    ) {
        self.players[discarder.index()]
            .river
            .last_mut()
            .unwrap()
            .claimed = true;
        let player = &mut self.players[actor.index()];
        player.remove_selected(selected);
        let mut tiles = Vec::with_capacity(selected.len() + 1);
        tiles.push(tile);
        tiles.extend_from_slice(selected);
        player.melds.push(Meld { kind, tiles });
    }

    fn record_call(&mut self) {
        self.calls_made = true;
        for player in &mut self.players {
            player.ippatsu = false;
        }
    }

    fn penalty(&self, offender: Seat) -> i32 {
        if offender == self.dealer {
            48_000
        } else {
            32_000
        }
    }

    pub(crate) fn chombo_balances(&self, offenders: [bool; 2]) -> ([i32; 2], u16) {
        let mut points = self.points;
        let mut deposits = self.deposits;
        for seat in [Seat::First, Seat::Second] {
            if self.round_deposits[seat.index()] {
                points[seat.index()] += 1_000;
                deposits -= 1;
            }
            if offenders[seat.index()] {
                let payment = self.penalty(seat);
                points[seat.index()] -= payment;
                points[seat.other().index()] += payment;
            }
        }
        (points, deposits)
    }

    fn chombo(&mut self, offender: Seat, reason: ChomboReason) {
        let payment = self.penalty(offender);
        (self.points, self.deposits) =
            self.chombo_balances([Seat::First, Seat::Second].map(|s| s == offender));
        self.round_deposits = [false; 2];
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
