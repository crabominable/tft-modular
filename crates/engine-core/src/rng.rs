//! Seeded xorshift64* RNG for deterministic simulation.

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum RngAlgorithm {
    ModuloV1,
    RejectionV2,
}

#[derive(Clone, Debug)]
pub struct Rng {
    state: u64,
    algorithm: RngAlgorithm,
}

impl Rng {
    pub fn new(seed: u64) -> Self {
        Self::with_algorithm(seed, RngAlgorithm::RejectionV2)
    }

    pub(crate) fn with_algorithm(seed: u64, algorithm: RngAlgorithm) -> Self {
        // Avoid zero state
        Self {
            state: seed.rotate_left(1) ^ 0x9E37_79B9_7F4A_7C15,
            algorithm,
        }
    }

    pub fn next_u64(&mut self) -> u64 {
        let mut x = self.state;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.state = x;
        x.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }

    pub(crate) fn raw_state(&self) -> u64 {
        self.state
    }

    pub(crate) fn algorithm(&self) -> RngAlgorithm {
        self.algorithm
    }

    pub(crate) fn from_raw_state(state: u64, algorithm: RngAlgorithm) -> Self {
        Self { state, algorithm }
    }

    /// Returns a deterministic value in `0..max_exclusive` using only `u64`.
    ///
    /// Keeping the range operation in `u64` makes the generated sequence
    /// independent of the target's `usize` width.
    pub fn gen_range_u64(&mut self, max_exclusive: u64) -> u64 {
        match self.algorithm {
            RngAlgorithm::ModuloV1 => self.gen_range_u64_modulo(max_exclusive),
            RngAlgorithm::RejectionV2 => self.gen_range_u64_rejection(max_exclusive),
        }
    }

    fn gen_range_u64_modulo(&mut self, max_exclusive: u64) -> u64 {
        if max_exclusive == 0 {
            return 0;
        }
        self.next_u64() % max_exclusive
    }

    fn gen_range_u64_rejection(&mut self, max_exclusive: u64) -> u64 {
        if max_exclusive == 0 {
            return 0;
        }
        // Reject the incomplete tail so every residue has the same number of
        // representatives. The accepted prefix is a multiple of the bound.
        let limit = u64::MAX - (u64::MAX % max_exclusive);
        loop {
            let value = self.next_u64();
            if value < limit {
                return value % max_exclusive;
            }
        }
    }

    /// Compatibility helper for non-simulation callers.
    pub fn gen_range_usize(&mut self, max_exclusive: usize) -> usize {
        self.gen_range_u64(max_exclusive as u64) as usize
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn same_seed_same_sequence() {
        let mut a = Rng::new(0xDEAD_BEEF);
        let mut b = Rng::new(0xDEAD_BEEF);
        for _ in 0..100 {
            assert_eq!(a.next_u64(), b.next_u64());
        }
    }

    #[test]
    fn different_seeds_diverge() {
        let mut a = Rng::new(1);
        let mut b = Rng::new(2);
        assert_ne!(a.next_u64(), b.next_u64());
    }

    #[test]
    fn gen_range_respects_bound() {
        let mut rng = Rng::new(42);
        assert_eq!(rng.gen_range_usize(0), 0);
        for _ in 0..50 {
            let v = rng.gen_range_usize(7);
            assert!(v < 7);
        }
    }

    #[test]
    fn gen_range_u64_has_a_cross_target_golden_sequence() {
        let mut rng = Rng::new(42);
        assert_eq!(rng.gen_range_u64(7), 3);
        assert_eq!(rng.gen_range_u64(1 << 32), 3_641_076_379);
        assert_eq!(rng.gen_range_u64(u64::MAX), 11_458_258_291_930_060_689);
    }

    #[test]
    fn legacy_modulo_sampling_consumes_exactly_one_draw_at_a_rejection_boundary() {
        // This bound makes rejection sampling discard roughly half of all draws.
        let bound = (1u64 << 63) + 1;
        let rejection_limit = u64::MAX - (u64::MAX % bound);
        let seed = (0..100)
            .find(|seed| {
                let mut probe = Rng::new(*seed);
                let first = probe.next_u64();
                first >= rejection_limit
            })
            .expect("a seed should hit the rejection tail");

        let mut legacy = Rng::with_algorithm(seed, RngAlgorithm::ModuloV1);
        let mut reference = Rng::new(seed);
        let expected = reference.next_u64() % bound;
        assert_eq!(legacy.gen_range_u64(bound), expected);
        assert_eq!(legacy.next_u64(), reference.next_u64());

        let mut current = Rng::new(seed);
        current.gen_range_u64(bound);
        assert_ne!(current.next_u64(), reference.next_u64());
    }
}
