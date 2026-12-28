use std::collections::VecDeque;

/// An internal physical tile identity. IDs are secret implementation details,
/// not opaque public identifiers: the rank is derivable from the ID.
#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub struct Tile(u8);

impl Tile {
    pub fn new(id: u8) -> Option<Self> {
        (id < 36).then_some(Self(id))
    }

    pub fn id(self) -> u8 {
        self.0
    }

    pub fn rank(self) -> u8 {
        self.0 / 4 + 1
    }
}

/// A validated, externally shuffled permutation. The first 13 tiles belong
/// to the first seat, the next 13 to the second, and the last 10 form the wall.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Deal {
    pub(crate) hands: [Vec<Tile>; 2],
    pub(crate) wall: VecDeque<Tile>,
}

impl Deal {
    pub fn new(order: [Tile; 36]) -> Result<Self, DealError> {
        let mut seen = [false; 36];
        for tile in order {
            let slot = &mut seen[usize::from(tile.id())];
            if *slot {
                return Err(DealError::DuplicateTile);
            }
            *slot = true;
        }
        Ok(Self {
            hands: [order[..13].to_vec(), order[13..26].to_vec()],
            wall: order[26..].iter().copied().collect(),
        })
    }

    pub fn hand(&self, seat: crate::round::Seat) -> &[Tile] {
        &self.hands[seat.index()]
    }

    pub fn wall_len(&self) -> usize {
        self.wall.len()
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DealError {
    DuplicateTile,
}
