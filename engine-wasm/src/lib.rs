//! Server-only, deterministic replay of an initial deal and accepted actions.

use std::fmt::Write;

use chinitsu_engine::{
    match_play::{
        ChomboCause, Decision, EndReason, MatchProgress, MatchState, Mode, Offenders,
        SettledOutcome, Settlement, advance, settle_exhaustive_draw, settlement_from_round,
    },
    round::{
        Action, ChomboReason, Error, MeldKind, Outcome, Phase, RiichiKind, Round, Scoring, Seat,
        WinMethod, WinningGroup, WinningShape, Yaku, Yakuman, finalize,
    },
    tiles::{Deal, Tile},
};

const HEADER_BYTES: usize = 51;
const MATCH_HEADER_BYTES: usize = 63;
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;
const LEGACY_ACTION_BYTES: usize = 4;
const ACTION_BYTES: usize = 6;
const FINALIZATION_BYTES: usize = 10;
pub const MAX_ACTIONS: usize = 64;
pub const MAX_INPUT_BYTES: usize = MATCH_HEADER_BYTES + ACTION_BYTES * MAX_ACTIONS;
const UNUSED: u8 = u8::MAX;

fn error(reason: &str, action_index: Option<usize>) -> Vec<u8> {
    match action_index {
        Some(index) => {
            format!("{{\"status\":\"error\",\"error\":\"{reason}\",\"action_index\":{index}}}")
        }
        None => format!("{{\"status\":\"error\",\"error\":\"{reason}\"}}"),
    }
    .into_bytes()
}

fn seat(value: u8) -> Option<Seat> {
    match value {
        0 => Some(Seat::First),
        1 => Some(Seat::Second),
        _ => None,
    }
}

fn seat_number(value: Seat) -> u8 {
    match value {
        Seat::First => 0,
        Seat::Second => 1,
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

/// Replays a bounded binary request. The returned JSON is secret server data.
/// Invalid input returns an error and never a round result.
pub fn evaluate(input: &[u8]) -> Vec<u8> {
    if input.len() < HEADER_BYTES || input.len() > MAX_INPUT_BYTES {
        return error("invalid_length", None);
    }
    let (header, width) = match input[0] {
        1 => (HEADER_BYTES, LEGACY_ACTION_BYTES),
        2 => (HEADER_BYTES, ACTION_BYTES),
        3 => (MATCH_HEADER_BYTES, ACTION_BYTES),
        _ => return error("unsupported_version", None),
    };
    if input.len() < header {
        return error("invalid_length", None);
    }
    let count = usize::from(input[header - 1]);
    if count > MAX_ACTIONS || input.len() != header + count * width {
        return error("invalid_length", None);
    }
    let mut order = [Tile::new(0).unwrap(); 36];
    for (slot, &id) in order.iter_mut().zip(&input[1..37]) {
        let Some(tile) = Tile::new(id) else {
            return error("invalid_tile", None);
        };
        *slot = tile;
    }
    let Some(dealer) = seat(input[37]) else {
        return error("invalid_seat", None);
    };
    let deal = match Deal::new(order) {
        Ok(deal) => deal,
        Err(_) => return error("invalid_deal", None),
    };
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
            _ => return error("invalid_mode", None),
        };
        let state = MatchState {
            mode,
            hand,
            honba,
            dealer,
        };
        if !state.is_valid() || hand > MAX_SAFE_INTEGER {
            return error("invalid_hand", None);
        }
        let answers = match input[61] {
            UNUSED => None,
            mask @ 0..=3 => Some([mask & 1 != 0, mask & 2 != 0]),
            _ => return error("invalid_declarations", None),
        };
        (honba, Some(state), answers)
    } else {
        (
            u32::from(u16::from_le_bytes(input[48..50].try_into().unwrap())),
            None,
            None,
        )
    };
    let actions = match input[header..]
        .chunks_exact(width)
        .enumerate()
        .map(|(index, bytes)| action(bytes).map_err(|reason| (index, reason)))
        .collect::<Result<Vec<_>, _>>()
    {
        Ok(actions) => actions,
        Err((index, reason)) => return error(reason, Some(index)),
    };
    let mut round = match Round::start(deal, dealer, points, deposits, honba) {
        Ok(round) => round,
        Err(reason) => return error(engine_error(reason), None),
    };
    for (index, (actor, action)) in actions.into_iter().enumerate() {
        round = match round.apply(actor, action) {
            Ok(next) => next,
            Err(reason) => return error(engine_error(reason), Some(index)),
        };
    }
    let resolved = if let Some(state) = context {
        let settlement = match (answers, round.phase()) {
            (Some(answers), Phase::Ended(Outcome::ExhaustiveDraw)) => {
                settle_exhaustive_draw(&round, answers)
            }
            (Some(_), _) => return error("invalid_declarations", None),
            (None, Phase::Ended(Outcome::Win { .. } | Outcome::Chombo { .. })) => {
                settlement_from_round(&round)
            }
            (None, _) => return result_json(&round, None, points).into_bytes(),
        };
        let Ok(settlement) = settlement else {
            return error("invalid_settlement", None);
        };
        let Ok(progress) = advance(state, &settlement, Decision::PlayOn) else {
            return error("invalid_progress", None);
        };
        if matches!(progress, MatchProgress::NextRound { state, .. } if state.hand > MAX_SAFE_INTEGER)
        {
            return error("invalid_progress", None);
        }
        Some((settlement, progress))
    } else {
        None
    };
    result_json(&round, resolved, points).into_bytes()
}

