use chinitsu_engine_wasm::{MAX_ACTIONS, MAX_INPUT_BYTES, evaluate, evaluate_finalization};

const UNUSED: u8 = u8::MAX;
const INITIAL: &str = concat!(
    r#"{"status":"ongoing","points":[100000, 100000],"deposits":0,"wall_remaining":9,"inventory_valid":true,"players":["#,
    r#"{"concealed":[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],"drawn":26,"river":[],"melds":[],"riichi":null},"#,
    r#"{"concealed":[13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25],"drawn":null,"river":[],"melds":[],"riichi":null}],"#,
    r#""phase":{"kind":"discard","seat":0,"forbidden":[false, false, false, false, false, false, false, false, false]}}"#,
);

fn request(version: u8) -> Vec<u8> {
    let mut bytes = vec![version];
    bytes.extend(0..36);
    bytes.push(0);
    bytes.extend(100_000i32.to_le_bytes());
    bytes.extend(100_000i32.to_le_bytes());
    bytes.extend(0u16.to_le_bytes());
    if version == 3 {
        bytes.extend(0u32.to_le_bytes());
        bytes.push(0);
        bytes.extend(1u64.to_le_bytes());
        bytes.push(UNUSED);
    } else {
        bytes.extend(0u16.to_le_bytes());
    }
    bytes.push(0);
    bytes
}

fn with_actions(mut bytes: Vec<u8>, actions: &[&[u8]]) -> Vec<u8> {
    *bytes.last_mut().unwrap() = actions.len().try_into().unwrap();
    for action in actions {
        bytes.extend_from_slice(action);
    }
    bytes
}

fn fixture(first: &str, second: &str, wall: &str) -> Vec<u8> {
    let mut used = [0u8; 9];
    let mut order = Vec::new();
    for digit in first.bytes().chain(second.bytes()).chain(wall.bytes()) {
        let rank = usize::from(digit - b'1');
        assert!(rank < 9 && used[rank] < 4);
        order.push(rank as u8 * 4 + used[rank]);
        used[rank] += 1;
    }
    for (rank, count) in used.into_iter().enumerate() {
        for copy in count..4 {
            order.push(rank as u8 * 4 + copy);
        }
    }
    let mut bytes = request(3);
    bytes[1..37].copy_from_slice(&order);
    bytes
}

fn push_action(bytes: &mut Vec<u8>, action: [u8; 6]) {
    bytes[62] += 1;
    bytes.extend(action);
}

fn exhausted(first: &str, wall: &str) -> Vec<u8> {
    let mut bytes = fixture(first, "1223334455668", wall);
    for index in 0..10 {
        let actor = (index % 2) as u8;
        let tile = bytes[27 + index];
        push_action(&mut bytes, [actor, 0, tile, UNUSED, UNUSED, UNUSED]);
        push_action(&mut bytes, [1 - actor, 4, UNUSED, UNUSED, UNUSED, UNUSED]);
    }
    bytes
}

