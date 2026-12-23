//! Solves one dependency problem over a finite domain.

mod engine;
mod problem;
mod set;
mod solve;
pub mod wire;

use engine::Budget;
use problem::Problem;
use wire::{Answer, Outcome, PROTOCOL, Request};

const SOLVER: &str = concat!(
    "studio-solver/",
    env!("CARGO_PKG_VERSION"),
    " pubgrub/0.4.0"
);

/// Never fails: a request that cannot be used is an answer too.
pub fn answer(input: &[u8]) -> Answer {
    let reply = |outcome, budget: Option<&Budget>| Answer {
        protocol: PROTOCOL,
        solver: SOLVER,
        steps: budget.map_or(0, Budget::used),
        solves: budget.map_or(0, Budget::solves),
        outcome,
    };
    let invalid = |message: String| reply(Outcome::InvalidRequest { message }, None);
    // The version first: a newer request may have fields this build does not know.
    #[derive(serde::Deserialize)]
    struct Version {
        protocol: u32,
    }
    match serde_json::from_slice::<Version>(input) {
        Ok(Version { protocol: PROTOCOL }) => {}
        Ok(_) => return reply(Outcome::UnsupportedProtocol, None),
        Err(error) => return invalid(error.to_string()),
    }
    let request: Request = match serde_json::from_slice(input) {
        Ok(request) => request,
        Err(error) => return invalid(error.to_string()),
    };
    let (steps, explain_steps) = (request.max_steps, request.explain_steps);
    let problem = match Problem::new(request) {
        Ok(problem) => problem,
        Err(message) => return invalid(message),
    };
    let budget = Budget::new(steps);
    let outcome = solve::solve(&problem, &budget, explain_steps);
    reply(outcome, Some(&budget))
}
