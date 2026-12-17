## Python stack

- Without `factory/build` and `factory/run`, the factory installs `requirements.txt` into a virtual environment, runs `pytest` and starts `app.py`.
- Skeleton: the entry file is `app.py`, using the standard library `http.server` or a pinned framework, listening on 8080. The build manifest is `requirements.txt`, with every line pinned as `name==version`.
- Loader: `app.py` imports every `features/*.py` module except `test_*.py`, so a feature adds its own files without editing a shared file.
- Tests are `test_*.py` files that pytest discovers.
- The mutation step runs mutmut over the changed modules inside package directories and fails the build under a 60% score.
