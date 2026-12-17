## Go stack

- Without `factory/build` and `factory/run`, the factory runs `go vet` and `go test ./...`, builds the root `main` package and starts it.
- The shared skeleton's entry file is `main.go` in package `main`, listening on 8080, and its build manifest is `go.mod` with a `module` line and a `go` line. `main.go` declares one shared `http.ServeMux`; each feature is its own `<feature>.go` in package `main` that registers its routes in an `init()` function, with its tests in `<feature>_test.go`. So a feature never edits a shared file.
- The mutation step runs gremlins over the changed Go files and fails the build under a 60% test efficacy.
