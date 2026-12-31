use chinitsu_engine::{
    match_play::{MatchState, Mode},
    round::{Action, Seat},
    tiles::{Deal, Tile},
};

use crate::{
    ACTION_BYTES, FINALIZATION_BYTES, Failure, HEADER_BYTES, LEGACY_ACTION_BYTES,
    MATCH_HEADER_BYTES, MAX_ACTIONS, MAX_INPUT_BYTES, MAX_SAFE_INTEGER, UNUSED,
};

pub(super) struct Replay {
    pub deal: Deal,
    pub dealer: Seat,
    pub points: [i32; 2],
    pub deposits: u16,
    pub honba: u32,
    pub context: Option<MatchState>,
    pub answers: Option<[bool; 2]>,
    pub actions: Vec<(Seat, Action)>,
}

fn seat(value: u8) -> Option<Seat> {
    match value {
        0 => Some(Seat::First),
        1 => Some(Seat::Second),
        _ => None,
    }
}

fn action(bytes: &[u8]) -> Result<(Seat, Action), &'static str> {
    let actor = seat(bytes[0]).ok_or("invalid_seat")?;
    let tile = |value| Tile::new(value).ok_or("invalid_tile");
    let action = match bytes[1..] {
        [0, id, UNUSED] | [0, id, UNUSED, UNUSED, UNUSED] => Action::Discard(tile(id)?),
        [1, id, UNUSED] | [1, id, UNUSED, UNUSED, UNUSED] => Action::Riichi(tile(id)?),
        [2, UNUSED, UNUSED] | [2, UNUSED, UNUSED, UNUSED, UNUSED] => Action::Tsumo,
        [3, UNUSED, UNUSED] | [3, UNUSED, UNUSED, UNUSED, UNUSED] => Action::Ron,
        [4, UNUSED, UNUSED] | [4, UNUSED, UNUSED, UNUSED, UNUSED] => Action::Pass,
        [5, a, b] | [5, a, b, UNUSED, UNUSED] => Action::Chi([tile(a)?, tile(b)?]),
        [6, a, b] | [6, a, b, UNUSED, UNUSED] => Action::Pon([tile(a)?, tile(b)?]),
        [7, a, b, c, UNUSED] => Action::OpenKan([tile(a)?, tile(b)?, tile(c)?]),
        [8, a, b, c, d] => Action::ClosedKan([tile(a)?, tile(b)?, tile(c)?, tile(d)?]),
        [9, id, pon @ 0..=3, UNUSED, UNUSED] => Action::AddedKan {
            tile: tile(id)?,
            pon: usize::from(pon),
        },
        _ => return Err("invalid_action_encoding"),
    };
    Ok((actor, action))
}

pub(super) fn replay(input: &[u8]) -> Result<Replay, Failure> {
    if input.len() < HEADER_BYTES || input.len() > MAX_INPUT_BYTES {
        return Err(Failure::new("invalid_length"));
    }
    let (header, width) = match input[0] {
        1 => (HEADER_BYTES, LEGACY_ACTION_BYTES),
        2 => (HEADER_BYTES, ACTION_BYTES),
        3 => (MATCH_HEADER_BYTES, ACTION_BYTES),
        _ => return Err(Failure::new("unsupported_version")),
    };
    if input.len() < header {
        return Err(Failure::new("invalid_length"));
    }
    let count = usize::from(input[header - 1]);
    if count > MAX_ACTIONS || input.len() != header + count * width {
        return Err(Failure::new("invalid_length"));
    }
    let mut order = [Tile::new(0).unwrap(); 36];
    for (slot, &id) in order.iter_mut().zip(&input[1..37]) {
        let Some(tile) = Tile::new(id) else {
            return Err(Failure::new("invalid_tile"));
        };
        *slot = tile;
    }
    let Some(dealer) = seat(input[37]) else {
        return Err(Failure::new("invalid_seat"));
    };
    let deal = Deal::new(order).map_err(|_| Failure::new("invalid_deal"))?;
    let points = [
        i32::from_le_bytes(input[38..42].try_into().unwrap()),
        i32::from_le_bytes(input[42..46].try_into().unwrap()),
    ];
    let deposits = u16::from_le_bytes(input[46..48].try_into().unwrap());
    let (honba, context, answers) = if input[0] == 3 {
        let honba = u32::from_le_bytes(input[48..52].try_into().unwrap());
        let hand = u64::from_le_bytes(input[53..61].try_into().unwrap());
        let mode = match input[52] {
            0 => Mode::Deathmatch,
            1 => Mode::East,
            2 => Mode::Half,
            _ => return Err(Failure::new("invalid_mode")),
        };
        let state = MatchState {
            mode,
            hand,
            honba,
            dealer,
        };
        if !state.is_valid() || hand > MAX_SAFE_INTEGER {
            return Err(Failure::new("invalid_hand"));
        }
        let answers = match input[61] {
            UNUSED => None,
            mask @ 0..=3 => Some([mask & 1 != 0, mask & 2 != 0]),
            _ => return Err(Failure::new("invalid_declarations")),
        };
        (honba, Some(state), answers)
    } else {
        (
            u32::from(u16::from_le_bytes(input[48..50].try_into().unwrap())),
            None,
            None,
        )
    };
    let actions = input[header..]
        .chunks_exact(width)
        .enumerate()
        .map(|(index, bytes)| action(bytes).map_err(|reason| Failure::at(reason, index)))
        .collect::<Result<Vec<_>, _>>()?;
    Ok(Replay {
        deal,
        dealer,
        points,
        deposits,
        honba,
        context,
        answers,
        actions,
    })
}

pub(super) fn finalization(input: &[u8]) -> Result<([i32; 2], u16), Failure> {
    if input.len() != FINALIZATION_BYTES {
        return Err(Failure::new("invalid_length"));
    }
    let points = [
        i32::from_le_bytes(input[0..4].try_into().unwrap()),
        i32::from_le_bytes(input[4..8].try_into().unwrap()),
    ];
    let deposits = u16::from_le_bytes(input[8..10].try_into().unwrap());
    Ok((points, deposits))
}
