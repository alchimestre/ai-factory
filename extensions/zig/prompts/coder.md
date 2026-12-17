## Zig stack

Without `factory/build` and `factory/run`, the factory runs `zig build test` and `zig build -Doptimize=ReleaseSafe` with Zig 0.17.1, then starts the one executable in `zig-out/bin`.
