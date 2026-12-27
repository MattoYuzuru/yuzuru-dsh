# `@local/dsh-boost` — Mode 2: Boost (absorbs `verified-ralph`)

3-phase DeepCoder / DeepInvestigator + Break-It Challenger + Verified Delivery for DeepSeek Harness `^0.3.0-rc.1 || ^0.4.0-rc.1`.

## Phases

1. **Phase 1 — Goal & Strategy Formulation:** Classifies tasks into `deep-coder` or read-only `deep-investigator`, captures dirty-baseline Git delta snapshot (or non-Git file manifest), and detects workspace checks.
2. **Phase 2 — Initial Pass + Adversarial Break-It Rounds:** Runs fresh worker -> runs real workspace checks with `CollectedOutput` failure tails -> runs Break-It Challenger (prefers cross-family model when available, writes/runs adversarial probes) -> runs Improvement Worker on `broken` verdicts.
3. **Phase 3 — Final Independent Verification & Delivery:** Verifies requirements, zero workspace pollution, and check pass (with optional `rollbackOnFailure`).

## Commands & Tools

- `/boost <task>` — starts immediately with zero scoping interview
- `/boost status` — shows active and recent runs
- `/boost stop` — aborts active Boost run
- `/boost help` — command help
- `boost_run({ objective, criteria?, mode?, maxRounds?, checks?, rollbackOnFailure? })` — root-session tool (`standard` & `ptc`)

## Verification

```bash
cd plugins/boost
npm run check
npm test
```
