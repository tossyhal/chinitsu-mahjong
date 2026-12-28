//! Winning shapes and waits, independent of scoring and visibility.

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum HandError {
    InvalidCounts,
    InvalidLength,
}

/// `concealed` counts only tiles still in hand; `fixed_melds` counts chi or pon.
/// Invalid counts and lengths are never winning shapes.
pub fn is_complete(concealed: [u8; 9], fixed_melds: u8) -> bool {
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
    if fixed_melds == 0 && concealed.iter().filter(|&&count| count == 2).count() == 7 {
        return true;
    }
    for pair in 0..9 {
        if concealed[pair] < 2 {
            continue;
        }
        let mut remaining = concealed;
        remaining[pair] -= 2;
        if groups_complete(&mut remaining) {
            return true;
        }
    }
    false
}

fn groups_complete(counts: &mut [u8; 9]) -> bool {
    let Some(first) = counts.iter().position(|&count| count != 0) else {
        return true;
    };
    if counts[first] >= 3 {
        counts[first] -= 3;
        let complete = groups_complete(counts);
        counts[first] += 3;
        if complete {
            return true;
        }
    }
    if first <= 6 && counts[first + 1] > 0 && counts[first + 2] > 0 {
        counts[first] -= 1;
        counts[first + 1] -= 1;
        counts[first + 2] -= 1;
        let complete = groups_complete(counts);
        counts[first] += 1;
        counts[first + 1] += 1;
        counts[first + 2] += 1;
        if complete {
            return true;
        }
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
    if concealed.iter().map(|&n| usize::from(n)).sum::<usize>() != 13 - usize::from(fixed_melds) * 3
        || fixed_tiles.iter().map(|&n| usize::from(n)).sum::<usize>()
            != usize::from(fixed_melds) * 3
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
