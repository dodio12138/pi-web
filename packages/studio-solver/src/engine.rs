//! One question to PubGrub: is there a selection that keeps these constraints?
//!
//! | constraint | how PubGrub sees it |
//! |---|---|
//! | root binding | the synthetic root depends on `Binding(b)`, which depends on the target. A package of its own, so that a failure names it |
//! | dependency | `p@v` depends on `q` in the allowed set |
//! | conflict | `p@v` depends on `q` in the complement or `ABSENT`: a version of `q` that stands for "not installed" and depends on nothing |
//! | excluded candidate | unavailable, with the exclusion's number as the reason |
//! | cycle found earlier | one of its packages must differ: `Break(i)` has one version per member, and version `j` depends on member `j` being something else |
//! | restriction while optimising | the synthetic root depends on the package directly |

use std::cell::Cell;
use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::fmt::{self, Display};
use std::sync::Arc;

use pubgrub::{
    Dependencies, DependencyProvider, DerivationTree, External, PackageResolutionStatistics,
    PubGrubError, VersionSet, resolve,
};

use crate::problem::{EdgeInfo, Problem};
use crate::set::{ABSENT, Choice, ChoiceSet};
use crate::wire::Kind;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum Package {
    Root,
    Binding(usize),
    Resource(usize),
    Break(usize),
}

impl Display for Package {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{self:?}")
    }
}

/// The only version of a package that is not a choice.
const ONLY: Choice = Choice(1);

/// Which of the problem's constraints count.
#[derive(Clone)]
pub struct Active {
    pub roots: BTreeSet<usize>,
    /// `None`: all of them.
    pub edges: Option<BTreeSet<usize>>,
    pub exclusions: BTreeSet<usize>,
    pub allow_cycles: bool,
}

impl Active {
    /// The whole problem, except for the rules in `relaxed`.
    pub fn without(problem: &Problem, relaxed: &[Kind]) -> Self {
        Self {
            roots: (0..problem.roots.len()).collect(),
            edges: None,
            exclusions: (0..problem.exclusions.len())
                .filter(|&id| !relaxed.contains(&problem.exclusions[id]))
                .collect(),
            allow_cycles: relaxed.contains(&Kind::Cycle),
        }
    }

    pub fn has_edge(&self, problem: &Problem, id: usize) -> bool {
        self.edges.as_ref().is_none_or(|edges| edges.contains(&id))
            && problem.edges[id]
                .roots
                .as_ref()
                .is_none_or(|roots| roots.iter().any(|root| self.roots.contains(root)))
    }
}

/// Packages that together form a cycle while each stays within its set.
pub type Loop = Vec<(usize, ChoiceSet)>;
/// What each package was given; `None` where nothing needs it.
pub type Selection = Vec<Option<Choice>>;

/// The constraints a refutation used.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Used {
    pub roots: BTreeSet<usize>,
    pub edges: BTreeSet<usize>,
    pub exclusions: BTreeSet<usize>,
}

pub enum Verdict {
    Found(Selection),
    Impossible(Used),
}

/// The step budget ran out.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Stopped;

impl Display for Stopped {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("the step budget ran out")
    }
}
impl std::error::Error for Stopped {}

/// Counts every callback PubGrub makes: once per round of propagation, priority, choice and lookup.
pub struct Budget {
    used: Cell<u64>,
    limit: Cell<u64>,
    solves: Cell<u64>,
}

impl Budget {
    pub fn new(limit: u64) -> Self {
        Self {
            used: Cell::new(0),
            limit: Cell::new(limit),
            solves: Cell::new(0),
        }
    }

    pub fn used(&self) -> u64 {
        self.used.get()
    }

    pub fn solves(&self) -> u64 {
        self.solves.get()
    }

    /// Allows `more` steps from here on.
    pub fn renew(&self, more: u64) {
        self.limit.set(self.used.get().saturating_add(more));
    }

    fn step(&self) -> Result<(), Stopped> {
        if self.used.get() >= self.limit.get() {
            return Err(Stopped);
        }
        self.used.set(self.used.get() + 1);
        Ok(())
    }
}

struct Provider<'a> {
    problem: &'a Problem,
    active: &'a Active,
    restrictions: &'a BTreeMap<usize, ChoiceSet>,
    loops: &'a [Loop],
    budget: &'a Budget,
}

