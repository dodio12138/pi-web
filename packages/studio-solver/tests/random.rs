//! Small random problems, compared with trying every possible selection.
//!
//! `STUDIO_SOLVER_SEED` and `STUDIO_SOLVER_CASES` change the run. A failure
//! prints the request, which reproduces it by itself.

use serde_json::{Value, json};

/// mulberry32, as in the TypeScript tests.
struct Random(u32);
impl Random {
    fn next(&mut self) -> u32 {
        self.0 = self.0.wrapping_add(0x6d2b_79f5);
        let mut mixed = (self.0 ^ (self.0 >> 15)).wrapping_mul(1 | self.0);
        mixed = mixed.wrapping_add((mixed ^ (mixed >> 7)).wrapping_mul(61 | mixed)) ^ mixed;
        mixed ^ (mixed >> 14)
    }
    fn below(&mut self, limit: u32) -> u32 {
        ((u64::from(self.next()) * u64::from(limit)) >> 32) as u32
    }
    fn chance(&mut self, percent: u32) -> bool {
        self.below(100) < percent
    }
    fn subset(&mut self, size: u32, percent: u32) -> Vec<u32> {
        (0..size).filter(|_| self.chance(percent)).collect()
    }
}

fn setting(name: &str, default: u32) -> u32 {
    std::env::var(name).map_or(default, |text| text.parse().expect("a number"))
}

struct Edge {
    owner: usize,
    candidates: Vec<u32>,
    target: usize,
    allowed: Vec<u32>,
    or_absent: bool,
    roots: Option<Vec<usize>>,
}

struct Case {
    packages: Vec<u32>,
    roots: Vec<(usize, Vec<u32>)>,
    edges: Vec<Edge>,
    exclusions: Vec<(usize, Vec<u32>, &'static str)>,
    first: Vec<usize>,
    holds: Vec<(usize, u32)>,
}

const KINDS: [&str; 4] = ["cycle", "environment", "policy", "capability"];

fn random_case(random: &mut Random) -> Case {
    let count = 2 + random.below(4);
    let packages: Vec<u32> = (0..count).map(|_| 1 + random.below(3)).collect();
    // Loose and tight problems both matter, so the density varies between cases.
    let (width, edge_count) = (35 + random.below(60), random.below(count * 4));
    let some = |random: &mut Random| random.below(count) as usize;
    let roots: Vec<_> = (0..1 + random.below(3))
        .map(|_| {
            let target = some(random);
            (target, random.subset(packages[target], width.max(60)))
        })
        .collect();
    let edges = (0..edge_count)
        .map(|_| {
            let (owner, target) = (some(random), some(random));
            Edge {
                owner,
                candidates: random.subset(packages[owner], 60),
                target,
                allowed: random.subset(packages[target], width),
                or_absent: random.chance(20),
                roots: random.chance(20).then(|| {
                    random
                        .subset(roots.len() as u32, 50)
                        .into_iter()
                        .map(|root| root as usize)
                        .collect()
                }),
            }
        })
        .collect();
    let exclusions = (0..random.below(3))
        .map(|_| {
            let package = some(random);
            let kind = KINDS[1 + random.below(3) as usize];
            (package, random.subset(packages[package], 40), kind)
        })
        .collect();
    let mut first: Vec<usize> = roots.iter().map(|root| root.0).collect();
    first.sort_unstable();
    first.dedup();
    first.retain(|_| random.chance(25));
    let holds = (0..packages.len())
        .filter(|package| !first.contains(package))
        .filter(|_| random.chance(40))
        .collect::<Vec<_>>()
        .into_iter()
        .map(|package| (package, random.below(packages[package])))
        .collect();
    Case {
        packages,
        roots,
        edges,
        exclusions,
        first,
        holds,
    }
}

fn request(case: &Case) -> Value {
    json!({
        "protocol": 1,
        "maxSteps": 1_000_000, "explainSteps": 1_000_000,
        "packages": case.packages,
        "roots": case.roots.iter().map(|(target, allowed)| json!({ "target": target, "allowed": allowed })).collect::<Vec<_>>(),
        "edges": case.edges.iter().map(|edge| {
            let mut value = json!({
                "owner": edge.owner, "candidates": edge.candidates, "target": edge.target,
                "allowed": edge.allowed, "orAbsent": edge.or_absent,
            });
            if let Some(roots) = &edge.roots {
                value["roots"] = json!(roots);
            }
            value
        }).collect::<Vec<_>>(),
        "exclusions": case.exclusions.iter().map(|(package, candidates, kind)| json!({ "package": package, "candidates": candidates, "kind": kind })).collect::<Vec<_>>(),
        "first": case.first,
        "holds": case.holds.iter().map(|(package, candidate)| json!({ "package": package, "candidate": candidate })).collect::<Vec<_>>(),
    })
}

/// Which constraints of a case count.
struct Rules<'a> {
    roots: &'a [usize],
    edges: &'a [usize],
    exclusions: &'a [usize],
    cycles: bool,
}

