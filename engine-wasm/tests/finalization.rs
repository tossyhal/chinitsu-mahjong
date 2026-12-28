use chinitsu_engine_wasm::evaluate_finalization;

#[test]
fn finalization_requires_exactly_two_points_and_a_deposit_count() {
    for length in [0, 1, 9, 11, 307] {
        assert_eq!(
            String::from_utf8(evaluate_finalization(&vec![0; length])).unwrap(),
            "{\"status\":\"error\",\"error\":\"invalid_length\"}"
        );
    }
}
