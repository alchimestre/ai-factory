# Agent instructions

- `architecture.svg` at the repository root is the map of agents, services and their calls. Update it in the same change whenever a role, model default, A2A call or service is added, removed or rewired. Check it renders: `rsvg-convert architecture.svg -o /tmp/architecture.png`.
- `map/AGENTS.md` says what each part of the repository is and what else moves when it changes. Start there to find the code behind a role or service.
- `npm ci` sets `core.hooksPath` to `.githooks`, so a pre-commit hook blocks an `architecture.svg` that does not render.
