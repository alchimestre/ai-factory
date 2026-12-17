## Rust stack

- Without `factory/build` and `factory/run`, the factory runs `cargo build --release` and `cargo test --release`, then starts the one binary in `target/release`.
- The shared skeleton's entry file is `src/main.rs`, listening on 8080. Its build manifest is `Cargo.toml`, with a `[package]` `name` and exactly one binary.
- The loader is `build.rs`: it writes `$OUT_DIR/features.rs` with one `#[path]` module per `src/features/*.rs` file and a list of their route handlers, which `src/main.rs` includes. Each feature adds its own `src/features/<feature>.rs` with tests in a `#[cfg(test)]` module, and never edits a shared file.
