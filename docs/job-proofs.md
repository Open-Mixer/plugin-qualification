# Job proofs — the round-trip ledger of plugin-qualify

Every operator job this tool has one row here: PROVEN (tier 1) on the real substrate, or still OWED. The columns are the
ones openmixer's job-proofs tool reads, so it reads this file unchanged.
`src/job-proofs-conformance.test.ts` holds it (`pnpm test`): a tier-1 row cites `<file>:<test name>` that exists and
names the run that shows it, the owed set only shrinks, and a proven row cannot be deleted.

- **tier 1**: the job itself, measured on the real substrate (the real daemon and the real worker, the bytes read back).
- **tier 2**: real code on a stand-in (a fake worker, a recorder). Owed.
- **tier 3**: the model talking to itself. Owed.

| job | tier | proof | shadow probe | strongest evidence today |
|---|---|---|---|---|
| qualify, pin, and plugin-hostd loads exactly the pinned binary | 2 — a real plugin-hostd on its protocol sockets, but the worker behind it is plugin-hostd's fake, not a real plugin host | — | measured only | OWED. First row of the quality-gates umbrella (plugin-qualify#295): a job test driving a real hostd with a real worker, per the pins ruling of 12-03. Today `src/pin-refresh.test.ts:182` ("refuses the old pin with -509 and adds the refreshed one") starts the real daemon in strict pin mode over the fake worker: the old pin is refused -509 and the refreshed pin adds. Run: .github/workflows/ci.yml:89 pnpm test. |
| a pin written by the sync holds the files plugin-hostd names | 2 — the real `plugin-hostd --pin-files` over a fixture bundle, the pin store a fake | — | measured only | OWED. `src/hostd-pin-files.test.ts:24` ("hashes exactly the files plugin-hostd names, the presets files included") runs the real `--pin-files` and hashes what it names; no test runs the sync end to end against a real store. Run: .github/workflows/ci.yml:89 pnpm test. |
