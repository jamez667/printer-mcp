# printer-mcp

MCP server that lets an AI agent run a Klipper/Moonraker 3D printer (watch, camera, slice via OrcaSlicer, upload/print), with anything that heats, moves or prints behind a `confirm: true` gate.

## Commands

- `npm run mcp` — run the server over stdio
- `npm run http` — run over HTTP (also records one camera frame per layer)
- `npm test` — unit tests (tool guard, multi-part 3MF assembly, filament-swap parsing)
- `node test/smoke.mjs [dir]` — read-only smoke test against a live printer

## Conventions

- No dependencies; plain TypeScript run directly by Node 24+.
- `config.json` (gitignored, local) is copied from `config.example.json`; `PRINTER_MCP_CONFIG` points at an alternate config file.

## Gotchas

- Slicing, orientation and support decisions always go through OrcaSlicer (CLI or GUI) — never write trimesh/matplotlib or other custom mesh-analysis scripts to decide them. See `AGENT_RUNBOOK.md` §5a for the CLI invocation (copy the process JSON before editing a preset; add `"type": "process", "name": "...", "from": "User"` to the top of the copy or Orca refuses it).
- Never close/discard a Fusion document to rebuild a design, even one this agent created and believes is untouched — the user edits designs by hand in the same open Fusion window and there is no autosave to recover from. Open a new document or append to the existing timeline instead, and if the user has had the design open, compare its feature count/timeline against what was last generated before changing anything.
- G-code selecting a tool outside `config.json`'s `allowed_tools` is always refused (the single-head guard).
- `AGENT_RUNBOOK.md` is a worked example runbook (written for a specific Voron 2.4) for an agent driving the printer end-to-end — adapt it rather than following it verbatim for a different machine.

## Specs
- `docs/specs/` describes how the system is meant to work, and why. It is not a ticket list: a reader who has never seen the code should be able to predict the code from the spec.
- One file per subsystem, `NN-slug.md` (next free `NN`). Shape: `# NN — Title`, the status lines, `## Principle` (the one commitment the spec protects), then structure, then consequences. Name the paths/modules it governs.
- Every spec starts, under its title, with:
  ```
  Status: Planned | Partial | Done — what's built; what isn't yet
  Updated: YYYY-MM-DD
  ```
  For `Partial`, name the sections or items not built yet (e.g. `Partial — §1–3 built; §4 sync and §5 export not started`).
- Change the spec in the same commit as the code it governs, and update `Status` and `Updated`. A new subsystem needs a spec. When code and spec disagree, fix one of them; don't leave them apart.
- A spec over 40,000 characters splits into `docs/specs/<name>/NN-<slug>.md`, one file per `##` section, with `<name>.md` kept as an index linking each section. Move the text; don't rewrite it.

## File size
- Source files over 500 lines: consider splitting. Over 1000 lines: split before adding more. Lockfiles, generated and vendored code are exempt.

## Duplication
- Before writing a new function or type, search this repo (and sibling crates/packages) for one that already does the job; reuse or extend it.
- Before committing 40+ added lines, take a distinctive 3-word phrase from each new function/type, search the workspace for it, and merge any duplicate you find instead of shipping both.

## Keeping this file current
- When you're corrected about how this repo works, or hit a non-obvious gotcha, add a terse bullet here (or to the nearest nested AGENTS.md) in the same change.

## Git
- Solo project: commit straight to `main`, no feature branches.