impl DependencyProvider for Provider<'_> {
    type P = Package;
    type V = Choice;
    type VS = ChoiceSet;
    /// Needed packages first, then the most contested, then the fewest candidates left.
    type Priority = (bool, u32, Reverse<usize>);
    /// The number of the exclusion.
    type M = usize;
    type Err = Stopped;

    fn prioritize(
        &self,
        package: &Package,
        range: &ChoiceSet,
        statistics: &PackageResolutionStatistics,
    ) -> Self::Priority {
        // Whether a package that may be absent is needed is known only once everything needed is decided.
        let needed = !matches!(package, Package::Break(_)) && !range.contains(&ABSENT);
        (needed, statistics.conflict_count(), Reverse(range.len()))
    }

    fn choose_version(&self, _: &Package, range: &ChoiceSet) -> Result<Option<Choice>, Stopped> {
        self.budget.step()?;
        // `ABSENT` comes first, then the candidates by preference.
        Ok(range.iter().next())
    }

    fn get_dependencies(
        &self,
        package: &Package,
        version: &Choice,
    ) -> Result<Dependencies<Package, ChoiceSet, usize>, Stopped> {
        self.budget.step()?;
        let problem = self.problem;
        let list: Vec<(Package, ChoiceSet)> = match *package {
            Package::Root => {
                let only = ChoiceSet::singleton(ONLY);
                let bindings = self.active.roots.iter();
                let breaks = 0..self.loops.len();
                bindings
                    .map(|&root| (Package::Binding(root), only.clone()))
                    .chain(breaks.map(|id| {
                        let versions = (1..=self.loops[id].len() as u32).map(Choice);
                        (Package::Break(id), ChoiceSet::of(versions))
                    }))
                    .chain(
                        self.restrictions
                            .iter()
                            .map(|(&package, set)| (Package::Resource(package), set.clone())),
                    )
                    .collect()
            }
            Package::Binding(root) => {
                let root = &problem.roots[root];
                vec![(Package::Resource(root.target), root.allowed.clone())]
            }
            Package::Break(id) => {
                let (member, set) = &self.loops[id][version.0 as usize - 1];
                vec![(Package::Resource(*member), problem.others(*member, set))]
            }
            Package::Resource(_) if *version == ABSENT => Vec::new(),
            Package::Resource(owner) => {
                let excluded = problem
                    .exclusions_of(owner, *version)
                    .iter()
                    .find(|id| self.active.exclusions.contains(id));
                if let Some(&id) = excluded {
                    return Ok(Dependencies::Unavailable(id));
                }
                problem
                    .edges_of(owner, *version)
                    .iter()
                    .filter(|&&id| self.active.has_edge(problem, id))
                    .filter_map(|&id| {
                        let EdgeInfo {
                            target, allowed, ..
                        } = &problem.edges[id];
                        if *target != owner {
                            return Some((Package::Resource(*target), allowed.clone()));
                        }
                        // PubGrub has no term for a package that constrains itself. The
                        // version is already known, so the constraint holds or it never can.
                        (!allowed.contains(version))
                            .then(|| (Package::Resource(owner), ChoiceSet::empty()))
                    })
                    .collect()
            }
        };
        Ok(Dependencies::Available(list.into_iter().collect()))
    }

    fn should_cancel(&self) -> Result<(), Stopped> {
        self.budget.step()
    }
}

/// Finds a selection, or proves that there is none. Cycles are looked for in
/// each answer; one that is not allowed is remembered in `loops` and ruled out.
/// `loops` holds only for the same active edges.
pub fn ask(
    problem: &Problem,
    active: &Active,
    restrictions: &BTreeMap<usize, ChoiceSet>,
    loops: &mut Vec<Loop>,
    budget: &Budget,
) -> Result<Verdict, Stopped> {
    loop {
        budget.solves.set(budget.solves.get() + 1);
        let provider = Provider {
            problem,
            active,
            restrictions,
            loops,
            budget,
        };
        match resolve(&provider, Package::Root, ONLY) {
            Ok(solution) => {
                let mut chosen: Selection = vec![None; problem.sizes.len()];
                for (package, &version) in solution.iter() {
                    if let (Package::Resource(id), true) = (package, version != ABSENT) {
                        chosen[*id] = Some(version);
                    }
                }
                let selection = reachable(problem, active, &chosen);
                if active.allow_cycles {
                    return Ok(Verdict::Found(selection));
                }
                let found = cycles(problem, active, &selection);
                if found.is_empty() {
                    return Ok(Verdict::Found(selection));
                }
                loops.extend(found.iter().map(|members| widen(problem, active, members)));
            }
            Err(PubGrubError::NoSolution(tree)) => {
                return Ok(Verdict::Impossible(used(problem, active, &tree)));
            }
            Err(_) => return Err(Stopped),
        }
    }
}

/// The dependencies of a selected candidate that count.
pub fn dependencies<'a>(
    problem: &'a Problem,
    active: &'a Active,
    owner: usize,
    choice: Choice,
) -> impl Iterator<Item = usize> + 'a {
    problem
        .edges_of(owner, choice)
        .iter()
        .filter(|&&id| problem.edges[id].is_dependency && active.has_edge(problem, id))
        .map(|&id| problem.edges[id].target)
}

