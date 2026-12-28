use chinitsu_engine::round::{Error, FinalBalances, Seat, finalize};

#[test]
fn finalization_distributes_deposits_and_detects_only_negative_seats() {
    for (points, deposits, final_points, bankrupt) in [
        ([100_000, 99_000], 1, [101_000, 99_000], None),
        ([97_000, 101_000], 2, [97_000, 103_000], None),
        ([99_000, 99_000], 2, [100_000, 100_000], None),
        ([0, 200_000], 0, [0, 200_000], None),
        ([-1_000, 200_000], 1, [-1_000, 201_000], Some(Seat::First)),
        ([200_000, -1_000], 1, [201_000, -1_000], Some(Seat::Second)),
    ] {
        assert_eq!(
            finalize(points, deposits),
            Ok(FinalBalances {
                points: final_points,
                bankrupt,
            })
        );
    }
}

#[test]
fn finalization_rejects_inconsistent_or_unrepresentable_balances() {
    for (points, deposits) in [
        ([100_000, 99_000], 0),
        ([101_000, 99_000], 1),
        ([-1_000, -1_000], 202),
        ([-1_000, 0], 201),
        ([99_500, 99_500], 1),
        ([100_001, 99_999], 0),
        ([-2_147_284_000, 2_147_483_000], 1),
    ] {
        assert_eq!(finalize(points, deposits), Err(Error::InvalidBalances));
    }
}

#[test]
fn all_thousand_point_balances_preserve_points_and_the_negative_seat() {
    for deposits in 0..=200 {
        for first in -250..=250 {
            let points = [first * 1_000, (200 - i32::from(deposits) - first) * 1_000];
            if points.iter().all(|&point| point < 0) {
                continue;
            }
            let result = finalize(points, deposits).unwrap();
            assert_eq!(result.points.iter().sum::<i32>(), 200_000);
            assert_eq!(
                result.bankrupt,
                if points[0] < 0 {
                    Some(Seat::First)
                } else if points[1] < 0 {
                    Some(Seat::Second)
                } else {
                    None
                }
            );
            if points[0] == points[1] {
                assert_eq!(result.points[0], result.points[1]);
            } else if points[0] > points[1] {
                assert_eq!(
                    result.points,
                    [points[0] + i32::from(deposits) * 1_000, points[1]]
                );
            } else {
                assert_eq!(
                    result.points,
                    [points[0], points[1] + i32::from(deposits) * 1_000]
                );
            }
        }
    }
}
