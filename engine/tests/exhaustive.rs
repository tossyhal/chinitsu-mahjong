use chinitsu_engine::hand::{is_complete, waits};

const STATES: usize = 1_953_125; // 5^9

fn key(counts: &[u8; 9]) -> usize {
    counts
        .iter()
        .rev()
        .fold(0, |key, &n| key * 5 + usize::from(n))
}

fn groups(counts: &mut [u8; 9], start: usize, left: usize, complete: &mut [bool]) {
    if left == 0 {
        complete[key(counts)] = true;
        return;
    }
    for group in start..16 {
        let tiles = if group < 9 {
            [group, group, group]
        } else {
            let first = group - 9;
            [first, first + 1, first + 2]
        };
        for &tile in &tiles {
            counts[tile] += 1;
        }
        if counts.iter().all(|&n| n <= 4) {
            groups(counts, group, left - 1, complete);
        }
        for &tile in &tiles {
            counts[tile] -= 1;
        }
    }
}

fn reference_shapes() -> (Vec<bool>, Vec<u16>) {
    let mut complete = vec![false; STATES];
    for pair in 0..9 {
        let mut counts = [0; 9];
        counts[pair] = 2;
        groups(&mut counts, 0, 4, &mut complete);
    }
    for mask in 0u16..(1 << 9) {
        if mask.count_ones() == 7 {
            let mut counts = [0; 9];
            for (rank, count) in counts.iter_mut().enumerate() {
                if mask & (1 << rank) != 0 {
                    *count = 2;
                }
            }
            complete[key(&counts)] = true;
        }
    }
    let mut waiting = vec![0u16; STATES];
    for (state, &winning) in complete.iter().enumerate() {
        if !winning {
            continue;
        }
        let mut number = state;
        let mut counts = [0; 9];
        for count in &mut counts {
            *count = (number % 5) as u8;
            number /= 5;
        }
        for rank in 0..9 {
            if counts[rank] == 0 {
                continue;
            }
            counts[rank] -= 1;
            waiting[key(&counts)] |= 1 << rank;
            counts[rank] += 1;
        }
    }
    (complete, waiting)
}

#[test]
fn all_closed_shapes_and_each_wait_match_independent_construction() {
    let (complete, waiting) = reference_shapes();
    let mut seen13 = 0;
    let mut seen14 = 0;
    let mut winners = 0;
    let mut ready = 0;
    let mut wait_distribution = [0; 9];
    let mut weighted_winners: u64 = 0;
    let mut weighted_ready: u64 = 0;
    let combinations = [1u64, 4, 6, 4, 1];
    for state in 0..STATES {
        let mut number = state;
        let mut counts = [0; 9];
        for count in &mut counts {
            *count = (number % 5) as u8;
            number /= 5;
        }
        let total: u8 = counts.iter().sum();
        let weight: u64 = counts
            .iter()
            .map(|&n| combinations[usize::from(n)])
            .product();
        if total == 14 {
            seen14 += 1;
            assert_eq!(is_complete(counts, 0), complete[state], "{counts:?}");
            if complete[state] {
                winners += 1;
                weighted_winners += weight;
            }
        } else if total == 13 {
            seen13 += 1;
            let actual = waits(counts, [0; 9], 0)
                .unwrap()
                .iter()
                .fold(0u16, |mask, &rank| mask | (1 << (rank - 1)));
            assert_eq!(actual, waiting[state], "{counts:?}");
            let count = actual.count_ones() as usize;
            if count != 0 {
                ready += 1;
                wait_distribution[count - 1] += 1;
                weighted_ready += weight;
            }
        }
    }
    assert_eq!((seen13, seen14), (93_600, 118_800));
    assert_eq!((ready, winners), (40_196, 13_277));
    assert_eq!(
        wait_distribution,
        [14_193, 14_493, 6_739, 2_948, 1_335, 392, 79, 16, 1]
    );
    assert_eq!(
        (weighted_ready, weighted_winners),
        (1_122_505_864, 445_632_532)
    );
}
