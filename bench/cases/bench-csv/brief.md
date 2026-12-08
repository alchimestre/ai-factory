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

Boundaries: Node.js standard library only; tests with `node --test`. Write the parser yourself.
