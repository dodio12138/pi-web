//! A set of candidate numbers, exact over a finite domain.
//!
//! PubGrub's own `Ranges` treats versions as a continuum: it cannot tell that
//! nothing lies between two neighbours. Here every set is a list of numbers or
//! the complement of one, so "empty" always means that no candidate is left.

use std::fmt::{self, Display};

use pubgrub::VersionSet;

/// `ABSENT`, or a candidate's position in its preference order plus one.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Choice(pub u32);

/// The package is not installed. Only a constraint that allows absence contains it.
pub const ABSENT: Choice = Choice(0);

impl Display for Choice {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.0)
    }
}

/// Canonical: `high` never ends in a zero, so equal sets are equal values.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct ChoiceSet {
    /// Numbers 0 to 63, kept apart so that most sets need no allocation.
    low: u64,
    high: Vec<u64>,
    /// The set holds everything that the words do not.
    inverted: bool,
}

impl ChoiceSet {
    pub fn of(choices: impl IntoIterator<Item = Choice>) -> Self {
        let mut set = Self {
            low: 0,
            high: Vec::new(),
            inverted: false,
        };
        for Choice(n) in choices {
            let bit = 1 << (n % 64);
            match (n / 64) as usize {
                0 => set.low |= bit,
                word => {
                    if set.high.len() < word {
                        set.high.resize(word, 0);
                    }
                    set.high[word - 1] |= bit;
                }
            }
        }
        set
    }

    /// The members in ascending order, best candidate first. Only for a set that is a list.
    pub fn iter(&self) -> impl Iterator<Item = Choice> + '_ {
        debug_assert!(!self.inverted, "an inverted set has no end");
        self.words().enumerate().flat_map(|(index, word)| {
            (0..64)
                .filter(move |bit| word >> bit & 1 == 1)
                .map(move |bit| Choice(index as u32 * 64 + bit))
        })
    }

    pub fn len(&self) -> usize {
        self.words().map(|word| word.count_ones() as usize).sum()
    }

    fn words(&self) -> impl Iterator<Item = u64> + '_ {
        std::iter::once(self.low).chain(self.high.iter().copied())
    }

    fn word(&self, index: usize) -> u64 {
        match index {
            0 => self.low,
            _ => self.high.get(index - 1).copied().unwrap_or(0),
        }
    }

    fn combine(&self, other: &Self, inverted: bool, op: impl Fn(u64, u64) -> u64) -> Self {
        let length = self.high.len().max(other.high.len());
        let mut high: Vec<u64> = (1..=length)
            .map(|index| op(self.word(index), other.word(index)))
            .collect();
        while high.last() == Some(&0) {
            high.pop();
        }
        Self {
            low: op(self.low, other.low),
            high,
            inverted,
        }
    }

    /// Whether `op` leaves nothing in any word, without building the result.
    fn nothing(&self, other: &Self, op: impl Fn(u64, u64) -> u64) -> bool {
        let length = self.high.len().max(other.high.len());
        (0..=length).all(|index| op(self.word(index), other.word(index)) == 0)
    }
}

impl Display for ChoiceSet {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let list = Self {
            inverted: false,
            ..self.clone()
        };
        let names: Vec<String> = list.iter().map(|choice| choice.to_string()).collect();
        write!(
            f,
            "{}{{{}}}",
            if self.inverted { "not " } else { "" },
            names.join(",")
        )
    }
}

impl VersionSet for ChoiceSet {
    type V = Choice;

    fn empty() -> Self {
        Self::of([])
    }

    fn singleton(choice: Choice) -> Self {
        Self::of([choice])
    }

    fn complement(&self) -> Self {
        Self {
            inverted: !self.inverted,
            ..self.clone()
        }
    }

    fn intersection(&self, other: &Self) -> Self {
        match (self.inverted, other.inverted) {
            (false, false) => self.combine(other, false, |a, b| a & b),
            (false, true) => self.combine(other, false, |a, b| a & !b),
            (true, false) => self.combine(other, false, |a, b| !a & b),
            (true, true) => self.combine(other, true, |a, b| a | b),
        }
    }

    fn contains(&self, &Choice(n): &Choice) -> bool {
        (self.word((n / 64) as usize) >> (n % 64) & 1 == 1) != self.inverted
    }

    fn is_disjoint(&self, other: &Self) -> bool {
        match (self.inverted, other.inverted) {
            (false, false) => self.nothing(other, |a, b| a & b),
            (false, true) => self.nothing(other, |a, b| a & !b),
            (true, false) => self.nothing(other, |a, b| !a & b),
            (true, true) => false,
        }
    }

    fn subset_of(&self, other: &Self) -> bool {
        match (self.inverted, other.inverted) {
            (false, false) => self.nothing(other, |a, b| a & !b),
            (false, true) => self.nothing(other, |a, b| a & b),
            (true, false) => false,
            (true, true) => self.nothing(other, |a, b| !a & b),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn behaves_like_a_set_over_its_domain() {
        // Every pair of sets over eight numbers that straddle a word boundary.
        let numbers = [0, 1, 2, 62, 63, 64, 65, 128];
        let sets: Vec<(u32, ChoiceSet)> = (0..256)
            .map(|mask: u32| {
                let members = (0..8)
                    .filter(|bit| mask >> bit & 1 == 1)
                    .map(|bit| Choice(numbers[bit]));
                (mask, ChoiceSet::of(members))
            })
            .collect();
        let mask_of = |set: &ChoiceSet| -> u32 {
            (0..8)
                .filter(|&bit| set.contains(&Choice(numbers[bit])))
                .map(|bit| 1 << bit)
                .sum()
        };
        for (a, left) in &sets {
            assert_eq!(mask_of(left), *a);
            assert_eq!(mask_of(&left.complement()), !a & 255);
            assert_eq!(left.complement().complement(), *left);
            assert_eq!(left.len(), a.count_ones() as usize);
            for (b, right) in &sets {
                assert_eq!(left.intersection(right), sets[(a & b) as usize].1);
                assert_eq!(left.union(right), sets[(a | b) as usize].1);
                assert_eq!(
                    left.complement().union(right),
                    sets[(a & !b) as usize].1.complement()
                );
                assert_eq!(left.is_disjoint(right), a & b == 0);
                assert_eq!(left.subset_of(right), a & !b == 0);
                assert_eq!(left.subset_of(&right.complement()), a & b == 0);
                assert_eq!(
                    left.complement().subset_of(&right.complement()),
                    b & !a == 0
                );
                assert!(!left.complement().subset_of(right));
                assert_eq!(left.is_disjoint(&right.complement()), a & !b == 0);
                assert_eq!(left.complement().is_disjoint(right), b & !a == 0);
                assert!(!left.complement().is_disjoint(&right.complement()));
            }
        }
        assert_ne!(
            ChoiceSet::full(),
            ChoiceSet::of((0..200).map(Choice)),
            "full has no end"
        );
    }
}
