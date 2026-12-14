# Agent instructions

- `architecture.svg` at the repository root is the map of agents, services and their calls. Update it in the same change whenever a role, model default, A2A call or service is added, removed or rewired. Check it renders: `rsvg-convert architecture.svg -o /tmp/architecture.png`.
- Run `git config core.hooksPath .githooks` once per clone, so a pre-commit hook blocks an `architecture.svg` that does not render.
