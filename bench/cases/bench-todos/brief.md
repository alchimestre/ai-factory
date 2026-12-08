Objective: an HTTP service keeping a to-do list in memory, empty when the server starts.

Interface (all bodies JSON, `Content-Type: application/json`):
- `POST /todos` with `{"title": "<text>"}` creates a to-do and answers 201 `{"id": <n>, "title": "<text>", "done": false}`. Ids are integers starting at 1 and never reused.
- `POST /todos` with a missing, empty or whitespace-only title, or a body that is not valid JSON, answers 400 `{"error": "<reason>"}`.
- `GET /todos` answers 200 with an array of all to-dos in creation order.
- `PATCH /todos/<id>` with `{"done": true|false}` updates that to-do and answers 200 with it; an unknown id answers 404 `{"error": "not found"}`.
- `DELETE /todos/<id>` removes the to-do and answers 204 with no body; an unknown id answers 404.
- Any other path or method answers 404.

Acceptance criteria:
- Created to-dos appear in `GET /todos` with their ids, in order.
- Invalid titles and malformed JSON give 400.
- Patching and deleting work by id; unknown ids give 404.

Boundaries: Node.js standard library only; tests with `node --test`.
