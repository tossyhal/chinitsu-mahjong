//! Winning shapes and waits, independent of scoring and visibility.

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum HandError {
    InvalidCounts,
    InvalidLength,
}

/// `concealed` counts only tiles still in hand; `fixed_melds` counts chi, pon and kan.
/// Invalid counts and lengths are never winning shapes.
pub fn is_complete(concealed: [u8; 9], fixed_melds: u8) -> bool {
    any_decomposition(concealed, fixed_melds, |_| true)
}

pub(crate) enum Decomposition<'a> {
    SevenPairs,
    Standard { pair: u8, melds: &'a [[u8; 3]] },
}

/// Waits stop at the first match; scoring visits every concealed decomposition.
pub(crate) fn any_decomposition(
    concealed: [u8; 9],
    fixed_melds: u8,
    mut accept: impl FnMut(Decomposition) -> bool,
) -> bool {
    if fixed_melds > 4
        || concealed.iter().any(|&count| count > 4)
        || concealed
            .iter()
            .map(|&count| usize::from(count))
            .sum::<usize>()
            != 14 - usize::from(fixed_melds) * 3
    {
        return false;
    }
    if fixed_melds == 0
        && concealed.iter().filter(|&&count| count == 2).count() == 7
        && accept(Decomposition::SevenPairs)
    {
        return true;
    }
    let mut melds = [[0; 3]; 4];
    for pair in 0..9 {
        if concealed[pair] < 2 {
            continue;
        }
        let mut remaining = concealed;
        remaining[pair] -= 2;
        if groups(remaining, &mut melds, 0, &mut |melds| {
            accept(Decomposition::Standard {
                pair: pair as u8 + 1,
                melds,
            })
        }) {
            return true;
        }
    }
    false
}

fn groups(
    counts: [u8; 9],
    melds: &mut [[u8; 3]; 4],
    depth: usize,
    accept: &mut impl FnMut(&[[u8; 3]]) -> bool,
) -> bool {
    let Some(first) = counts.iter().position(|&count| count != 0) else {
        return accept(&melds[..depth]);
    };
    let rank = first as u8 + 1;
    // With four copies, a triplet and sequence can start at the same rank.
    // Emit only the order with the triplet first.
    if counts[first] >= 3 && (depth == 0 || melds[depth - 1][0] != rank) {
        let mut rest = counts;
        rest[first] -= 3;
        melds[depth] = [rank; 3];
        if groups(rest, melds, depth + 1, accept) {
            return true;
        }
    }
    if first <= 6 && counts[first + 1] > 0 && counts[first + 2] > 0 {
        let mut rest = counts;
        rest[first] -= 1;
        rest[first + 1] -= 1;
        rest[first + 2] -= 1;
        melds[depth] = [rank, rank + 1, rank + 2];
        return groups(rest, melds, depth + 1, accept);
    }
    false
}

/// Return waiting ranks, 1 through 9. `fixed_tiles` counts the player's own
/// tiles in already validated fixed melds. Other players' tiles and discards
/// deliberately do not restrict the waits.
pub fn waits(
    concealed: [u8; 9],
    fixed_tiles: [u8; 9],
    fixed_melds: u8,
) -> Result<Vec<u8>, HandError> {
    if fixed_melds > 4
        || concealed
            .iter()
            .zip(fixed_tiles)
            .any(|(&hand, fixed)| u16::from(hand) + u16::from(fixed) > 4)
    {
        return Err(HandError::InvalidCounts);
    }
    // Each extra physical tile requires a different rank with all four copies fixed.
    let base = usize::from(fixed_melds) * 3;
    let possible_kans = fixed_tiles.iter().filter(|&&n| n == 4).count();
    let fixed_len = fixed_tiles.iter().map(|&n| usize::from(n)).sum::<usize>();
    if concealed.iter().map(|&n| usize::from(n)).sum::<usize>() != 13 - base
        || !(base..=base + possible_kans).contains(&fixed_len)
    {
        return Err(HandError::InvalidLength);
    }
    let mut result = Vec::new();
    for index in 0..9 {
        if concealed[index] + fixed_tiles[index] == 4 {
            continue;
        }
        let mut candidate = concealed;
        candidate[index] += 1;
        if is_complete(candidate, fixed_melds) {
            result.push(index as u8 + 1);
        }
    }
    Ok(result)
}
