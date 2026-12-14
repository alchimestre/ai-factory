Add an in-memory todo API.

- `GET /todos` lists the todos as JSON.
- `POST /todos` takes a JSON body `{"title": "<1 to 200 characters>"}`, creates a todo and answers 201 with `{"id", "title", "done": false}`.
- `PATCH /todos/<id>` takes `{"done": true|false}` and updates the todo.
- `DELETE /todos/<id>` removes the todo and answers 204.
- An unknown id answers 404. An invalid body or title answers 400. A body over 16 KB answers 413.

Cover the store with tests.
