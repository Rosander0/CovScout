# covscout report

- Repository: `/golden/repo`
- HEAD commit: `0123456789abcdef0123456789abcdef01234567`
- Language / build: java / maven
- Units analyzed: 12; scored candidates: 8; selected: 5 of top 5

## Pipeline status

| Stage | Status | Reasons |
| --- | --- | --- |
| intake | ok | - |
| coverage | ok | - |
| units | ok | - |
| churn | ok | - |
| rank | degraded | Fallback selection used: 1 stub-ineligible unit(s) selected to fill top 5 |
| stubs | ok | - |

## Coverage run

- Tool: jacoco 0.8.15; strategy used: inject
- JDK: java version "26.0.2"
- Reports: 1
- Attempt 1: inject, outcome ok, 1.5s

## Top coverage gaps

| # | Class | Score | Line coverage | Commits | Kind | Stub |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | `g.U01_IneligTop` | 2.303 | 0.0% (0/20 lines) | 9 | fallback | no stub (not stub-eligible: No stubbable uncovered methods) |
| 2 | `g.U02_EligHigh` | 1.664 | 20.0% (2/10 lines) | 7 | eligible | U02_EligHighCovscoutTest: 1 method(s), 2 more uncovered method(s) have no stub |
| 3 | `g.U06_EligMid` | 0.805 | 50.0% (1/2 lines) | 4 | eligible | no stub (no stubbable methods after filtering) |
| 4 | `g.U05_EligSameFile` | 0.693 | 50.0% (5/10 lines) | 3 | eligible | no stub (no stubbable methods after filtering) |
| 5 | `g.U07_EligLow` | 0.347 | 75.0% (3/4 lines) | 3 | eligible | no stub (no stubbable methods after filtering) |

## Units without coverage data

2 unit(s) could not be scored, so they are not ranked. This is not the same as covered.

| Class | Coverage | Reason |
| --- | --- | --- |
| `g.U11_Unmeasured` | unmeasured | no_executable_code |
| `g.U12_Unknown` | unknown | coverage timed out |

## Candidates skipped during selection

| Class | Score | Reason |
| --- | --- | --- |
| `g.U04_IneligSameFile` | 1.386 | not stub-eligible: Only constructors |
| `g.U03_SameFileDup` | 1.248 | same file as java:src/main/java/g/Shared.java#g.U02_EligHigh |
| `g.U08_IneligExtra` | 0.069 | not stub-eligible: Only synthetic methods |

## Stubs

- Files written: 1; test methods written: 1; uncovered methods without a stub because of the 10-per-class cap: 2
- Test suffix: Test; license header copied: no (none found in repo tests)
- Stubs are scaffolding: each is `@Disabled` and needs a maintainer to write the call and assertions.

## Churn window

- Counted from 2024-01-01T00:00:00.000Z to the HEAD commit (2024-06-01T00:00:00.000Z).
- Limits: last 6 months or 100 commits, whichever is shorter.
- Commits in window: 12; commits in clone: 12
