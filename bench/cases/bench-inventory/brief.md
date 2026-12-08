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

Boundaries: Node.js standard library only; tests with `node --test`.
