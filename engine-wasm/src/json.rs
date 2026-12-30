use std::fmt::Write;

use chinitsu_engine::{
    match_play::{ChomboCause, EndReason, MatchProgress, Offenders, SettledOutcome, Settlement},
    round::{
        ChomboReason, FinalBalances, MeldKind, Outcome, Phase, RiichiKind, Round, Scoring, Seat,
        WinMethod, WinningGroup, WinningShape, Yaku, Yakuman,
    },
};

pub(super) fn error(reason: &str, action_index: Option<usize>) -> Vec<u8> {
    match action_index {
        Some(index) => {
            format!("{{\"status\":\"error\",\"error\":\"{reason}\",\"action_index\":{index}}}")
        }
        None => format!("{{\"status\":\"error\",\"error\":\"{reason}\"}}"),
    }
    .into_bytes()
}

fn seat_number(value: Seat) -> u8 {
    match value {
        Seat::First => 0,
        Seat::Second => 1,
    }
}

pub(super) fn finalization(result: FinalBalances) -> Vec<u8> {
    let bankrupt = result
        .bankrupt
        .map_or_else(|| "null".to_owned(), |seat| seat_number(seat).to_string());
    format!(r#"{{"points":{:?},"bankrupt":{bankrupt}}}"#, result.points).into_bytes()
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

pub(super) fn result_json(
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
