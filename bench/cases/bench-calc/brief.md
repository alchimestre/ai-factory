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

Boundaries: Node.js standard library only; tests with `node --test`. Write the parser yourself: no `eval`, `Function` or other dynamic code execution.
