Objective: an HTTP service holding one in-memory counter, starting at 0 when the server starts.

Interface (all bodies JSON, `Content-Type: application/json`):
- `GET /counter` answers 200 `{"value": <n>}`.
- `POST /counter/increment` with no body adds 1 and answers 200 `{"value": <new n>}`.
- `POST /counter/increment` with the body `{"by": <k>}` adds k, where k is an integer from 1 to 100; any other `by` (wrong type, out of range, not an integer) answers 400 `{"error": "<reason>"}` and leaves the counter unchanged.
- `POST /counter/reset` sets the counter to 0 and answers 200 `{"value": 0}`.
- Any other path or method answers 404.

Acceptance criteria:
- Increments and resets change the value returned by `GET /counter`.
- An invalid `by` answers 400 and does not change the counter.

Boundaries: Node.js standard library only; tests with `node --test`.
