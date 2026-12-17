## Zig stack

- Without `factory/build` and `factory/run`, the factory runs `zig build test` and `zig build -Doptimize=ReleaseSafe` with Zig 0.17.1, then starts the one executable in `zig-out/bin`.
- The shared skeleton's entry file is `src/main.zig`, which listens on 8080 with `std.http.Server`. Its build files are `build.zig`, with a `test` step and one installed executable, and `build.zig.zon`.
- The loader: at build time `build.zig` lists `src/features/*.zig` and generates the module that imports them, and `src/main.zig` imports that module.
- Each feature adds only its own `src/features/<feature>.zig`, with its `test` blocks, and never edits a shared file.