type Selection = Vec<Option<u32>>;

/// Every selection that holds exactly what the roots lead to and keeps the rules.
fn solutions(case: &Case, rules: &Rules) -> Vec<Selection> {
    let mut all: Vec<Selection> = vec![Vec::new()];
    for &size in &case.packages {
        all = all
            .into_iter()
            .flat_map(|start| {
                (0..=size).map(move |n| {
                    let mut longer = start.clone();
                    longer.push(n.checked_sub(1));
                    longer
                })
            })
            .collect();
    }
    all.retain(|selection| valid(case, rules, selection));
    all
}

fn active_edges<'a>(
    case: &'a Case,
    rules: &'a Rules,
    selection: &'a Selection,
) -> impl Iterator<Item = &'a Edge> {
    rules
        .edges
        .iter()
        .map(|&id| &case.edges[id])
        .filter(|edge| {
            selection[edge.owner].is_some_and(|chosen| edge.candidates.contains(&chosen))
                && edge
                    .roots
                    .as_ref()
                    .is_none_or(|roots| roots.iter().any(|root| rules.roots.contains(root)))
        })
}

fn valid(case: &Case, rules: &Rules, selection: &Selection) -> bool {
    let within = |package: usize, allowed: &[u32]| {
        selection[package].is_some_and(|chosen| allowed.contains(&chosen))
    };
    if !rules
        .roots
        .iter()
        .all(|&root| within(case.roots[root].0, &case.roots[root].1))
    {
        return false;
    }
    if rules
        .exclusions
        .iter()
        .any(|&id| within(case.exclusions[id].0, &case.exclusions[id].1))
    {
        return false;
    }
    if !active_edges(case, rules, selection).all(|edge| {
        within(edge.target, &edge.allowed) || (edge.or_absent && selection[edge.target].is_none())
    }) {
        return false;
    }
    let count = selection.len();
    let mut leads = vec![vec![false; count]; count];
    for edge in active_edges(case, rules, selection).filter(|edge| !edge.or_absent) {
        leads[edge.owner][edge.target] = true;
    }
    for middle in 0..count {
        for from in 0..count {
            for to in 0..count {
                leads[from][to] |= leads[from][middle] && leads[middle][to];
            }
        }
    }
    let targets: Vec<usize> = rules.roots.iter().map(|&root| case.roots[root].0).collect();
    let needed = |package: usize| {
        targets
            .iter()
            .any(|&target| target == package || leads[target][package])
    };
    (0..count).all(|package| needed(package) == selection[package].is_some())
        && (rules.cycles || (0..count).all(|package| !leads[package][package]))
}

/// The documented order, applied to the list of all solutions.
fn best(case: &Case, rules: &Rules, mut left: Vec<Selection>) -> Selection {
    let keep_best = |left: &mut Vec<Selection>, package: usize| {
        let best = left
            .iter()
            .map(|selection| selection[package].expect("needed"))
            .min();
        left.retain(|selection| selection[package] == best);
    };
    for &package in &case.first {
        keep_best(&mut left, package);
    }
    for &(package, candidate) in &case.holds {
        let kept =
            |selection: &Selection| selection[package].is_none_or(|chosen| chosen == candidate);
        if left.iter().any(kept) {
            left.retain(kept);
        }
    }
    let mut layer: Vec<usize> = case.roots.iter().map(|root| root.0).collect();
    let mut seen: Vec<usize> = Vec::new();
    while !layer.is_empty() {
        layer.sort_unstable();
        layer.dedup();
        for &package in &layer {
            keep_best(&mut left, package);
        }
        seen.extend(&layer);
        layer = active_edges(case, rules, &left[0])
            .filter(|edge| {
                !edge.or_absent && seen.contains(&edge.owner) && !seen.contains(&edge.target)
            })
            .map(|edge| edge.target)
            .collect();
    }
    assert_eq!(left.len(), 1, "the order leaves one solution");
    left.remove(0)
}

fn numbers(value: &Value) -> Vec<usize> {
    value
        .as_array()
        .expect("a list")
        .iter()
        .map(|n| n.as_u64().expect("a number") as usize)
        .collect()
}

