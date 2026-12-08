Objective: an HTTP service that greets visitors by name.

Interface:
- `GET /greet?name=<name>` answers 200 with the plain-text body `Hello, <name>!`.
- `GET /greet` without a `name`, or with an empty one, answers 400 with the plain-text body `name is required`.
- A `name` longer than 20 characters answers 400 with the plain-text body `name is too long`.
- Any other path answers 404.

Acceptance criteria:
- `/greet?name=Ada` gives 200 `Hello, Ada!`.
- Missing and over-long names give 400 with the bodies above.
- Unknown paths give 404.

Boundaries: Node.js standard library only; tests with `node --test`.