/// Finalizes match balances from two little-endian i32 values and a u16 deposit count.
pub fn evaluate_finalization(input: &[u8]) -> Vec<u8> {
    if input.len() != FINALIZATION_BYTES {
        return error("invalid_length", None);
    }
    let points = [
        i32::from_le_bytes(input[0..4].try_into().unwrap()),
        i32::from_le_bytes(input[4..8].try_into().unwrap()),
    ];
    let deposits = u16::from_le_bytes(input[8..10].try_into().unwrap());
    match finalize(points, deposits) {
        Ok(result) => {
            let bankrupt = result
                .bankrupt
                .map_or_else(|| "null".to_owned(), |seat| seat_number(seat).to_string());
            format!(r#"{{"points":{:?},"bankrupt":{bankrupt}}}"#, result.points).into_bytes()
        }
        Err(reason) => error(engine_error(reason), None),
    }
}

fn yaku_name(yaku: &Yaku) -> &'static str {
    match yaku {
        Yaku::Riichi => "riichi",
        Yaku::Ippatsu => "ippatsu",
        Yaku::MenzenTsumo => "menzen_tsumo",
        Yaku::Pinfu => "pinfu",
        Yaku::Iipeikou => "iipeikou",
        Yaku::Tanyao => "tanyao",
        Yaku::Rinshan => "rinshan",
        Yaku::Chankan => "chankan",
        Yaku::Haitei => "haitei",
        Yaku::Houtei => "houtei",
        Yaku::DoubleRiichi => "double_riichi",
        Yaku::Chiitoitsu => "chiitoitsu",
        Yaku::Toitoi => "toitoi",
        Yaku::Sanankou => "sanankou",
        Yaku::Sankantsu => "sankantsu",
        Yaku::Ittsu => "ittsu",
        Yaku::Ryanpeikou => "ryanpeikou",
        Yaku::Junchan => "junchan",
        Yaku::Chinitsu => "chinitsu",
    }
}

fn yakuman_name(yaku: &Yakuman) -> &'static str {
    match yaku {
        Yakuman::HeavenlyHand => "heavenly_hand",
        Yakuman::EarthlyHand => "earthly_hand",
        Yakuman::FourConcealedTriplets => "four_concealed_triplets",
        Yakuman::Suukantsu => "suukantsu",
        Yakuman::AllGreen => "all_green",
        Yakuman::NineGates => "nine_gates",
        Yakuman::FourConcealedTripletsSingleWait => "four_concealed_triplets_single_wait",
        Yakuman::PureNineGates => "pure_nine_gates",
    }
}

