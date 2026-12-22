---
name: covscout
description: Use CovScout to deterministically find high-churn Java test coverage gaps (Maven/Gradle + JaCoCo) and turn its generated @Disabled JUnit 5 stubs into real passing tests. Trigger when asked to find coverage gaps, prioritize tests by git churn, or fill in CovScout stubs on a Java repository.
---

# CovScout Workflow

CovScout handles deterministic measurement (JaCoCo line coverage + Git churn + ranking + compiling JUnit 5 scaffolding). Your job is to run it, respect its exit codes and artifacts, and implement real test bodies for the generated stubs.

## Prerequisites

- CovScout cloned locally (`COVSCOUT_DIR`, with `npm install` already run)
- Node.js `>= 22.18.0`, Git, JDK, and Maven (`mvn`) or a repo Gradle wrapper (`./gradlew`)

## Steps

### 1. Run CovScout into a fresh workdir

Never pass a workdir that already has a `repo/` directory (intake refuses to overwrite it).

```bash
node "$COVSCOUT_DIR/src/cli.ts" <repo-url-or-path> --workdir <fresh-workdir> --top 5
```

Check the exit code before proceeding:
- `0` (ok): full coverage measured, gaps ranked, stubs written.
- `1` (degraded): read `<workdir>/REPORT.md` to see why (e.g., coverage unavailable, fallback selection, non-Jupiter repo). **Never invent coverage numbers or treat `unknown`/`unmeasured` units as 0% covered.**
- `2` (failed): stop and report the error from stderr.

### 2. Inspect outputs (read-only)

Read `<workdir>/REPORT.md` first. To inspect any stage's validated JSON without re-running anything:

```bash
node "$COVSCOUT_DIR/src/cli.ts" --stage <intake|coverage|units|churn|rank|stubs> --workdir <workdir> --dump
```

### 3. Implement tests from the generated stubs

Stubs live under `<workdir>/stubs/` (mirroring `src/test/java/...`, inheriting repo indentation, test suffix, and license header).

For each stub class you are asked to complete:
1. Open the stub file and its target production class (referenced in the class Javadoc and each `// Target: ...` comment).
2. Read existing tests in the target repo to match assertion library and mocking conventions.
3. For each `@Disabled("covscout stub: implement and verify")` method:
   - Replace `// TODO(covscout): verify expected behavior` with real setup, invocation, and assertions covering the uncovered behavior and edge cases.
   - Remove `@Disabled(...)` once the test is implemented.
   - Skip private/unreachable methods rather than hacking reflection unless the repo already does so; note any skipped methods in your summary.
4. Copy the completed test file into the target repository at its matching `src/test/java/...` path.

### 4. Verify in the target repository

Run the target repository's test command on the new test class (and license check if the repo uses Apache RAT):

```bash
# Maven
mvn -B -Dtest=<StubClassName> test

# Gradle
./gradlew test --tests "*<StubClassName>"
```

Only report a stub as finished after it compiles and passes with real assertions. If a stub uncovers a bug in production code, report the bug instead of silently weakening the assertion.
