# For a coding agent working in this repository

This repository is public. The assistant it builds runs on one person's Mac, and that
person's rules for it are kept outside the repository, in `data/HANDOFF.md` on that Mac. If
that file exists, read it before anything else: it holds their standing decisions, the state
of the work, and what has gone wrong in earlier sessions. Those rules bind every change.

Whether or not it exists:

- **Nothing personal goes into the repository.** No names of real people, no addresses,
  numbers or account details, nothing about what the owner is working on. Examples in code,
  tests and documents are invented. Never copy anything from `data/` into a tracked file.
- Never read or print `.env`, `mcp.json`, `extension/config.json` or anything under `data/`
  that holds a key. Never launch a browser or touch the keychain without the owner saying so.
- What needs the owner's approval, and what must never be built, is in `docs/security.md`.
  Do not loosen an approval rule without the owner asking for that change.

At the start of a session:

- `npm run report` shows the bugs and wishes the owner has logged, and failures the assistant
  logged about itself. `npm run replay` shows moments the owner corrected it.
- `docs/weekly-review.md` is the weekly review routine, if you were asked to run it.

When you change something:

- `npm run typecheck` and `npm test` must pass. Never run two test runs at once.
- One commit per piece of work, pushed to `main`. Add a line under "Unreleased" in
  `CHANGELOG.md`. `docs/releasing.md` says how a release is cut.
- `npm run restart` puts a change into the running assistant. It waits by itself while the
  assistant is busy; never force it.
