## Rust stack

Without `factory/build` and `factory/run`, the sandbox builds with `cargo build --release` and `cargo test --release`, then starts the one binary in `target/release`. Put each feature in its own `src/features/<feature>.rs`, with its tests in a `#[cfg(test)]` module, and never edit a shared file: `build.rs` picks the file up and `src/main.rs` includes it. The mutation step runs cargo-mutants over the changed files except `src/main.rs` and `build.rs`, and fails the build under a 60% score.