fn write_scoring(json: &mut String, scoring: &Scoring) {
    let (shape, deposits) = match scoring {
        Scoring::Normal {
            yaku,
            han,
            deposits,
            shape,
            ..
        } => {
            let names: Vec<_> = yaku.iter().map(yaku_name).collect();
            write!(json, r#"{{"kind":"normal","yaku":{names:?},"han":{han}"#).unwrap();
            (shape, deposits)
        }
        Scoring::Settled {
            yakuman,
            multiplier,
            deposits,
            shape,
            ..
        } => {
            let names: Vec<_> = yakuman.iter().map(yakuman_name).collect();
            write!(
                json,
                r#"{{"kind":"yakuman","yakuman":{names:?},"multiplier":{multiplier}"#
            )
            .unwrap();
            (shape, deposits)
        }
    };
    write!(
        json,
        r#","payment":{},"deposits":{deposits},"shape":"#,
        scoring.payment()
    )
    .unwrap();
    match shape {
        WinningShape::Standard {
            pair,
            melds,
            winning,
        } => {
            write!(
                json,
                r#"{{"kind":"standard","pair":{pair},"melds":{melds:?},"winning":"#
            )
            .unwrap();
            match winning {
                WinningGroup::Pair => json.push_str("\"pair\""),
                WinningGroup::Meld(index) => write!(json, "{index}").unwrap(),
            }
        }
        WinningShape::SevenPairs {
            pairs,
            winning_pair,
        } => {
            write!(
                json,
                r#"{{"kind":"seven_pairs","pairs":{pairs:?},"winning_pair":{winning_pair}"#
            )
            .unwrap();
        }
    }
    json.push_str("}}");
}

fn write_progress(json: &mut String, progress: MatchProgress) {
    json.push_str(",\"progress\":");
    match progress {
        MatchProgress::NextRound { state, .. } => write!(
            json,
            r#"{{"kind":"next","dealer":{},"handNumber":{},"honba":{}}}"#,
            seat_number(state.dealer),
            state.hand,
            state.honba
        )
        .unwrap(),
        MatchProgress::Finished { winner, reason, .. } => {
            let winner = winner.map_or_else(|| "null".to_owned(), |s| seat_number(s).to_string());
            let reason = match reason {
                EndReason::Bankruptcy { .. } => "bankruptcy",
                EndReason::Scheduled => "scheduled",
                EndReason::AgreedDraw => unreachable!("agreements happen after the round"),
            };
            write!(
                json,
                r#"{{"kind":"finished","winner":{winner},"reason":"{reason}"}}"#
            )
            .unwrap();
        }
    }
}

fn write_draw(json: &mut String, settlement: Settlement, opening: [i32; 2]) {
    let (declared, offenders) = match settlement.outcome() {
        SettledOutcome::Draw { declared_tenpai } => (declared_tenpai, vec![]),
        SettledOutcome::Chombo {
            cause: ChomboCause::FalseTenpai { declared_tenpai },
            offenders,
        } => {
            let seats = match offenders {
                Offenders::One(seat) => vec![seat_number(seat)],
                Offenders::Both => vec![0, 1],
            };
            (declared_tenpai, seats)
        }
        _ => unreachable!("only exhaustive draws receive declarations"),
    };
    let points = settlement.points();
    let delta = [points[0] - opening[0], points[1] - opening[1]];
    write!(
        json,
        r#"{{"kind":"draw","declared":{declared:?},"offenders":{offenders:?},"delta":{delta:?}}}"#
    )
    .unwrap();
}

fn result_json(
    round: &Round,
    resolved: Option<(Settlement, MatchProgress)>,
    opening: [i32; 2],
) -> String {
    let status = match round.phase() {
        Phase::Ended(Outcome::Win { .. }) => "win_settled",
        Phase::Ended(Outcome::Chombo { .. }) => "chombo",
        Phase::Ended(Outcome::ExhaustiveDraw) if resolved.is_some() => "draw_settled",
        Phase::Ended(Outcome::ExhaustiveDraw) => "draw_pending",
        _ => "ongoing",
    };
    let mut json = format!(
        "{{\"status\":\"{status}\",\"points\":{:?},\"deposits\":{},\"wall_remaining\":{},\"inventory_valid\":{},\"players\":[",
        resolved.map_or(round.points(), |(settlement, _)| settlement.points()),
        resolved.map_or(round.deposits(), |(settlement, _)| settlement.deposits()),
        round.wall_len(),
        round.inventory_is_valid()
    );
    for (index, position) in [Seat::First, Seat::Second].into_iter().enumerate() {
        if index > 0 {
            json.push(',');
        }
        let player = round.player(position);
        let concealed: Vec<_> = player.concealed().iter().map(|tile| tile.id()).collect();
        write!(json, "{{\"concealed\":{concealed:?},\"drawn\":").unwrap();
        match player.drawn() {
            Some(tile) => write!(json, "{}", tile.id()).unwrap(),
            None => json.push_str("null"),
        }
        json.push_str(",\"river\":[");
        for (index, discard) in player.river().iter().enumerate() {
            if index > 0 {
                json.push(',');
            }
            write!(
                json,
                "{{\"tile\":{},\"claimed\":{}}}",
                discard.tile.id(),
                discard.claimed
            )
            .unwrap();
        }
        json.push_str("],\"melds\":[");
        for (index, meld) in player.melds().iter().enumerate() {
            if index > 0 {
                json.push(',');
            }
            let kind = match meld.kind {
                MeldKind::Chi => "chi",
                MeldKind::Pon => "pon",
                MeldKind::OpenKan => "open_kan",
                MeldKind::ClosedKan => "closed_kan",
                MeldKind::AddedKan => "added_kan",
            };
            let tiles: Vec<_> = meld.tiles.iter().map(|tile| tile.id()).collect();
            write!(json, "{{\"kind\":\"{kind}\",\"tiles\":{tiles:?}}}").unwrap();
        }
        let riichi = match player.riichi() {
            Some(RiichiKind::Single) => "\"single\"",
            Some(RiichiKind::Double) => "\"double\"",
            None => "null",
        };
        write!(json, "],\"riichi\":{riichi}}}").unwrap();
    }
    json.push_str("],\"phase\":");
    match round.phase() {
        Phase::Discard { seat, forbidden } => {
            write!(
                json,
                "{{\"kind\":\"discard\",\"seat\":{},\"forbidden\":{forbidden:?}}}",
                seat_number(*seat)
            )
            .unwrap();
        }
        Phase::Response {
            discarder,
            tile,
            riichi_pending,
        } => {
            write!(json, "{{\"kind\":\"response\",\"discarder\":{},\"tile\":{},\"riichi_pending\":{riichi_pending}}}", seat_number(*discarder), tile.id()).unwrap();
        }
        Phase::RobKan {
            declarer,
            tile,
            pon,
        } => {
            write!(
                json,
                r#"{{"kind":"rob_kan","declarer":{},"tile":{},"pon":{pon}}}"#,
                seat_number(*declarer),
                tile.id()
            )
            .unwrap();
        }
        Phase::Ended(outcome) => {
            json.push_str("{\"kind\":\"ended\",\"outcome\":");
            match outcome {
                Outcome::ExhaustiveDraw => match resolved {
                    Some((settlement, _)) => write_draw(&mut json, settlement, opening),
                    None => json.push_str("{\"kind\":\"exhaustive_draw\"}"),
                },
                Outcome::Chombo {
                    offender,
                    reason,
                    payment,
                } => {
                    let reason = match reason {
                        ChomboReason::InvalidTsumo => "invalid_tsumo",
                        ChomboReason::InvalidRon => "invalid_ron",
                        ChomboReason::NotenRiichi => "noten_riichi",
                        ChomboReason::InvalidCall => "invalid_call",
                        ChomboReason::InvalidKan => "invalid_kan",
                    };
                    write!(json, "{{\"kind\":\"chombo\",\"offender\":{},\"reason\":\"{reason}\",\"payment\":{payment}}}", seat_number(*offender)).unwrap();
                }
                Outcome::Win {
                    winner,
                    method,
                    tile,
                    scoring,
                } => {
                    let method = match method {
                        WinMethod::Tsumo => "tsumo",
                        WinMethod::Ron => "ron",
                    };
                    write!(json, "{{\"kind\":\"win\",\"winner\":{},\"method\":\"{method}\",\"tile\":{},\"scoring\":", seat_number(*winner), tile.id()).unwrap();
                    write_scoring(&mut json, scoring);
                    json.push('}');
                }
            }
            json.push('}');
        }
    }
    if let Some((_, progress)) = resolved {
        write_progress(&mut json, progress);
    }
    json.push('}');
    json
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
