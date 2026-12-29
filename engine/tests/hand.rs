use chinitsu_engine::hand::{HandError, is_complete, waits};

#[test]
fn standard_and_seven_pairs_are_complete_but_four_identical_tiles_are_not_two_pairs() {
    assert!(is_complete([3, 1, 1, 1, 1, 1, 1, 1, 4], 0));
    assert!(is_complete([2, 2, 2, 2, 2, 2, 2, 0, 0], 0));
    assert!(!is_complete([4, 0, 2, 0, 2, 0, 2, 0, 4], 0));
    assert!(!is_complete([2, 2, 2, 2, 2, 2, 2, 0, 1], 0));
}

#[test]
fn a_kan_counts_as_one_meld_but_all_four_tiles_block_a_fifth_copy() {
    let hand = [0, 1, 1, 0, 0, 0, 0, 0, 2];
    let mut fixed = [3, 0, 0, 0, 3, 0, 3, 0, 0];
    assert_eq!(waits(hand, fixed, 3), Ok(vec![1, 4]));
    fixed[0] = 4;
    assert_eq!(waits(hand, fixed, 3), Ok(vec![4]));
    fixed[3] = 1;
    assert_eq!(waits(hand, fixed, 3), Err(HandError::InvalidLength));
}

#[test]
fn waits_exclude_only_tiles_exhausted_in_the_players_own_hand_and_melds() {
    let base = [3, 1, 1, 1, 1, 1, 1, 1, 3];
    assert_eq!(waits(base, [0; 9], 0).unwrap(), (1..=9).collect::<Vec<_>>());
    assert_eq!(
        waits([1, 1, 1, 0, 0, 0, 0, 1, 0], [3, 0, 0, 3, 0, 0, 3, 0, 0], 3).unwrap(),
        vec![8]
    );
    assert_eq!(
        waits([5, 0, 0, 0, 0, 0, 0, 0, 0], [0; 9], 0),
        Err(HandError::InvalidCounts)
    );
    assert_eq!(waits([0; 9], [0; 9], 0), Err(HandError::InvalidLength));
}
