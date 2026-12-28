use chinitsu_engine_wasm::evaluate;

fn request() -> Vec<u8> {
    let mut bytes = vec![1];
    bytes.extend(0..36);
    bytes.push(0);
    bytes.extend(100_000i32.to_le_bytes());
    bytes.extend(100_000i32.to_le_bytes());
    bytes.extend([0, 0, 0, 0, 0]);
    bytes
}

#[test]
fn invalid_physical_tile_is_a_boundary_error_not_a_chombo() {
    let mut bytes = request();
    bytes[1] = 36;
    assert_eq!(
        String::from_utf8(evaluate(&bytes)).unwrap(),
        "{\"status\":\"error\",\"error\":\"invalid_tile\"}"
    );
}
