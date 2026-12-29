# Repository Guidelines

## Test Hygiene (`companion/test/`)

Tests in `companion/test/` are run on every PR across Linux, Windows, and macOS (`npm test` in `companion/`). Keep the long-term test inventory durable, fast, and focused on real contracts:

- **Test durable invariants, not PR diffs or deleted code.** Never add tests whose purpose is proving a removed feature stays removed (e.g., asserting an old field/persona/log line is absent) or checking off one-off story subtasks. Delete temporary verification checks before merging.
- **Do not lock prompt, guide, UI, or log prose.** Never regex-match exact English/Spanish/German UI sentences, log lines, prompt instructions, or shipped `knowledge-builtin/*` text. Test structural invariants (fencing, cache-prefix ordering, schema validation) against synthetic fixtures, and assert structured error codes (`err.code`, `*Failure().key`, status enums) rather than translated strings.
- **Execute behavior instead of grepping source files.** Avoid `readFileSync` on `src/`, `tts/`, or `ui.html` to assert implementation syntax or refactor details. Only inspect cross-language files when enforcing a genuine wire-protocol or GUID contract that cannot be imported.
- **Avoid hardcoded full inventories.** Do not assert exact sorted lists of every tool name, model slug, UI route, or addon section—check the specific behavior under test so unrelated additions do not break unrelated suites.
- **Test shared drivers once; keep adapters thin.** Put loop-cap, retry, and deduplication invariants on shared helpers (`runToolLoop`, `askWithRetries`) rather than repeating them for every provider.
- **Isolate every test completely.** Use per-test temp directories cleaned up with `t.after()`, never rely on test execution order or shared global state (`env.dataDir`, `process.env`, `sandboxDir()`), never probe or mutate the host PC's WoW install or `PATH`, and prefer injectable clocks or Promise gates over wall-clock `setTimeout` sleeps.
- **Organize by subsystem, not PR history.** Place tests alongside the subsystem they cover (and shared fixtures in `helpers.js` / `addon-harness.js`) rather than creating single-issue files or catch-all `"regressions: ..."` grab-bags.
