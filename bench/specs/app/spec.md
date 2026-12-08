# Front desk

One HTTP app, one `server.js`, that grows a feature at a time: each feature adds routes to the same server and keeps the earlier ones working. Node.js standard library only; tests with `node --test`. Any path or method no feature defines answers 404.

## Features

### greet-{{RUN}}
Objective: greet visitors by name.

Interface:
- `GET /greet?name=<name>` answers 200 with the plain-text body `Hello, <name>!`.
- `GET /greet` without a `name`, or with an empty one, answers 400 with the plain-text body `name is required`.
- A `name` longer than 20 characters answers 400 with the plain-text body `name is too long`.

Acceptance criteria:
- `/greet?name=Ada` gives 200 `Hello, Ada!`.
- Missing and over-long names give 400 with the bodies above.
- Unknown paths give 404.

### counter-{{RUN}}
Objective: hold one in-memory counter, starting at 0 when the server starts.

Interface (all bodies JSON, `Content-Type: application/json`):
- `GET /counter` answers 200 `{"value": <n>}`.
- `POST /counter/increment` with no body adds 1 and answers 200 `{"value": <new n>}`.
- `POST /counter/increment` with the body `{"by": <k>}` adds k, where k is an integer from 1 to 100; any other `by` (wrong type, out of range, not an integer) answers 400 `{"error": "<reason>"}` and leaves the counter unchanged.
- `POST /counter/reset` sets the counter to 0 and answers 200 `{"value": 0}`.

Acceptance criteria:
- Increments and resets change the value returned by `GET /counter`.
- An invalid `by` answers 400 and does not change the counter.

### todos-{{RUN}}
Objective: keep a to-do list in memory, empty when the server starts.

Interface (all bodies JSON, `Content-Type: application/json`):
- `POST /todos` with `{"title": "<text>"}` creates a to-do and answers 201 `{"id": <n>, "title": "<text>", "done": false}`. Ids are integers starting at 1 and never reused.
- `POST /todos` with a missing, empty or whitespace-only title, or a body that is not valid JSON, answers 400 `{"error": "<reason>"}`.
- `GET /todos` answers 200 with an array of all to-dos in creation order.
- `PATCH /todos/<id>` with `{"done": true|false}` updates that to-do and answers 200 with it; an unknown id answers 404 `{"error": "not found"}`.
- `DELETE /todos/<id>` removes the to-do and answers 204 with no body; an unknown id answers 404.

Acceptance criteria:
- Created to-dos appear in `GET /todos` with their ids, in order.
- Invalid titles and malformed JSON give 400.
- Patching and deleting work by id; unknown ids give 404.
