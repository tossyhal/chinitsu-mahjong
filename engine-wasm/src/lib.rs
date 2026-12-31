//! Server-only, deterministic replay of an initial deal and accepted actions.

use chinitsu_engine::{
    match_play::{
        Decision, MatchProgress, Settlement, advance, settle_exhaustive_draw, settlement_from_round,
    },
    round::{Error, Outcome, Phase, Round, finalize},
};

use json::error;

mod decode;
mod json;

const HEADER_BYTES: usize = 51;
const MATCH_HEADER_BYTES: usize = 63;
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;
const LEGACY_ACTION_BYTES: usize = 4;
const ACTION_BYTES: usize = 6;
const FINALIZATION_BYTES: usize = 10;
pub const MAX_ACTIONS: usize = 64;
pub const MAX_INPUT_BYTES: usize = MATCH_HEADER_BYTES + ACTION_BYTES * MAX_ACTIONS;
const UNUSED: u8 = u8::MAX;

struct Failure {
    reason: &'static str,
    action_index: Option<usize>,
}

impl Failure {
    fn new(reason: &'static str) -> Self {
        Self {
            reason,
            action_index: None,
        }
    }

    fn at(reason: &'static str, index: usize) -> Self {
        Self {
            reason,
            action_index: Some(index),
        }
    }
}

fn engine_error(value: Error) -> &'static str {
    match value {
        Error::InvalidBalances => "invalid_balances",
        Error::WrongSeatOrPhase => "wrong_seat_or_phase",
        Error::TileNotOwned => "tile_not_owned",
        Error::DuplicateTile => "duplicate_tile",
        Error::ForbiddenDiscard => "forbidden_discard",
    }
}

/// Replays a bounded binary request. The returned JSON is secret server data.
/// Invalid input returns an error and never a round result.
pub fn evaluate(input: &[u8]) -> Vec<u8> {
    let result = decode::replay(input).and_then(|request| {
        let opening = request.points;
        adjudicate(request)
            .map(|(round, resolved)| json::result_json(&round, resolved, opening).into_bytes())
    });
    match result {
        Ok(output) => output,
        Err(failure) => error(failure.reason, failure.action_index),
    }
}

fn adjudicate(
    request: decode::Replay,
) -> Result<(Round, Option<(Settlement, MatchProgress)>), Failure> {
    let decode::Replay {
        deal,
        dealer,
        points,
        deposits,
        honba,
        context,
        answers,
        actions,
    } = request;
    let mut round = Round::start(deal, dealer, points, deposits, honba)
        .map_err(|reason| Failure::new(engine_error(reason)))?;
    for (index, (actor, action)) in actions.into_iter().enumerate() {
        round = round
            .apply(actor, action)
            .map_err(|reason| Failure::at(engine_error(reason), index))?;
    }
    let Some(state) = context else {
        return Ok((round, None));
    };
    let settlement = match (answers, round.phase()) {
        (Some(answers), Phase::Ended(Outcome::ExhaustiveDraw)) => {
            settle_exhaustive_draw(&round, answers)
        }
        (Some(_), _) => return Err(Failure::new("invalid_declarations")),
        (None, Phase::Ended(Outcome::Win { .. } | Outcome::Chombo { .. })) => {
            settlement_from_round(&round)
        }
        (None, _) => return Ok((round, None)),
    }
    .map_err(|_| Failure::new("invalid_settlement"))?;
    let progress = advance(state, &settlement, Decision::PlayOn)
        .map_err(|_| Failure::new("invalid_progress"))?;
    if matches!(progress, MatchProgress::NextRound { state, .. } if state.hand > MAX_SAFE_INTEGER) {
        return Err(Failure::new("invalid_progress"));
    }
    Ok((round, Some((settlement, progress))))
}

/// Finalizes match balances from two little-endian i32 values and a u16 deposit count.
pub fn evaluate_finalization(input: &[u8]) -> Vec<u8> {
    let result = decode::finalization(input).and_then(|(points, deposits)| {
        finalize(points, deposits).map_err(|reason| Failure::new(engine_error(reason)))
    });
    match result {
        Ok(result) => json::finalization(result),
        Err(failure) => error(failure.reason, failure.action_index),
    }
}

#[cfg(target_arch = "wasm32")]
mod wasm {
    use super::{FINALIZATION_BYTES, MAX_INPUT_BYTES, error, evaluate, evaluate_finalization};

    #[link(wasm_import_module = "chinitsu_host")]
    unsafe extern "C" {
        fn read_word(offset: u32) -> u32;
        fn write_word(offset: u32, word: u32, len: u32);
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn chinitsu_run(input_len: u32) -> u32 {
        exchange(input_len, MAX_INPUT_BYTES, evaluate)
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn chinitsu_finalize(input_len: u32) -> u32 {
        exchange(input_len, FINALIZATION_BYTES, evaluate_finalization)
    }

    fn exchange(input_len: u32, maximum: usize, evaluate: fn(&[u8]) -> Vec<u8>) -> u32 {
        let output = if input_len as usize > maximum {
            error("invalid_length", None)
        } else {
            let mut input = vec![0; input_len as usize];
            for (index, chunk) in input.chunks_mut(4).enumerate() {
                // The host supplies a value, not a pointer, and owns the input buffer.
                let word = unsafe { read_word((index * 4) as u32) }.to_le_bytes();
                chunk.copy_from_slice(&word[..chunk.len()]);
            }
            evaluate(&input)
        };
        for (index, chunk) in output.chunks(4).enumerate() {
            let mut bytes = [0; 4];
            bytes[..chunk.len()].copy_from_slice(chunk);
            // The host checks output offsets and copies the value into its own buffer.
            unsafe {
                write_word(
                    (index * 4) as u32,
                    u32::from_le_bytes(bytes),
                    chunk.len() as u32,
                )
            };
        }
        output.len() as u32
    }
}
