//! From a problem to its best selection, or to the reason there is none.

use std::collections::{BTreeMap, BTreeSet};

use pubgrub::VersionSet;

use crate::engine::{
    Active, Budget, Loop, Selection, Stopped, Used, Verdict, ask, cycles, dependencies,
};
use crate::problem::Problem;
use crate::set::{ABSENT, Choice, ChoiceSet};
use crate::wire::{Core, Kind, Outcome};

pub fn solve(problem: &Problem, budget: &Budget, explain_steps: u64) -> Outcome {
    match best(problem, budget) {
        Err(Stopped) => Outcome::Stopped,
        Ok(Some(selection)) => Outcome::Solved {
            selected: positions(&selection),
        },
        Ok(None) => explain(problem, budget, explain_steps).unwrap_or(Outcome::Stopped),
    }
}

fn positions(selection: &Selection) -> Vec<Option<u32>> {
    selection
        .iter()
        .map(|choice| choice.map(|Choice(n)| n - 1))
        .collect()
}

/// Fixes one package after another at the best candidate that still leaves a
/// solution. Each question goes to the complete solver, so the result depends
/// on the constraints alone and not on how PubGrub happened to search.
struct Optimiser<'a> {
    problem: &'a Problem,
    active: Active,
    budget: &'a Budget,
    loops: Vec<Loop>,
    fixed: BTreeMap<usize, ChoiceSet>,
    /// A solution within everything fixed so far.
    selection: Selection,
}

fn best(problem: &Problem, budget: &Budget) -> Result<Option<Selection>, Stopped> {
    let active = Active::without(problem, &[]);
    let mut loops = Vec::new();
    let Verdict::Found(selection) = ask(problem, &active, &BTreeMap::new(), &mut loops, budget)?
    else {
        return Ok(None);
    };
    let mut optimiser = Optimiser {
        problem,
        active,
        budget,
        loops,
        fixed: BTreeMap::new(),
        selection,
    };
    optimiser.run()?;
    Ok(Some(optimiser.selection))
}

impl Optimiser<'_> {
    fn run(&mut self) -> Result<(), Stopped> {
        for &package in &self.problem.first {
            self.improve(package)?;
        }
        for &(package, choice) in &self.problem.holds {
            let kept = ChoiceSet::of([ABSENT, choice]);
            if self.selection[package].is_none_or(|current| current == choice)
                || self.attempt(package, &kept)?
            {
                self.fix(package, kept);
            }
        }
        // From the roots outwards; within one distance by package number.
        let mut layer: BTreeSet<usize> =
            self.problem.roots.iter().map(|root| root.target).collect();
        let mut seen = BTreeSet::new();
        while !layer.is_empty() {
            let mut next = BTreeSet::new();
            for &package in &layer {
                self.improve(package)?;
                seen.insert(package);
            }
            for &package in &layer {
                let choice = self.selection[package].expect("a needed package is selected");
                next.extend(dependencies(self.problem, &self.active, package, choice));
            }
            layer = next.difference(&seen).copied().collect();
        }
        Ok(())
    }

    /// Moves a package that is certainly needed to its best possible candidate and fixes it there.
    fn improve(&mut self, package: usize) -> Result<(), Stopped> {
        loop {
            let current = self.selection[package].expect("a needed package is selected");
            let better = self.open_candidates(package, current);
            if better.len() == 0 || !self.attempt(package, &better)? {
                self.fix(package, ChoiceSet::singleton(current));
                return Ok(());
            }
        }
    }

    /// Candidates preferred to `current` that nothing already fixed rules out by itself.
    fn open_candidates(&self, package: usize, current: Choice) -> ChoiceSet {
        let mut open = ChoiceSet::of((1..current.0).map(Choice));
        if let Some(set) = self.fixed.get(&package) {
            open = open.intersection(set);
        }
        for root in &self.problem.roots {
            if root.target == package {
                open = open.intersection(&root.allowed);
            }
        }
        for (&owner, set) in &self.fixed {
            if set.len() != 1 || open.len() == 0 {
                continue;
            }
            let choice = set.iter().next().expect("one member");
            for &id in self.problem.edges_of(owner, choice) {
                let edge = &self.problem.edges[id];
                if edge.target == package && self.active.has_edge(self.problem, id) {
                    open = open.intersection(&edge.allowed);
                }
            }
        }
        let usable = open.iter().filter(|&choice| {
            let mut exclusions = self.problem.exclusions_of(package, choice).iter();
            !exclusions.any(|id| self.active.exclusions.contains(id))
        });
        ChoiceSet::of(usable)
    }

    /// Looks for a solution with `package` within `set`; keeps it if there is one.
    fn attempt(&mut self, package: usize, set: &ChoiceSet) -> Result<bool, Stopped> {
        let mut restrictions = self.fixed.clone();
        restrict(&mut restrictions, package, set);
        let verdict = ask(
            self.problem,
            &self.active,
            &restrictions,
            &mut self.loops,
            self.budget,
        )?;
        if let Verdict::Found(selection) = verdict {
            self.selection = selection;
            return Ok(true);
        }
        Ok(false)
    }

    fn fix(&mut self, package: usize, set: ChoiceSet) {
        restrict(&mut self.fixed, package, &set);
    }
}

fn restrict(all: &mut BTreeMap<usize, ChoiceSet>, package: usize, set: &ChoiceSet) {
    let entry = all.entry(package).or_insert_with(|| set.clone());
    *entry = entry.intersection(set);
}