/// Drops what the roots do not lead to. Fewer packages never break a constraint.
fn reachable(problem: &Problem, active: &Active, chosen: &Selection) -> Selection {
    let mut kept: Selection = vec![None; chosen.len()];
    let mut pending: Vec<usize> = active
        .roots
        .iter()
        .map(|&root| problem.roots[root].target)
        .collect();
    while let Some(package) = pending.pop() {
        if kept[package].is_none() {
            let choice = chosen[package].expect("PubGrub selects whatever is depended on");
            kept[package] = Some(choice);
            pending.extend(dependencies(problem, active, package, choice));
        }
    }
    kept
}

/// Cycles that share no package, each as short as possible for where it starts.
pub fn cycles(problem: &Problem, active: &Active, selection: &Selection) -> Vec<Vec<usize>> {
    let targets: Vec<BTreeSet<usize>> = selection
        .iter()
        .enumerate()
        .map(|(package, choice)| {
            choice.map_or_else(BTreeSet::new, |choice| {
                dependencies(problem, active, package, choice).collect()
            })
        })
        .collect();
    // Take away whatever nothing points at, until only cycles and what they lead to are left.
    let mut pointing = vec![0usize; targets.len()];
    targets
        .iter()
        .flatten()
        .for_each(|&target| pointing[target] += 1);
    let mut free: Vec<usize> = (0..targets.len())
        .filter(|&package| pointing[package] == 0)
        .collect();
    let mut left = vec![true; targets.len()];
    while let Some(package) = free.pop() {
        left[package] = false;
        for &target in &targets[package] {
            pointing[target] -= 1;
            if pointing[target] == 0 {
                free.push(target);
            }
        }
    }
    let mut found = Vec::new();
    for start in 0..targets.len() {
        if !left[start] {
            continue;
        }
        let mut came_from: BTreeMap<usize, usize> = BTreeMap::new();
        let mut layer = vec![start];
        while !layer.is_empty() && !came_from.contains_key(&start) {
            let mut next = Vec::new();
            for &package in &layer {
                for &target in targets[package].iter().filter(|&&target| left[target]) {
                    came_from.entry(target).or_insert_with(|| {
                        next.push(target);
                        package
                    });
                }
            }
            layer = next;
        }
        if let Some(&last) = came_from.get(&start) {
            let mut path = vec![last];
            while *path.last().expect("never empty") != start {
                path.push(came_from[path.last().expect("never empty")]);
            }
            path.reverse();
            path.iter().for_each(|&package| left[package] = false);
            found.push(path);
        }
    }
    found
}

/// Every candidate that has the same dependency on the next member keeps the
/// cycle closed, so one refusal covers them all.
fn widen(problem: &Problem, active: &Active, members: &[usize]) -> Loop {
    members
        .iter()
        .enumerate()
        .map(|(index, &member)| {
            let next = members[(index + 1) % members.len()];
            let closing = (1..=problem.sizes[member]).map(Choice).filter(|&choice| {
                dependencies(problem, active, member, choice).any(|target| target == next)
            });
            (member, ChoiceSet::of(closing))
        })
        .collect()
}

type Tree = DerivationTree<Package, ChoiceSet, usize>;

/// The problem's constraints among the leaves of PubGrub's derivation.
fn used(problem: &Problem, active: &Active, tree: &Tree) -> Used {
    let mut used = Used::default();
    let mut seen: HashSet<*const Tree> = HashSet::new();
    let mut pending: Vec<&Tree> = vec![tree];
    while let Some(tree) = pending.pop() {
        match tree {
            DerivationTree::Derived(derived) => {
                for cause in [&derived.cause1, &derived.cause2] {
                    if seen.insert(Arc::as_ptr(cause)) {
                        pending.push(cause);
                    }
                }
            }
            DerivationTree::External(External::FromDependencyOf(Package::Binding(root), ..)) => {
                used.roots.insert(*root);
            }
            DerivationTree::External(External::FromDependencyOf(
                Package::Resource(owner),
                versions,
                Package::Resource(target),
                allowed,
            )) => {
                for version in versions.iter() {
                    for &id in problem.edges_of(*owner, version) {
                        let edge = &problem.edges[id];
                        if edge.target == *target
                            && (edge.allowed == *allowed || owner == target)
                            && active.has_edge(problem, id)
                        {
                            used.edges.insert(id);
                            // A feature's edge is there because of the roots that ask for it.
                            used.roots.extend(
                                edge.roots
                                    .iter()
                                    .flatten()
                                    .filter(|root| active.roots.contains(root)),
                            );
                        }
                    }
                }
            }
            DerivationTree::External(External::Custom(_, _, exclusion)) => {
                used.exclusions.insert(*exclusion);
            }
            // The synthetic root, breaks and "no version left" follow from the problem's shape.
            DerivationTree::External(_) => {}
        }
    }
    used
}
