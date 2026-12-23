//! The JSON request and answer. TypeScript has already turned every version and
//! range into candidate positions, best candidate first; nothing here is a version.

use serde::{Deserialize, Serialize};

pub const PROTOCOL: u32 = 1;

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Request {
    pub protocol: u32,
    /// Provider callbacks allowed for finding the answer.
    pub max_steps: u64,
    /// Further callbacks allowed for shrinking the explanation once the answer is certain.
    pub explain_steps: u64,
    /// How many candidates each package has. A lower position is preferred.
    pub packages: Vec<u32>,
    pub roots: Vec<Root>,
    pub edges: Vec<Edge>,
    pub exclusions: Vec<Exclusion>,
    /// Packages to improve before anything is held: the targets of an update.
    pub first: Vec<u32>,
    /// Candidates to keep where possible, the most important first.
    pub holds: Vec<Hold>,
}

/// A project binding: `target` is installed at one of `allowed`.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Root {
    pub target: u32,
    pub allowed: Vec<u32>,
}

/// If `owner` is one of `candidates`, `target` is one of `allowed`.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Edge {
    pub owner: u32,
    pub candidates: Vec<u32>,
    pub target: u32,
    pub allowed: Vec<u32>,
    /// True for a conflict: `target` may also be absent. False for a dependency, which can form a cycle.
    pub or_absent: bool,
    /// Present for a feature: the edge counts only while one of these roots does.
    #[serde(default)]
    pub roots: Option<Vec<u32>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    Cycle,
    Environment,
    Policy,
    Capability,
}

/// Candidates that may not be used, and what kind of rule forbids them.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Exclusion {
    pub package: u32,
    pub candidates: Vec<u32>,
    pub kind: Kind,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Hold {
    pub package: u32,
    pub candidate: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Core {
    pub roots: Vec<u32>,
    pub edges: Vec<u32>,
    pub exclusions: Vec<u32>,
    /// Whether leaving out any one member was shown to make the rest solvable.
    pub minimal: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Outcome {
    /// One entry per package: the position chosen, or null where nothing needs it.
    Solved {
        selected: Vec<Option<u32>>,
    },
    /// Every possibility was ruled out.
    Unsolvable {
        /// The rules that stand in the way: without them there is a solution. Empty when the ranges alone contradict each other.
        blocked_by: Vec<Kind>,
        core: Core,
        /// `(package, candidate)` around the loop, when a cycle is all that stands in the way.
        #[serde(skip_serializing_if = "Option::is_none")]
        cycle: Option<Vec<(u32, u32)>>,
    },
    /// The step budget ran out. Says nothing about whether a solution exists.
    Stopped,
    InvalidRequest {
        message: String,
    },
    UnsupportedProtocol,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Answer {
    pub protocol: u32,
    pub solver: &'static str,
    pub steps: u64,
    /// How often PubGrub was started.
    pub solves: u64,
    #[serde(flatten)]
    pub outcome: Outcome,
}