fn error(reason: &str, index: Option<usize>) -> Vec<u8> {
    match index {
        Some(index) => format!(r#"{{"status":"error","error":"{reason}","action_index":{index}}}"#),
        None => format!(r#"{{"status":"error","error":"{reason}"}}"#),
    }
    .into_bytes()
}

#[test]
fn legacy_and_match_initial_results_are_byte_identical() {
    for version in [1, 2, 3] {
        assert_eq!(
            evaluate(&request(version)),
            INITIAL.as_bytes(),
            "ABI {version}"
        );
    }
}

#[test]
fn length_and_header_errors_keep_their_priority() {
    assert_eq!(MAX_ACTIONS, 64);
    assert_eq!(MAX_INPUT_BYTES, 63 + 6 * 64);
    assert_eq!(evaluate(&[0]), error("invalid_length", None));
    assert_eq!(
        evaluate(&vec![0; MAX_INPUT_BYTES + 1]),
        error("invalid_length", None)
    );
    assert_eq!(evaluate(&[0; 51]), error("unsupported_version", None));

    let mut truncated = request(1);
    truncated[0] = 3;
    assert_eq!(evaluate(&truncated), error("invalid_length", None));

    for version in [1, 2, 3] {
        let mut bytes = request(version);
        *bytes.last_mut().unwrap() = 65;
        assert_eq!(evaluate(&bytes), error("invalid_length", None));
        *bytes.last_mut().unwrap() = 1;
        assert_eq!(evaluate(&bytes), error("invalid_length", None));
    }
}

#[test]
fn deal_and_match_metadata_errors_keep_their_priority() {
    let mut bytes = request(3);
    bytes[1] = 36;
    bytes[37] = 2;
    bytes[52] = 3;
    bytes[61] = 4;
    assert_eq!(evaluate(&bytes), error("invalid_tile", None));

    bytes[1] = 1;
    assert_eq!(evaluate(&bytes), error("invalid_seat", None));
    bytes[37] = 0;
    assert_eq!(evaluate(&bytes), error("invalid_deal", None));
    bytes[1] = 0;
    assert_eq!(evaluate(&bytes), error("invalid_mode", None));
    bytes[52] = 0;
    bytes[53..61].copy_from_slice(&0u64.to_le_bytes());
    assert_eq!(evaluate(&bytes), error("invalid_hand", None));
    bytes[53..61].copy_from_slice(&1u64.to_le_bytes());
    assert_eq!(evaluate(&bytes), error("invalid_declarations", None));
}

#[test]
fn hand_number_limits_and_declaration_phase_are_preserved() {
    let mut bytes = request(3);
    bytes[53..61].copy_from_slice(&((1u64 << 53) - 1).to_le_bytes());
    assert_eq!(evaluate(&bytes), INITIAL.as_bytes());
    bytes[53..61].copy_from_slice(&(1u64 << 53).to_le_bytes());
    assert_eq!(evaluate(&bytes), error("invalid_hand", None));

    bytes[52] = 1;
    bytes[53..61].copy_from_slice(&3u64.to_le_bytes());
    assert_eq!(evaluate(&bytes), error("invalid_hand", None));
    bytes[52] = 2;
    bytes[53..61].copy_from_slice(&5u64.to_le_bytes());
    assert_eq!(evaluate(&bytes), error("invalid_hand", None));

    bytes[53..61].copy_from_slice(&1u64.to_le_bytes());
    for declarations in 0..=3 {
        bytes[61] = declarations;
        assert_eq!(evaluate(&bytes), error("invalid_declarations", None));
    }
    bytes[38..42].copy_from_slice(&0i32.to_le_bytes());
    assert_eq!(evaluate(&bytes), error("invalid_balances", None));
}

#[test]
fn every_action_is_decoded_before_round_start_or_application() {
    for version in [1, 2, 3] {
        let width = if version == 1 { 4 } else { 6 };
        let invalid_actor = [2, 0, 36, UNUSED, UNUSED, UNUSED];
        let mut bytes = request(version);
        bytes[38..42].copy_from_slice(&0i32.to_le_bytes());
        bytes = with_actions(bytes, &[&invalid_actor[..width]]);
        assert_eq!(evaluate(&bytes), error("invalid_seat", Some(0)));

        let wrong_phase = [1, 2, UNUSED, UNUSED, UNUSED, UNUSED];
        let invalid_tile = [0, 0, 36, UNUSED, UNUSED, UNUSED];
        let bytes = with_actions(
            request(version),
            &[&wrong_phase[..width], &invalid_tile[..width]],
        );
        assert_eq!(evaluate(&bytes), error("invalid_tile", Some(1)));

        let valid = [0, 2, UNUSED, UNUSED, UNUSED, UNUSED];
        let bytes = with_actions(request(version), &[&wrong_phase[..width], &valid[..width]]);
        assert_eq!(evaluate(&bytes), error("wrong_seat_or_phase", Some(0)));
    }
}

#[test]
fn maximum_sized_frame_is_completely_decoded_before_replay() {
    let mut bytes = request(3);
    bytes[62] = MAX_ACTIONS as u8;
    for _ in 0..MAX_ACTIONS - 1 {
        bytes.extend([1, 2, UNUSED, UNUSED, UNUSED, UNUSED]);
    }
    bytes.extend([0, 0, 36, UNUSED, UNUSED, UNUSED]);
    assert_eq!(bytes.len(), MAX_INPUT_BYTES);
    assert_eq!(evaluate(&bytes), error("invalid_tile", Some(63)));

    let action_start = bytes.len() - 6;
    bytes[action_start + 2] = 0;
    assert_eq!(evaluate(&bytes), error("wrong_seat_or_phase", Some(0)));
}

#[test]
fn declaration_format_and_round_errors_keep_their_priority() {
    let mut bytes = request(3);
    bytes[61] = 4;
    let invalid_action = [2, 0, 36, UNUSED, UNUSED, UNUSED];
    let mut bytes = with_actions(bytes, &[&invalid_action]);
    assert_eq!(evaluate(&bytes), error("invalid_declarations", None));

    bytes[61] = 0;
    bytes[63] = 1;
    bytes[64] = 2;
    bytes[65] = UNUSED;
    assert_eq!(evaluate(&bytes), error("wrong_seat_or_phase", Some(0)));
}

#[test]
fn action_payload_matching_precedes_tile_validation() {
    let legacy_kan = [0, 7, 36, 36];
    assert_eq!(
        evaluate(&with_actions(request(1), &[&legacy_kan])),
        error("invalid_action_encoding", Some(0))
    );
    for version in [2, 3] {
        let invalid_pon = [0, 9, 36, 4, UNUSED, UNUSED];
        let valid_pon_invalid_tile = [0, 9, 36, 3, UNUSED, UNUSED];
        let malformed_padding = [0, 0, 36, 1, UNUSED, UNUSED];
        assert_eq!(
            evaluate(&with_actions(request(version), &[&invalid_pon])),
            error("invalid_action_encoding", Some(0))
        );
        assert_eq!(
            evaluate(&with_actions(request(version), &[&valid_pon_invalid_tile])),
            error("invalid_tile", Some(0))
        );
        assert_eq!(
            evaluate(&with_actions(request(version), &[&malformed_padding])),
            error("invalid_action_encoding", Some(0))
        );
    }
}

#[test]
fn draw_declarations_and_progress_boundaries_follow_the_replayed_actions() {
    let mut bytes = exhausted("1112345678999", "2456777889");
    let pending = String::from_utf8(evaluate(&bytes)).unwrap();
    assert!(pending.starts_with(r#"{"status":"draw_pending","points":[100000, 100000]"#));
    assert!(pending.contains(r#""outcome":{"kind":"exhaustive_draw"}"#));

    bytes[52] = 1;
    bytes[53..61].copy_from_slice(&2u64.to_le_bytes());
    bytes[61] = 3;
    let settled = String::from_utf8(evaluate(&bytes)).unwrap();
    assert!(settled.starts_with(r#"{"status":"draw_settled","points":[132000, 68000]"#));
    assert!(settled.contains(r#""declared":[true, true],"offenders":[1],"delta":[32000, -32000]"#));
    assert!(
        settled.ends_with(r#""progress":{"kind":"next","dealer":0,"handNumber":2,"honba":0}}"#)
    );

    bytes[52] = 0;
    bytes[61] = 0;
    bytes[53..61].copy_from_slice(&((1u64 << 53) - 1).to_le_bytes());
    assert_eq!(evaluate(&bytes), error("invalid_progress", None));
    bytes[53..61].copy_from_slice(&((1u64 << 53) - 2).to_le_bytes());
    let next = String::from_utf8(evaluate(&bytes)).unwrap();
    assert!(next.ends_with(
        r#""progress":{"kind":"next","dealer":1,"handNumber":9007199254740991,"honba":1}}"#
    ));
}

#[test]
fn finalization_bytes_and_balance_errors_are_stable() {
    let mut bytes = Vec::new();
    bytes.extend(99_000i32.to_le_bytes());
    bytes.extend(99_000i32.to_le_bytes());
    bytes.extend(2u16.to_le_bytes());
    assert_eq!(
        evaluate_finalization(&bytes),
        br#"{"points":[100000, 100000],"bankrupt":null}"#
    );
    bytes[..4].copy_from_slice(&(-1_000i32).to_le_bytes());
    bytes[4..8].copy_from_slice(&200_000i32.to_le_bytes());
    bytes[8..10].copy_from_slice(&1u16.to_le_bytes());
    assert_eq!(
        evaluate_finalization(&bytes),
        br#"{"points":[-1000, 201000],"bankrupt":0}"#
    );
    bytes[8] = 0;
    assert_eq!(
        evaluate_finalization(&bytes),
        error("invalid_balances", None)
    );
    assert_eq!(
        evaluate_finalization(&bytes[..9]),
        error("invalid_length", None)
    );
}
