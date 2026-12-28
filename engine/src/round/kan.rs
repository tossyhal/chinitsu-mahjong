use super::{ChomboReason, DrawSource, Error, Meld, MeldKind, Phase, Player, Round, Seat, Tile};
use crate::hand::{Decomposition, any_decomposition};

impl Player {
    pub(super) fn kan_count(&self) -> usize {
        self.melds.iter().filter(|m| m.kind.is_kan()).count()
    }

    fn fixed_triplet(&self, rank: u8) -> bool {
        // Removing a fixed triplet and adding it back are inverse operations on
        // every decomposition, except that the fourth copy can no longer be a wait.
        self.waits().into_iter().all(|wait| {
            if wait == rank {
                return false;
            }
            let mut complete = self.counts();
            complete[usize::from(wait - 1)] += 1;
            !any_decomposition(complete, self.melds.len() as u8, |shape| match shape {
                Decomposition::SevenPairs => true,
                Decomposition::Standard { melds, .. } => !melds.contains(&[rank; 3]),
            })
        })
    }
}

impl Round {
    pub(super) fn kan_available(&self) -> bool {
        !self.wall.is_empty() && self.players.iter().map(Player::kan_count).sum::<usize>() < 4
    }

    fn draw_rinshan(&mut self, seat: Seat) {
        self.record_call();
        self.draw(seat, DrawSource::Rinshan);
    }

    pub(super) fn open_kan(
        &mut self,
        seat: Seat,
        discarder: Seat,
        tile: Tile,
        selected: [Tile; 3],
    ) {
        if selected.iter().any(|t| t.rank() != tile.rank()) {
            self.chombo(seat, ChomboReason::InvalidKan);
            return;
        }
        self.players[discarder.index()]
            .river
            .last_mut()
            .unwrap()
            .claimed = true;
        let player = &mut self.players[seat.index()];
        player.remove_selected(&selected);
        player.melds.push(Meld {
            kind: MeldKind::OpenKan,
            tiles: vec![tile, selected[0], selected[1], selected[2]],
        });
        self.draw_rinshan(seat);
    }

    pub(super) fn closed_kan(&mut self, seat: Seat, selected: [Tile; 4]) -> Result<(), Error> {
        let player = self.player(seat);
        let drawn = player.drawn().ok_or(Error::WrongSeatOrPhase)?;
        if !self.kan_available() {
            return Err(Error::WrongSeatOrPhase);
        }
        player.check_selection(&selected)?;
        if selected.iter().any(|t| t.rank() != selected[0].rank())
            || (player.riichi.is_some()
                && (!selected.contains(&drawn) || !player.fixed_triplet(drawn.rank())))
        {
            self.chombo(seat, ChomboReason::InvalidKan);
            return Ok(());
        }
        let player = &mut self.players[seat.index()];
        player.remove_selected(&selected);
        player.melds.push(Meld {
            kind: MeldKind::ClosedKan,
            tiles: selected.to_vec(),
        });
        self.draw_rinshan(seat);
        Ok(())
    }

    pub(super) fn declare_added_kan(
        &mut self,
        seat: Seat,
        tile: Tile,
        pon: usize,
    ) -> Result<(), Error> {
        let player = self.player(seat);
        if !self.kan_available() || player.drawn.is_none() || player.riichi.is_some() {
            return Err(Error::WrongSeatOrPhase);
        }
        let target = player
            .melds
            .get(pon)
            .filter(|m| m.kind == MeldKind::Pon)
            .ok_or(Error::WrongSeatOrPhase)?;
        player.check_selection(&[tile])?;
        if tile.rank() != target.tiles[0].rank() {
            self.chombo(seat, ChomboReason::InvalidKan);
        } else {
            self.phase = Phase::RobKan {
                declarer: seat,
                tile,
                pon,
            };
        }
        Ok(())
    }

    pub(super) fn complete_added_kan(&mut self, seat: Seat, tile: Tile, pon: usize) {
        let player = &mut self.players[seat.index()];
        player.remove_selected(&[tile]);
        let meld = &mut player.melds[pon];
        meld.kind = MeldKind::AddedKan;
        meld.tiles.push(tile);
        self.draw_rinshan(seat);
    }
}
