//! Reads one JSON request from stdin and writes one JSON answer to stdout.
//! Touches nothing else: no arguments, environment, files, network or clock.

use std::io::{Read, Write};
use std::process::ExitCode;

/// PubGrub's derivation tree is freed recursively, one level per derived fact.
const STACK_BYTES: usize = 1 << 30;

fn run() -> std::io::Result<()> {
    let mut input = Vec::new();
    std::io::stdin().lock().read_to_end(&mut input)?;
    let worker = std::thread::Builder::new().stack_size(STACK_BYTES);
    let answer = worker
        .spawn(move || studio_solver::answer(&input))?
        .join()
        .map_err(|_| std::io::Error::other("the solver panicked"))?;
    let mut output = std::io::stdout().lock();
    serde_json::to_writer(&mut output, &answer)?;
    output.write_all(b"\n")?;
    output.flush()
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("studio-solver: {error}");
            ExitCode::FAILURE
        }
    }
}
