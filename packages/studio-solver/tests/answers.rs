//! What comes back for requests that are wrong, stopped early or special.

use serde_json::{Value, json};

fn ask(request: &Value) -> Value {
    ask_text(&request.to_string())
}

fn ask_text(text: &str) -> Value {
    serde_json::to_value(studio_solver::answer(text.as_bytes())).expect("JSON")
}

/// Two roots that need different versions of package 2 unless one of them gives way.
fn conflict() -> Value {
    json!({
        "protocol": 1, "maxSteps": 100_000, "explainSteps": 100_000, "packages": [2, 2, 2],
        "roots": [{ "target": 0, "allowed": [0, 1] }, { "target": 1, "allowed": [0] }],
        "edges": [
            { "owner": 0, "candidates": [0], "target": 2, "allowed": [0], "orAbsent": false },
            { "owner": 0, "candidates": [1], "target": 2, "allowed": [1], "orAbsent": false },
            { "owner": 1, "candidates": [0], "target": 2, "allowed": [1], "orAbsent": false },
        ],
        "exclusions": [], "first": [], "holds": [],
    })
}

#[test]
fn a_better_candidate_gives_way_only_when_it_must() {
    assert_eq!(ask(&conflict())["selected"], json!([1, 0, 1]));
}

#[test]
fn a_request_that_cannot_be_used_is_named_as_such() {
    let changed = |path: &str, value: Value| {
        let mut request = conflict();
        *request.pointer_mut(path).expect("a path in the request") = value;
        request
    };
    let mut extra = conflict();
    extra["surprise"] = json!(1);
    for request in [
        changed("/roots/0/target", json!(3)),
        changed("/roots/0/allowed", json!([2])),
        changed("/edges/0/owner", json!(9)),
        changed("/edges/0/candidates", json!([2])),
        changed("/edges/0/target", json!(3)),
        changed("/edges/0/allowed", json!([7])),
        changed("/first", json!([2])),
        changed("/holds", json!([{ "package": 0, "candidate": 2 }])),
        changed(
            "/exclusions",
            json!([{ "package": 0, "candidates": [0], "kind": "cycle" }]),
        ),
        changed(
            "/exclusions",
            json!([{ "package": 0, "candidates": [0], "kind": "other" }]),
        ),
        changed("/packages", json!([2, 2, -1])),
        changed("/maxSteps", json!("many")),
        extra,
        json!([]),
        json!({}),
    ] {
        assert_eq!(ask(&request)["status"], "invalidRequest", "{request}");
    }
    for text in ["", "{", "null", "{\"protocol\":1}", "\u{0}"] {
        assert_eq!(ask_text(text)["status"], "invalidRequest", "{text}");
    }
    let newer = json!({ "protocol": 2, "somethingNew": true });
    assert_eq!(ask(&newer)["status"], "unsupportedProtocol");
}

#[test]
fn no_budget_turns_into_a_false_answer() {
    let mut unsolvable = conflict();
    unsolvable["roots"][0]["allowed"] = json!([0]);
    for (request, status) in [(conflict(), "solved"), (unsolvable, "unsolvable")] {
        let full = ask(&request);
        assert_eq!(full["status"], status);
        let needed = full["steps"].as_u64().expect("a number");
        let mut stopped = 0;
        for steps in 0..=needed {
            let mut limited = request.clone();
            limited["maxSteps"] = json!(steps);
            limited["explainSteps"] = json!(steps);
            let answer = ask(&limited);
            if answer["status"] == "stopped" {
                stopped += 1;
                assert_eq!(answer["steps"], steps);
                continue;
            }
            assert_eq!(answer["status"], status, "{steps}");
            // Only the explanation may be less than minimal, and it says so.
            if answer["core"] != full["core"] {
                assert_eq!(answer["core"]["minimal"], false, "{steps}");
            }
        }
        assert!(stopped > 5);
    }
}

#[test]
fn nothing_to_install_is_a_solution() {
    let empty = json!({ "protocol": 1, "maxSteps": 100, "explainSteps": 100, "packages": [3], "roots": [], "edges": [], "exclusions": [], "first": [], "holds": [] });
    assert_eq!(ask(&empty)["selected"], json!([null]));
}

#[test]
fn a_long_chain_does_not_overflow() {
    let count = 2_000;
    let edges: Vec<Value> = (1..count)
        .map(|n| json!({ "owner": n - 1, "candidates": [0, 1], "target": n, "allowed": if n == count - 1 { vec![] } else { vec![0, 1] }, "orAbsent": false }))
        .collect();
    let request = json!({ "protocol": 1, "maxSteps": 1_000_000, "explainSteps": 50_000, "packages": vec![2; count], "roots": [{ "target": 0, "allowed": [0, 1] }], "edges": edges, "exclusions": [], "first": [], "holds": [] });
    // As main.rs does it.
    let worker = std::thread::Builder::new().stack_size(1 << 30);
    let answer = worker
        .spawn(move || ask(&request))
        .expect("a thread")
        .join()
        .expect("an answer");
    assert_eq!(answer["status"], "unsolvable");
    assert_eq!(answer["core"]["roots"], json!([0]));
    assert_eq!(
        answer["core"]["minimal"], false,
        "said openly when the budget for explaining runs out"
    );
}
