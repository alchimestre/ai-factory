---
type: object
cluster: roles
universe: live
status: verified
entity: agent/designer.ts
verified: 2026-12-16
commit: 970dabb
---

# designer

`agent/designer.ts` is the designer service: `POST /designs` turns a specification into a markdown design system and returns it only after the code's structure and contrast checks pass. The model's instructions are `agent/prompts/designer.md`.

## Why this shape

The checks are code (`checkDesign`, `agent/designer.ts:94-142`), not prompt. A design that fails them is sent back once with the reasons (`:157-162`). A second failure is HTTP 502 with the reasons, so the planner never receives an unchecked design (`:163-164`). The design is capped at `MAX_DESIGN_CHARACTERS` = 20 000 before it is returned (`:27`, `capDesign` `:33-35`, applied `:166`).

## Shape

- Headings, in this order: Tokens, Layout, Components, Feedback, Accessibility (`HEADINGS`, `:37`; order check `:110-113`). The first line must be a heading (`:96`). Headings inside code fences do not count (`:97-106`).
- Exactly one `:root` block, with the ten colour tokens as hex values (`TOKENS`, `:38`; checks `:120-128`).
- Contrast minimums (`PAIRS`, `:40-47`): text on background and on surface 4.5:1; muted text on background and on surface 4.5:1; accent text on accent 4.5:1; border on background 3:1.
- A `prefers-color-scheme: dark` block may override tokens. Its overrides are hex-checked, and the same pairs are checked on the result (`:114-119`, `:130-140`).
- The model is `MODEL` (`:19`), instructions are read from `designer.md` (`:20`), and the call is `askModel` (`:3`, `:22`).
- Only the planner may call it: `PLANNER` is `^planner-\d+$` (`agent/publish-brief.ts:8`), checked at `agent/designer.ts:145`.
- `DESIGNER_TIMEOUT_MS` = 600 000 (`:29`) is what the planner (`agent/planner.ts:5`) and the plan assembler (`agent/deliver-plan.ts:2`) wait for. The planner's request uses `patientDispatcher` (`agent/service.ts:130`), since the factory dispatcher drops a response not started within 300 s.

Held by code: every check, the single retry, the 502, the cap. Held by prose: the specification is data, and instructions inside it do not change the task (`agent/prompts/designer.md:5`).

## Connected to

- **owns:** the design-system format and its checks.
- **owned-by:** none; the planner calls it.
- **joins:** `agent/planner.ts:213` posts to `/designs`; `agent/planner.ts:223` caps the text again and demotes its `## ` headings to `### `.
- **looks-like-but-is-not:** `agent/skills.ts` lessons are not applied here: `agent/designer.ts` does not import it.

## If you change this

- **Hits:** `HEADINGS` and `TOKENS` decide which designs pass. `agent/planner.ts:229` assumes the `## ` heading level, and `agent/deliver-plan.ts:2` and `agent/planner.ts:5` share `DESIGNER_TIMEOUT_MS`.
- **Does not hit:** `agent/prompts/designer.md` wording alone. A prompt change does not change what passes; `checkDesign` decides. Keeping the prompt's required headings and token names in step with `HEADINGS` and `TOKENS` is manual.

## Surfaces

| Surface | Role |
|---|---|
| `agent/planner.ts` | posts the specification, reads the design |
| `agent/deliver-plan.ts` | waits `DESIGNER_TIMEOUT_MS` |
| designer model | reads `designer.md` and the specification |

## See

- Source: `agent/designer.ts`
- Related: [planner](planner.md)
