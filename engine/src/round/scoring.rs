use std::cmp::Reverse;

use super::{DrawSource, MeldKind, Phase, Player, RiichiKind, Round, Seat, WinMethod};
use crate::hand::{Decomposition, any_decomposition};

/// Declaration order within each list is the tie-break order in §5.1.
#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub enum Yaku {
    Riichi,
    Ippatsu,
    MenzenTsumo,
    Pinfu,
    Iipeikou,
    Tanyao,
    Rinshan,
    Chankan,
    Haitei,
    Houtei,
    DoubleRiichi,
    Chiitoitsu,
    Toitoi,
    Sanankou,
    Sankantsu,
    Ittsu,
    Ryanpeikou,
    Junchan,
    Chinitsu,
}

impl Yaku {
    pub fn han(self, closed: bool) -> u8 {
        match self {
            Self::Riichi
            | Self::Ippatsu
            | Self::MenzenTsumo
            | Self::Pinfu
            | Self::Iipeikou
            | Self::Tanyao
            | Self::Rinshan
            | Self::Chankan
            | Self::Haitei
            | Self::Houtei => 1,
            Self::DoubleRiichi
            | Self::Chiitoitsu
            | Self::Toitoi
            | Self::Sanankou
            | Self::Sankantsu => 2,
            Self::Ittsu => 1 + u8::from(closed),
            Self::Ryanpeikou => 3,
            Self::Junchan => 2 + u8::from(closed),
            Self::Chinitsu => 5 + u8::from(closed),
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub enum Yakuman {
    HeavenlyHand,
    EarthlyHand,
    FourConcealedTriplets,
    Suukantsu,
    AllGreen,
    NineGates,
    FourConcealedTripletsSingleWait,
    PureNineGates,
}

impl Yakuman {
    pub fn multiplier(self) -> u8 {
        match self {
            Self::FourConcealedTripletsSingleWait | Self::PureNineGates => 2,
            _ => 1,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub enum WinningGroup {
    Pair,
    /// Zero-based index into the sorted melds, never a called meld.
    Meld(u8),
}

/// Ranks are 1..=9. Called melds are included and sort after identical concealed melds.
#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub enum WinningShape {
    Standard {
        pair: u8,
        melds: [[u8; 3]; 4],
        winning: WinningGroup,
    },
    SevenPairs {
        pairs: [u8; 7],
        /// Zero-based index into `pairs`.
        winning_pair: u8,
    },
}

/// Payment includes honba, but not the separately awarded deposits (both in points).
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Scoring {
    Settled {
        yakuman: Vec<Yakuman>,
        multiplier: u8,
        payment: i32,
        deposits: i32,
        shape: WinningShape,
    },
    Normal {
        yaku: Vec<Yaku>,
        han: u8,
        payment: i32,
        deposits: i32,
        shape: WinningShape,
    },
}

impl Scoring {
    pub fn payment(&self) -> i32 {
        match self {
            Self::Settled { payment, .. } | Self::Normal { payment, .. } => *payment,
        }
    }

    fn priority(&self) -> impl Ord + '_ {
        let (actual, value, limits, ordinary, shape) = match self {
            Self::Settled {
                yakuman,
                multiplier,
                shape,
                ..
            } => (true, *multiplier, yakuman.as_slice(), &[][..], shape),
            Self::Normal {
                yaku, han, shape, ..
            } => (false, *han, &[][..], yaku.as_slice(), shape),
        };
        (
            self.payment(),
            actual,
            value,
            Reverse((limits, ordinary, shape)),
        )
    }
}

impl Round {
    pub(super) fn score(&self, winner: Seat, method: WinMethod, rank: u8) -> Scoring {
        let player = self.player(winner);
        let mut hand = player.counts();
        hand[usize::from(rank - 1)] += 1;
        let mut best: Option<Scoring> = None;
        let mut consider = |shape| {
            let candidate = self.score_shape(winner, method, rank, shape);
            if best
                .as_ref()
                .is_none_or(|old| candidate.priority() > old.priority())
            {
                best = Some(candidate);
            }
        };
        any_decomposition(hand, player.melds.len() as u8, |decomposition| {
            match decomposition {
                Decomposition::SevenPairs => {
                    let mut ranks = (1..=9u8).filter(|&r| hand[usize::from(r - 1)] == 2);
                    let pairs = std::array::from_fn(|_| ranks.next().unwrap());
                    let winning_pair = pairs.iter().position(|&r| r == rank).unwrap() as u8;
                    consider(WinningShape::SevenPairs {
                        pairs,
                        winning_pair,
                    });
                }
                Decomposition::Standard { pair, melds } => {
                    let mut groups = [([0; 3], false); 4];
                    for (slot, &meld) in groups.iter_mut().zip(melds) {
                        *slot = (meld, false);
                    }
                    for (slot, fixed) in groups[melds.len()..].iter_mut().zip(&player.melds) {
                        let mut ranks = std::array::from_fn(|i| fixed.tiles[i].rank());
                        ranks.sort_unstable();
                        *slot = (ranks, true);
                    }
                    groups.sort_unstable();
                    let melds = groups.map(|(ranks, _)| ranks);
                    let mut assign = |winning| {
                        consider(WinningShape::Standard {
                            pair,
                            melds,
                            winning,
                        })
                    };
                    if pair == rank {
                        assign(WinningGroup::Pair);
                    }
                    for (index, (ranks, called)) in groups.iter().enumerate() {
                        if !called && ranks.contains(&rank) {
                            assign(WinningGroup::Meld(index as u8));
                        }
                    }
                }
            }
            false
        });
        best.expect("a validated win has a decomposition containing the winning tile")
    }

    fn score_shape(
        &self,
        winner: Seat,
        method: WinMethod,
        rank: u8,
        shape: WinningShape,
    ) -> Scoring {
        let player = self.player(winner);
        let dealer = winner == self.dealer;
        let closed = player.closed();
        let tsumo = method == WinMethod::Tsumo;
        let deposits = i32::from(self.deposits) * 1_000;
        let honba = i32::from(self.honba) * 1_000;
        let mut yakuman = Vec::new();
        let mut yaku = vec![Yaku::Chinitsu];
        if tsumo && player.draws == 1 && !self.calls_made {
            yakuman.push(if dealer {
                Yakuman::HeavenlyHand
            } else {
                Yakuman::EarthlyHand
            });
        }
        let before = player.counts();
        const GATES: [u8; 9] = [3, 1, 1, 1, 1, 1, 1, 1, 3];
        let mut complete = before;
        complete[usize::from(rank - 1)] += 1;
        if player.melds.is_empty() && complete.iter().zip(GATES).all(|(&n, min)| n >= min) {
            yakuman.push(if before == GATES {
                Yakuman::PureNineGates
            } else {
                Yakuman::NineGates
            });
        }
        for meld in &player.melds {
            for tile in &meld.tiles {
                complete[usize::from(tile.rank() - 1)] += 1;
            }
        }
        if [0, 4, 6, 8].iter().all(|&i| complete[i] == 0) {
            yakuman.push(Yakuman::AllGreen);
        }
        shape.add_yaku(player, rank, method, &mut yaku, &mut yakuman);
        if !yakuman.is_empty() {
            yakuman.sort_unstable();
            let multiplier = yakuman.iter().map(|y| y.multiplier()).sum();
            let base = if dealer { 48_000 } else { 32_000 };
            return Scoring::Settled {
                yakuman,
                multiplier,
                payment: base * i32::from(multiplier) + honba,
                deposits,
                shape,
            };
        }
        if let Some(kind) = player.riichi {
            yaku.push(match kind {
                RiichiKind::Double => Yaku::DoubleRiichi,
                RiichiKind::Single => Yaku::Riichi,
            });
            if player.ippatsu {
                yaku.push(Yaku::Ippatsu);
            }
        }
        if closed && tsumo {
            yaku.push(Yaku::MenzenTsumo);
        }
        if tsumo && matches!(player.drawn, Some((_, DrawSource::Rinshan))) {
            yaku.push(Yaku::Rinshan);
        } else if matches!(self.phase, Phase::RobKan { .. }) {
            yaku.push(Yaku::Chankan);
        } else if self.wall.is_empty() {
            yaku.push(if tsumo { Yaku::Haitei } else { Yaku::Houtei });
        }
        if complete[0] == 0 && complete[8] == 0 {
            yaku.push(Yaku::Tanyao);
        }
        yaku.sort_unstable();
        let han = yaku.iter().map(|y| y.han(closed)).sum();
        let child = match han {
            5 => 8_000,
            6..=7 => 12_000,
            8..=10 => 16_000,
            11..=12 => 24_000,
            13.. => 32_000,
            _ => unreachable!("chinitsu is always worth at least five han"),
        };
        let payment = if dealer { child * 3 / 2 } else { child } + honba;
        Scoring::Normal {
            yaku,
            han,
            payment,
            deposits,
            shape,
        }
    }
}

impl WinningShape {
    fn add_yaku(
        self,
        player: &Player,
        rank: u8,
        method: WinMethod,
        yaku: &mut Vec<Yaku>,
        yakuman: &mut Vec<Yakuman>,
    ) {
        let Self::Standard {
            pair,
            melds,
            winning,
        } = self
        else {
            yaku.push(Yaku::Chiitoitsu);
            return;
        };
        let triplets = melds.iter().filter(|m| m[0] == m[2]).count();
        match player.kan_count() {
            4 => yakuman.push(Yakuman::Suukantsu),
            3 => yaku.push(Yaku::Sankantsu),
            _ => {}
        }
        let open_triplets = player
            .melds
            .iter()
            .filter(|m| {
                matches!(
                    m.kind,
                    MeldKind::Pon | MeldKind::OpenKan | MeldKind::AddedKan
                )
            })
            .count();
        let completed = match winning {
            WinningGroup::Pair => None,
            WinningGroup::Meld(i) => Some(melds[usize::from(i)]),
        };
        let ron_triplet = method == WinMethod::Ron && completed.is_some_and(|m| m[0] == m[2]);
        match triplets - open_triplets - usize::from(ron_triplet) {
            4 => yakuman.push(if winning == WinningGroup::Pair {
                Yakuman::FourConcealedTripletsSingleWait
            } else {
                Yakuman::FourConcealedTriplets
            }),
            3 => yaku.push(Yaku::Sanankou),
            _ => {}
        }
        if triplets == 4 {
            yaku.push(Yaku::Toitoi);
        }
        if melds.contains(&[1, 2, 3]) && melds.contains(&[4, 5, 6]) && melds.contains(&[7, 8, 9]) {
            yaku.push(Yaku::Ittsu);
        }
        if triplets < 4 && matches!(pair, 1 | 9) && melds.iter().all(|m| m[0] == 1 || m[2] == 9) {
            yaku.push(Yaku::Junchan);
        }
        if player.closed() {
            if triplets == 0
                && completed.is_some_and(|[low, _, high]| {
                    (rank == low && high < 9) || (rank == high && low > 1)
                })
            {
                yaku.push(Yaku::Pinfu);
            }
            let identical_pairs: usize =
                melds.chunk_by(|a, b| a == b).map(|run| run.len() / 2).sum();
            match identical_pairs {
                1 => yaku.push(Yaku::Iipeikou),
                2 => yaku.push(Yaku::Ryanpeikou),
                _ => {}
            }
        }
    }
}
