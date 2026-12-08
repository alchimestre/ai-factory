# Factory dashboard

One web app that shows a software factory at work: its agents push events to it (model answers, tool calls, messages between agents, code diffs, status changes), and a person watches them live in the browser and tunes the factory's models. The repository already holds the skeleton; build on it, do not replace it.

Rules for every feature:
- Node.js 24, ES modules, `node:http` and the standard library on the server; no server dependencies.
- `server.js` loads every module in `routes/`; a feature adds its own route module (and shared code under `lib/`) instead of editing `server.js`. A route module exports `route(request, response, url)`, which answers and returns true when the request is its own. Read `server.js` and `routes/health.js` first.
- Tests with `node --test` under `test/`. The build (`factory/build`) installs, tests, then bundles the UI.
- JSON bodies carry `Content-Type: application/json`. Errors answer `{"error": "<reason>"}`. Any path no feature defines answers 404.
- State lives in memory, except the tuning, which survives a restart.
- Order: every other feature reads the event store that dashboard-events creates, and each feature is checked on its own branch. Deliver dashboard-events onto integration first, then the other four in parallel on top of it.

## Features

### dashboard-events
Objective: receive events from the agents and serve them back, live.

Interface:
- An event is `{"time": "<ISO 8601>", "source": "<agent pod, e.g. coder-3>", "kind": "llm" | "tool" | "message" | "diff" | "status", "feature": "<name>" (optional), "data": {<object>}}`. `source` is 1 to 100 characters.
- `POST /api/events` with one event or an array of up to 500 events stores them and answers 202 `{"accepted": <count>}`. A body that is not JSON, an empty array, or any invalid event answers 400 and stores none of the batch. A body over 5 MB answers 413.
- The server gives each stored event an `id`: integers from 1, increasing, never reused. It keeps the newest 50,000 events.
- `GET /api/events` answers 200 `{"events": [...]}`, each event with its `id`, in id order. Query parameters, all optional, combine: `source`, `kind` and `feature` keep exact matches; `after=<id>` keeps events with a greater id; `limit` (1 to 1000, default 200) caps the count. With `after`, the first `limit` matches are returned; without it, the newest `limit` matches. An invalid `kind`, `after` or `limit` answers 400.
- `GET /api/stream` is a Server-Sent Events stream: each stored event as `id: <id>` and `data: <event JSON>`. It first replays the events after the `Last-Event-ID` header or the `after` parameter when one is given, then sends each new event as it arrives, with a comment line every 15 seconds to keep the connection open.

Acceptance criteria:
- Posted events come back from `GET /api/events` with ids and filters as described.
- Invalid batches are rejected whole.

### dashboard-agents
Objective: show who is in the factory and who talks to whom, derived from the events.

Interface:
- `GET /api/agents` answers 200 `{"agents": [...]}`, one entry per event source, sorted by source: `{"source", "role", "events", "lastSeen", "feature", "status"}`. `role` is the source without its trailing `-<number>`; `events` counts its events; `lastSeen` is the `time` of its newest event; `feature` is the newest non-empty `feature` among its events, or null; `status` is `data.event` of its newest `status` event, or null.
- A `message` event is one agent writing to another: `data` holds `text` and either `to` (the sender is `source`) or `from` (the receiver is `source`, and the text is the reply).
- `GET /api/conversations` answers 200 `{"conversations": [...]}`, one per pair of agents that exchanged messages: `{"agents": [<the two names, sorted>], "messages": <count>, "lastTime": <time of the newest>}`, newest first.
- `GET /api/conversations?agents=<a>,<b>` answers 200 `{"messages": [...]}`: that pair's messages in id order, each `{"id", "time", "from", "to", "text"}`.

Acceptance criteria:
- Agents, roles, counts and the newest status and feature follow the events posted so far.
- Messages and replies group into conversations between the right two agents.

### dashboard-diffs
Objective: show each coder's code change live.

Interface:
- A `diff` event's `data` is `{"branch": "agents/<pod>/<feature>", "patch": "<unified diff>"}`. The newest diff of a branch replaces its earlier ones.
- `GET /api/diffs` answers 200 `{"diffs": [...]}`, one per branch, newest first: `{"branch", "source", "feature", "time", "files": [{"path", "added", "removed"}]}`. `feature` is the branch's last segment. `added` and `removed` count the `+` and `-` lines of each file, not the `+++` and `---` headers; `path` is the file's new path, or its old path when deleted.
- `GET /api/diffs/<feature>` answers 200 with the newest diff of any branch of that feature: the fields above plus `patch`. An unknown feature answers 404.

Acceptance criteria:
- File lists and line counts match the posted patches.
- A newer diff of the same branch replaces the older one.

### dashboard-tuning
Objective: let a person change the factory's models and its round limit while it runs; agents read the tuning before each task.

Interface:
- The tuning is `{"roles": {<role>: {"model": "<provider>/<model id>[:<thinking>]"}}, "maxRounds": <n>}`. Roles are `orchestrator`, `planner`, `coder`, `reviewer` and `advisor`; thinking is one of `off`, `minimal`, `low`, `medium`, `high`, `xhigh`; the provider and model id are letters, digits, `.`, `_` and `-`. `maxRounds` is an integer from 1 to 10. It starts as `{"roles": {}, "maxRounds": 3}`.
- `GET /api/tuning` answers 200 with the tuning.
- `PUT /api/tuning` with a partial tuning merges it, role by role, and answers 200 with the whole new tuning. `"model": null` removes that role's override. An unknown role, an invalid model or `maxRounds`, or a body that is not a JSON object answers 400 and changes nothing.
- Each accepted change is also stored as an event from source `dashboard`, kind `status`, with `data` `{"event": "tuned", "tuning": <the new tuning>}`.
- When `DATA_DIR` is set, the tuning is saved to `$DATA_DIR/tuning.json` and loaded from it at start.

Acceptance criteria:
- Valid changes merge and are returned by `GET /api/tuning`; invalid ones change nothing.
- A change shows up as a `tuned` event.

### dashboard-ui
Objective: a browser UI over the API above, updating live.

Interface:
- `GET /` answers 200 HTML titled `AI factory` that loads `/app.js` and `/app.css`; both are served from `public/` with JavaScript and CSS content types. Unknown paths outside `/api/` also answer the page.
- The UI is React 19 with the ui-sdk components (`@ui-sdk/react`, already in package.json) and their default styles (`import "@ui-sdk/core/web.css"`), written in `web/main.jsx` and bundled by `npm run build`. The ui-sdk documentation is in `docs/ui-sdk/`: read `llms.txt`, then the page of each component used. There is no root import: `import { Tabs, TabsList, TabsTab, TabsPanel } from "@ui-sdk/react/tabs"`.
- Tabs, built with the ui-sdk Tabs:
  - Agents: one card per agent from `/api/agents`, with role, status, feature and last seen, refreshed every 2 seconds.
  - Feed: events live from `/api/stream`, newest on top, filterable by source and kind with ui-sdk Select. Model answers show their text; tool calls show the tool name and expand to arguments and output.
  - Conversations: the pairs from `/api/conversations`; choosing one shows its messages as a thread.
  - Diffs: the branches from `/api/diffs`; choosing one shows its patch with added lines green and removed lines red, updating when a new diff of it arrives.
  - Tuning: a model field per role and a number field for `maxRounds`, saved with `PUT /api/tuning`; a rejected change shows the error.
- Dark and light follow the system setting.

Acceptance criteria:
- `/`, `/app.js` and `/app.css` are served with the right content types.
- The five tabs work against the API.
