# Feedback page

One HTTP app, one `server.js`, Node.js standard library only; tests with `node --test`. Any path or method not defined here answers 404.

## Features

### feedback-form-{{RUN}}
Objective: visitors leave feedback through a web page.

Interface:
- `GET /` answers 200 with an HTML page titled `Feedback`: a form with a labelled `name` text input, a labelled `message` textarea and a submit button, posting to `/feedback`.
- `POST /feedback` with a form-encoded `name` and `message` answers 200 with an HTML page saying `Thanks, <name>!` (HTML-escaped) and a link back to `/`.
- An empty `message` answers 400 with the form again and the error text `message is required` next to the field.
- The page is usable by keyboard and screen readers, readable on a phone, and has a consistent visual style.