/// Which rules stand in the way: the smallest set without which there is a
/// solution, trying them in the order of `Kind`. None when even without all of
/// them there is none.
fn blocking(problem: &Problem, budget: &Budget) -> Result<(Vec<Kind>, Option<Selection>), Stopped> {
    const KINDS: [Kind; 4] = [
        Kind::Cycle,
        Kind::Environment,
        Kind::Policy,
        Kind::Capability,
    ];
    let mut subsets: Vec<Vec<Kind>> = (1..16u32)
        .map(|mask| {
            (0..4)
                .filter(|bit| mask >> bit & 1 == 1)
                .map(|bit| KINDS[bit])
                .collect()
        })
        .collect();
    subsets.sort_by_key(|subset| (subset.len(), subset.clone()));
    let without = |relaxed: &[Kind]| -> Result<Option<Selection>, Stopped> {
        let active = Active::without(problem, relaxed);
        let verdict = ask(problem, &active, &BTreeMap::new(), &mut Vec::new(), budget)?;
        Ok(match verdict {
            Verdict::Found(selection) => Some(selection),
            Verdict::Impossible(_) => None,
        })
    };
    if without(&KINDS)?.is_none() {
        return Ok((Vec::new(), None));
    }
    for subset in subsets {
        if let Some(selection) = without(&subset)? {
            return Ok((subset, Some(selection)));
        }
    }
    unreachable!("the last subset relaxes everything, which was solvable");
}

fn explain(problem: &Problem, budget: &Budget, steps: u64) -> Result<Outcome, Stopped> {
    let (blocked_by, relaxed) = blocking(problem, budget)?;
    let only_cycle = blocked_by == [Kind::Cycle];
    let cycle = relaxed.filter(|_| only_cycle).map(|selection| {
        let active = Active::without(problem, &blocked_by);
        let path = cycles(problem, &active, &selection).swap_remove(0);
        path.into_iter()
            .map(|package| {
                let Choice(n) = selection[package].expect("a cycle runs through selected packages");
                (package as u32, n - 1)
            })
            .collect()
    });
    // What is explained must itself be impossible. Ranges alone are when nothing
    // blocks; otherwise all exclusions together are, whatever cycles do, unless
    // the cycle is the whole reason.
    let everything = if blocked_by.is_empty() {
        Active::without(
            problem,
            &[
                Kind::Cycle,
                Kind::Environment,
                Kind::Policy,
                Kind::Capability,
            ],
        )
    } else {
        Active {
            allow_cycles: !only_cycle,
            ..Active::without(problem, &[])
        }
    };
    budget.renew(steps);
    let core = Shrinker {
        problem,
        budget,
        everything,
    }
    .run(only_cycle)?;
    Ok(Outcome::Unsolvable {
        blocked_by,
        core,
        cycle,
    })
}

/// Shrinks a refutation until every member counts. PubGrub's derivation names a
/// sufficient set of constraints, often with some to spare.
struct Shrinker<'a> {
    problem: &'a Problem,
    budget: &'a Budget,
    everything: Active,
}

impl Shrinker<'_> {
    fn refute(&self, active: &Active) -> Result<Option<Used>, Stopped> {
        let verdict = ask(
            self.problem,
            active,
            &BTreeMap::new(),
            &mut Vec::new(),
            self.budget,
        )?;
        Ok(match verdict {
            Verdict::Impossible(used) => Some(used),
            Verdict::Found(_) => None,
        })
    }

    /// The answer is already certain here, so running out of steps only leaves the core larger.
    fn run(&self, only_roots: bool) -> Result<Core, Stopped> {
        let mut known = Used {
            roots: self.everything.roots.clone(),
            edges: (0..self.problem.edges.len()).collect(),
            exclusions: self.everything.exclusions.clone(),
        };
        let minimal = self.shrink(&mut known, only_roots).is_ok();
        let list = |set: &BTreeSet<usize>| set.iter().map(|&id| id as u32).collect();
        Ok(Core {
            roots: list(&known.roots),
            // A cycle is told by its path; the other constraints were not reduced.
            edges: if only_roots {
                Vec::new()
            } else {
                list(&known.edges)
            },
            exclusions: if only_roots {
                Vec::new()
            } else {
                list(&known.exclusions)
            },
            minimal,
        })
    }

    fn shrink(&self, known: &mut Used, only_roots: bool) -> Result<(), Stopped> {
        // With cycles forbidden a refutation leans on loops, which stand for edges and
        // so for the roots behind them: its leaves are then no complete account.
        if !only_roots {
            *known = self
                .refute(&self.everything)?
                .expect("what is explained is impossible");
        }
        // Roots first, against every other constraint: a named root is one the project cannot keep.
        for root in known.roots.clone() {
            if !known.roots.contains(&root) {
                continue;
            }
            let mut active = self.everything.clone();
            active.roots = known.roots.clone();
            active.roots.remove(&root);
            if let Some(used) = self.refute(&active)? {
                *known = if only_roots {
                    Used {
                        roots: active.roots,
                        ..Used::default()
                    }
                } else {
                    used
                };
            }
        }
        if only_roots {
            return Ok(());
        }
        // Then the facts, for those roots alone.
        let active = |known: &Used| Active {
            roots: known.roots.clone(),
            edges: Some(known.edges.clone()),
            exclusions: known.exclusions.clone(),
            allow_cycles: true,
        };
        for edge in known.edges.clone() {
            let mut fewer = active(known);
            if fewer
                .edges
                .as_mut()
                .is_some_and(|edges| edges.remove(&edge))
                && let Some(used) = self.refute(&fewer)?
            {
                *known = used;
            }
        }
        for exclusion in known.exclusions.clone() {
            let mut fewer = active(known);
            if fewer.exclusions.remove(&exclusion)
                && let Some(used) = self.refute(&fewer)?
            {
                *known = used;
            }
        }
        Ok(())
    }
}