fn check(case: &Case, counts: &mut [u32; 5]) {
    let answer = serde_json::to_value(studio_solver::answer(request(case).to_string().as_bytes()))
        .expect("JSON");
    let roots: Vec<usize> = (0..case.roots.len()).collect();
    let edges: Vec<usize> = (0..case.edges.len()).collect();
    let exclusions_without = |relaxed: &[&str]| -> Vec<usize> {
        (0..case.exclusions.len())
            .filter(|&id| !relaxed.contains(&case.exclusions[id].2))
            .collect()
    };
    let strict = exclusions_without(&[]);
    let rules = Rules {
        roots: &roots,
        edges: &edges,
        exclusions: &strict,
        cycles: false,
    };
    let all = solutions(case, &rules);
    if !all.is_empty() {
        counts[0] += 1;
        assert_eq!(answer["status"], "solved", "{answer}");
        assert_eq!(
            answer["selected"],
            json!(best(case, &rules, all)),
            "{answer}"
        );
        return;
    }
    assert_eq!(answer["status"], "unsolvable", "{answer}");
    assert_eq!(answer["core"]["minimal"], true);

    // The smallest set of rules to give up, in the documented order.
    let possible = |relaxed: &[&str]| {
        let exclusions = exclusions_without(relaxed);
        let rules = Rules {
            roots: &roots,
            edges: &edges,
            exclusions: &exclusions,
            cycles: relaxed.contains(&"cycle"),
        };
        !solutions(case, &rules).is_empty()
    };
    let mut subsets: Vec<Vec<usize>> = (1..16)
        .map(|mask| (0..4).filter(|bit| mask >> bit & 1 == 1).collect())
        .collect();
    subsets.sort_by_key(|subset| (subset.len(), subset.clone()));
    let expected = subsets
        .into_iter()
        .map(|subset| {
            subset
                .into_iter()
                .map(|index| KINDS[index])
                .collect::<Vec<_>>()
        })
        .find(|subset| possible(subset))
        .unwrap_or_default();
    assert_eq!(answer["blockedBy"], json!(expected), "{answer}");

    let named = numbers(&answer["core"]["roots"]);
    let without = |list: &[usize], id: usize| -> Vec<usize> {
        list.iter().copied().filter(|&other| other != id).collect()
    };
    if expected == ["cycle"] {
        counts[1] += 1;
        let impossible = |roots: &[usize]| {
            solutions(
                case,
                &Rules {
                    roots,
                    edges: &edges,
                    exclusions: &strict,
                    cycles: false,
                },
            )
            .is_empty()
        };
        assert!(impossible(&named));
        assert!(
            named
                .iter()
                .all(|&root| !impossible(&without(&named, root))),
            "{answer}"
        );
        // The path is a cycle of real dependencies.
        let path: Vec<Vec<usize>> = answer["cycle"]
            .as_array()
            .expect("a path")
            .iter()
            .map(numbers)
            .collect();
        for (index, step) in path.iter().enumerate() {
            let next = &path[(index + 1) % path.len()];
            assert!(
                case.edges.iter().any(|edge| !edge.or_absent
                    && edge.owner == step[0]
                    && edge.candidates.contains(&(step[1] as u32))
                    && edge.target == next[0]
                    && edge.allowed.contains(&(next[1] as u32))
                    && edge.roots.as_ref().is_none_or(|roots| !roots.is_empty())),
                "{answer}"
            );
        }
        return;
    }
    counts[if expected.is_empty() {
        2
    } else if expected.len() == 1 {
        3
    } else {
        4
    }] += 1;
    assert!(answer.get("cycle").is_none());
    // The core is impossible, and nothing in it is spare.
    let (named_edges, named_exclusions) = (
        numbers(&answer["core"]["edges"]),
        numbers(&answer["core"]["exclusions"]),
    );
    let impossible = |roots: &[usize], edges: &[usize], exclusions: &[usize]| {
        solutions(
            case,
            &Rules {
                roots,
                edges,
                exclusions,
                cycles: true,
            },
        )
        .is_empty()
    };
    assert!(
        impossible(&named, &named_edges, &named_exclusions),
        "{answer}"
    );
    for &root in &named {
        // Even with every other constraint of the project still in place.
        let rest = if expected.is_empty() {
            Vec::new()
        } else {
            strict.clone()
        };
        assert!(
            !impossible(&without(&named, root), &edges, &rest),
            "root {root}: {answer}"
        );
    }
    for &edge in &named_edges {
        assert!(
            !impossible(&named, &without(&named_edges, edge), &named_exclusions),
            "edge {edge}: {answer}"
        );
    }
    for &exclusion in &named_exclusions {
        assert!(
            !impossible(&named, &named_edges, &without(&named_exclusions, exclusion)),
            "exclusion {exclusion}: {answer}"
        );
    }
    if !expected.is_empty() {
        assert!(
            named_exclusions
                .iter()
                .any(|&id| expected.contains(&case.exclusions[id].2))
        );
    }
}

#[test]
fn agrees_with_trying_everything() {
    let (seed, cases) = (
        setting("STUDIO_SOLVER_SEED", 20_261_223),
        setting("STUDIO_SOLVER_CASES", 4_000),
    );
    let mut random = Random(seed);
    let mut counts = [0; 5];
    for index in 0..cases {
        let case = random_case(&mut random);
        let run =
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| check(&case, &mut counts)));
        if run.is_err() {
            panic!("seed {seed}, case {index}: {}", request(&case));
        }
    }
    println!(
        "seed {seed}: {cases} cases; solved {}, cycle {}, ranges {}, one rule {}, several rules {}",
        counts[0], counts[1], counts[2], counts[3], counts[4]
    );
    assert!(
        counts.iter().all(|&count| count > cases / 2_000),
        "every outcome occurs: {counts:?}"
    );
}
