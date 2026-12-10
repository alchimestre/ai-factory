# Data services

Three independent HTTP services. Each feature is its own application. Node.js standard library only; tests with `node --test`.

Layout: each service lives in a directory named after the service (`calc`, `csv`, `inventory`) and never edits another's directory or a root file. Its `index.js` exports `handle(request, response)`, which answers and returns true for paths it owns and returns false otherwise. The seeded root `server.js` mounts every such directory, and the root `test` script, `node --test`, finds every service's tests.

## Features

### calc-{{RUN}}
Objective: an HTTP service that evaluates arithmetic expressions.

Interface (JSON bodies, `Content-Type: application/json`):
- `POST /eval` with the body `{"expr": "<expression>"}` answers 200 `{"value": <number>}`.
- Expressions contain numbers (integers and decimals such as `0.5`), the operators `+ - * /`, parentheses, unary minus (`-3`, `-(2+1)`, `2*-3`) and whitespace anywhere between tokens.
- `*` and `/` bind tighter than `+` and `-`; operators of equal precedence group left to right, so `8/4/2` is 1 and `10-4-3` is 3.
- Division by zero answers 422 `{"error": "division by zero"}`.
- A malformed expression answers 400 `{"error": "<reason>"}`. Malformed means: empty, unbalanced parentheses, a dangling or doubled binary operator, two numbers with no operator between them, or any character or operator not listed above (such as `**`, `%` or letters).
- A body that is not JSON, or has no string `expr`, answers 400 `{"error": "<reason>"}`.
- `GET /eval` answers 405. Any other path answers 404.

Acceptance criteria:
- Precedence, associativity and unary minus give the values above.
- Every malformed input answers 400; division by zero answers 422.

### csv-{{RUN}}
Objective: an HTTP service that converts CSV text to JSON.

Interface:
- `POST /csv` takes a CSV body (`Content-Type: text/csv`) and answers 200 with a JSON array holding one object per data record, keyed by the names in the header record, in input order.
- Parsing follows RFC 4180: fields are separated by commas and records by `\n` or `\r\n`. A field enclosed in double quotes may contain commas, line breaks, and `""` for one literal double quote.
- Every value stays a string exactly as written (`007` stays `"007"`).
- The final line break is optional; it never creates an empty record.
- A body that is empty or holds only the header record answers 200 `[]`.
- A data record whose field count differs from the header's answers 422 `{"error": "row <n> has <m> fields, expected <k>"}`, where `<n>` counts data records from 1.
- An unclosed quoted field, or a header with a repeated name, answers 400 `{"error": "<reason>"}`.
- Any other method on `/csv` answers 405. Any other path answers 404.

Acceptance criteria:
- Quoted commas, quotes and line breaks survive into the JSON values.
- Ragged rows answer 422 naming the row; broken quoting answers 400.

### inventory-{{RUN}}
Objective: an HTTP service that tracks stock and reservations in memory, empty when the server starts.

Interface (JSON bodies, `Content-Type: application/json`):
- `PUT /items/<sku>` with `{"stock": <n>}` creates the item or sets its stock, and answers 200 `{"sku", "stock", "reserved", "available"}`. A sku is 1 to 20 characters from `A`–`Z`, `0`–`9` and `-`; anything else answers 400. `stock` must be an integer of at least 0, else 400. Setting stock below the quantity currently reserved answers 409 and changes nothing.
- `GET /items/<sku>` answers 200 `{"sku", "stock", "reserved", "available"}`, where available is stock minus reserved. An unknown sku answers 404.
- `POST /reservations` with `{"sku": "<sku>", "quantity": <n>}` and an `Idempotency-Key` header reserves stock. quantity must be an integer of at least 1, else 400. A missing `Idempotency-Key` answers 400. An unknown sku answers 404. A quantity above available answers 409 `{"error": "insufficient stock", "available": <n>}`. Otherwise it answers 201 `{"id", "sku", "quantity"}`.
- Reservation ids are `r1`, `r2`, `r3`, … in the order reservations are created; refused requests use no id.
- A repeated `Idempotency-Key` answers exactly what the first request with that key answered (status and body) and changes nothing.
- `DELETE /reservations/<id>` releases the reservation and answers 204 with no body. An unknown or already released id answers 404.
- Errors answer `{"error": "<reason>"}`. Any other path answers 404.

Acceptance criteria:
- Reserved stock is never available twice; releasing makes it available again.
- Retrying with the same Idempotency-Key never reserves twice.

Write every parser yourself: no `eval`, `Function` or other dynamic code execution.
