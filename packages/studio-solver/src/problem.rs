//! A checked request, indexed for the solver.

use crate::set::{ABSENT, Choice, ChoiceSet};
use crate::wire::{Kind, Request};

pub struct EdgeInfo {
    pub target: usize,
    /// Includes `ABSENT` for a conflict.
    pub allowed: ChoiceSet,
    pub is_dependency: bool,
    pub roots: Option<Vec<usize>>,
}

pub struct RootInfo {
    pub target: usize,
    pub allowed: ChoiceSet,
}

pub struct Problem {
    pub sizes: Vec<u32>,
    pub roots: Vec<RootInfo>,
    pub edges: Vec<EdgeInfo>,
    /// What kind of rule each exclusion is.
    pub exclusions: Vec<Kind>,
    pub first: Vec<usize>,
    pub holds: Vec<(usize, Choice)>,
    /// Edges leaving a package's candidate: `edges_of[package][candidate]`.
    edges_of: Vec<Vec<Vec<usize>>>,
    exclusions_of: Vec<Vec<Vec<usize>>>,
}

/// A wire position as a choice: position 0 is `Choice(1)`.
pub fn choice(position: u32) -> Choice {
    Choice(position + 1)
}

impl Problem {
    pub fn new(request: Request) -> Result<Self, String> {
        let sizes = request.packages;
        let known = |what: &str, package: u32| -> Result<usize, String> {
            if (package as usize) < sizes.len() {
                Ok(package as usize)
            } else {
                Err(format!(
                    "{what} names package {package}, which does not exist"
                ))
            }
        };
        let choices = |what: &str, package: usize, list: &[u32]| -> Result<Vec<Choice>, String> {
            match list.iter().find(|&&position| position >= sizes[package]) {
                Some(position) => Err(format!(
                    "{what} names candidate {position} of package {package}, which does not exist"
                )),
                None => Ok(list.iter().map(|&position| choice(position)).collect()),
            }
        };
        if sizes.iter().any(|&size| size > 1 << 24) {
            return Err("a package has too many candidates".into());
        }

        let mut roots = Vec::new();
        for root in &request.roots {
            let target = known("a root", root.target)?;
            let allowed = ChoiceSet::of(choices("a root", target, &root.allowed)?);
            roots.push(RootInfo { target, allowed });
        }
        let nested = || -> Vec<Vec<Vec<usize>>> {
            sizes
                .iter()
                .map(|&size| vec![Vec::new(); size as usize])
                .collect()
        };
        let mut edges_of = nested();
        let mut edges = Vec::new();
        for (id, edge) in request.edges.iter().enumerate() {
            let owner = known("an edge", edge.owner)?;
            let target = known("an edge", edge.target)?;
            let candidates = ChoiceSet::of(choices("an edge", owner, &edge.candidates)?);
            for Choice(n) in candidates.iter() {
                edges_of[owner][n as usize - 1].push(id);
            }
            let absent = edge.or_absent.then_some(ABSENT);
            let allowed = choices("an edge", target, &edge.allowed)?;
            let enabling = edge.roots.as_ref().map(|list| {
                list.iter()
                    .map(|&root| root as usize)
                    .collect::<Vec<usize>>()
            });
            if enabling
                .iter()
                .flatten()
                .any(|&root| root >= request.roots.len())
            {
                return Err("an edge names a root which does not exist".into());
            }
            edges.push(EdgeInfo {
                target,
                allowed: ChoiceSet::of(allowed.into_iter().chain(absent)),
                is_dependency: !edge.or_absent,
                roots: enabling,
            });
        }
        let mut exclusions_of = nested();
        let mut exclusions = Vec::new();
        for (id, exclusion) in request.exclusions.iter().enumerate() {
            let package = known("an exclusion", exclusion.package)?;
            let candidates =
                ChoiceSet::of(choices("an exclusion", package, &exclusion.candidates)?);
            if exclusion.kind == Kind::Cycle {
                return Err("an exclusion cannot be a cycle".into());
            }
            for Choice(n) in candidates.iter() {
                exclusions_of[package][n as usize - 1].push(id);
            }
            exclusions.push(exclusion.kind);
        }
        let first = request
            .first
            .iter()
            .map(|&package| known("first", package))
            .collect::<Result<Vec<_>, _>>()?;
        if first
            .iter()
            .any(|package| !roots.iter().any(|root| root.target == *package))
        {
            return Err("first names a package that is not the target of a root".into());
        }
        let mut holds = Vec::new();
        for hold in &request.holds {
            let package = known("a hold", hold.package)?;
            holds.push((package, choices("a hold", package, &[hold.candidate])?[0]));
        }
        Ok(Self {
            sizes,
            roots,
            edges,
            exclusions,
            first,
            holds,
            edges_of,
            exclusions_of,
        })
    }

    pub fn edges_of(&self, package: usize, choice: Choice) -> &[usize] {
        &self.edges_of[package][choice.0 as usize - 1]
    }

    pub fn exclusions_of(&self, package: usize, choice: Choice) -> &[usize] {
        &self.exclusions_of[package][choice.0 as usize - 1]
    }

    /// Every candidate of a package that is not in `set`, and absence.
    pub fn others(&self, package: usize, set: &ChoiceSet) -> ChoiceSet {
        let all = (0..=self.sizes[package]).map(Choice);
        ChoiceSet::of(all.filter(|choice| !pubgrub::VersionSet::contains(set, choice)))
    }
}
