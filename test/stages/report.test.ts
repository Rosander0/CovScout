import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import type { CoverageRawData, StubsData } from "../../src/adapters/types.ts";
import { defaultArtifactRegistry, writeArtifact } from "../../src/artifacts/store.ts";
import { HISTORY_MAX_ENTRIES } from "../../src/config/limits.ts";
import { runReportStage } from "../../src/stages/report.ts";
import { createStageContext } from "../../src/stages/registry.ts";

const FIX = resolve("test", "fixtures", "rank");
const STUB_PATH = "stubs/src/test/java/g/U02_EligHighCovscoutTest.java";
const U02 = "java:src/main/java/g/Shared.java#g.U02_EligHigh";

function rmTree(p: string): void {
  rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

function coverageData(mode: "jacoco" | "unavailable"): CoverageRawData {
  const ok = mode === "jacoco";
  return {
    mode,
    tool: { name: "jacoco", version: "0.8.15" },
    jdk: { versionString: "java version \"26.0.2\"" },
    build: {
      kind: "maven",
      strategy: "inject",
      argv: ["mvn.cmd", "test"],
      exitCode: ok ? 0 : 1,
      timedOut: false,
      durationMs: 1500,
      truncated: false,
      logPath: "logs/coverage-build-1.log",
      errorExcerpt: ok ? [] : ["[ERROR] boom | pipe"],
      forkDump: null,
      logTail: [],
      attempts: [
        {
          strategy: "inject",
          argv: ["mvn.cmd", "test"],
          exitCode: ok ? 0 : 1,
          timedOut: false,
          durationMs: 1500,
          truncated: false,
          logPath: "logs/coverage-build-1.log",
          outcome: ok ? "ok" : "build-failed",
        },
      ],
    },
    reports: ok ? [{ format: "jacoco-xml", path: "target/site/jacoco/jacoco.xml", module: "." }] : [],
    execFiles: ok ? ["target/jacoco.exec"] : [],
  };
}

function stubsData(): StubsData {
  return {
    stubsDir: "stubs",
    environment: {
      indent: "  ",
      suffix: "Test",
      licenseHeader: null,
      junit: { jupiterFiles: 1, junit4Files: 0, testngFiles: 0, testFilesScanned: 1 },
    },
    written: [
      {
        unitId: U02,
        path: STUB_PATH,
        className: "U02_EligHighCovscoutTest",
        testMethods: ["run"],
        targetMethods: [{ owner: "g/Shared", name: "run", descriptor: "()V" }],
        omittedMethods: 2,
      },
    ],
    skipped: [
      { unitId: "java:src/main/java/g/U06.java#g.U06_EligMid", reason: "no stubbable methods after filtering" },
      { unitId: "java:src/main/java/g/Shared2.java#g.U05_EligSameFile", reason: "no stubbable methods after filtering" },
      { unitId: "java:src/main/java/g/U07.java#g.U07_EligLow", reason: "no stubbable methods after filtering" },
    ],
    stats: { selectedEligible: 4, filesWritten: 1, methodsWritten: 1, omittedMethods: 2 },
  };
}

interface SetupOpts {
  coverage?: "jacoco" | "unavailable";
  stubFileOnDisk?: boolean;
  historyInIntake?: boolean;
}

function setup(workdir: string, opts: SetupOpts = {}): void {
  const art = join(workdir, "artifacts");
  mkdirSync(art, { recursive: true });
  copyFileSync(join(FIX, "golden-intake.json"), join(art, "intake.json"));
  copyFileSync(join(FIX, "golden-units.json"), join(art, "units.json"));
  copyFileSync(join(FIX, "golden-churn.json"), join(art, "churn.json"));
  copyFileSync(join(FIX, "golden-expected-rank.json"), join(art, "rank.json"));
  const mode = opts.coverage ?? "jacoco";
  writeArtifact<CoverageRawData>(workdir, "coverage-raw", {
    schemaVersion: 1,
    stage: "coverage",
    status: mode === "jacoco" ? "ok" : "degraded",
    reasons: mode === "jacoco" ? [] : ["build-failed: [ERROR] boom"],
    data: coverageData(mode),
  });
  writeArtifact<StubsData>(workdir, "stubs", {
    schemaVersion: 1,
    stage: "stubs",
    status: "ok",
    reasons: [],
    data: stubsData(),
  });
  if (opts.stubFileOnDisk !== false) {
    mkdirSync(dirname(join(workdir, STUB_PATH)), { recursive: true });
    writeFileSync(join(workdir, STUB_PATH), "class X {}\n", "utf8");
  }
}

function ctxFor(workdir: string, history = false) {
  return createStageContext("report", workdir, defaultArtifactRegistry, {
    options: { top: 5, buildTimeoutMinutes: 15, history },
  });
}

function withWorkdir(fn: (wd: string) => Promise<void>): () => Promise<void> {
  return async () => {
    const wd = mkdtempSync(join(tmpdir(), "covscout-report-"));
    try {
      await fn(wd);
    } finally {
      rmTree(wd);
    }
  };
}

describe("report stage", () => {
  it(
    "renders gaps in score order, a separate unscored section, fallback gap without stub; deterministic",
    withWorkdir(async (wd) => {
      setup(wd);
      const res = await runReportStage(ctxFor(wd));
      assert.deepEqual(res, { status: "ok", reasons: [] });
      const md = readFileSync(join(wd, "REPORT.md"), "utf8");

      // Selected units appear in rank (score) order, including the fallback at rank 1 (regression #10).
      const order = ["g.U01_IneligTop", "g.U02_EligHigh", "g.U06_EligMid", "g.U05_EligSameFile", "g.U07_EligLow"].map(
        (n) => md.indexOf(`\`${n}\``),
      );
      assert.ok(order.every((i) => i > 0), "all selected classes are listed");
      assert.deepEqual([...order].sort((a, b) => a - b), order);

      // Fallback unit is a visible gap with the reason it has no stub.
      assert.match(md, /g\.U01_IneligTop.*fallback.*no stub \(not stub-eligible/);
      // Stub column for the written unit mentions the omitted methods.
      assert.match(md, /U02_EligHighCovscoutTest: 1 method\(s\), 2 more uncovered method\(s\) have no stub/);

      // Regression #5: unmeasured/unknown units get their own heading and are fully described.
      const sec = md.slice(md.indexOf("## Units without coverage data"));
      assert.match(sec, /g\.U11_Unmeasured.*unmeasured.*no_executable_code/);
      assert.match(sec, /g\.U12_Unknown.*unknown.*coverage timed out/);

      assert.match(md, /Counted from 20\d\d-/);
      await runReportStage(ctxFor(wd));
      assert.equal(readFileSync(join(wd, "REPORT.md"), "utf8"), md, "same inputs, same bytes");
    }),
  );

  it(
    "golden file: fixture artifacts match the reviewed REPORT.md verbatim",
    withWorkdir(async (wd) => {
      setup(wd);
      await runReportStage(ctxFor(wd));
      assert.equal(
        readFileSync(join(wd, "REPORT.md"), "utf8"),
        readFileSync(join("test", "fixtures", "report", "golden-expected-REPORT.md"), "utf8").replace(/\r\n/g, "\n"),
      );
    }),
  );

  it(
    "coverage unavailable: degraded, and the report says plainly that no analysis was possible, with the real error",
    withWorkdir(async (wd) => {
      setup(wd, { coverage: "unavailable" });
      const res = await runReportStage(ctxFor(wd));
      assert.equal(res.status, "degraded");
      assert.match(res.reasons[0]!, /Coverage was unavailable/);
      const md = readFileSync(join(wd, "REPORT.md"), "utf8");
      assert.match(md, /\*\*No coverage analysis was possible\.\*\*/);
      assert.match(md, /\[ERROR\] boom \| pipe/);
    }),
  );

  it(
    "regression #8: stub counts come from files on disk, never from stubs.json alone",
    withWorkdir(async (wd) => {
      setup(wd, { stubFileOnDisk: false });
      const res = await runReportStage(ctxFor(wd, true));
      assert.equal(res.status, "degraded");
      assert.match(res.reasons.join(";"), /lists 1 file\(s\) but only 0 exist/);
      assert.match(readFileSync(join(wd, "REPORT.md"), "utf8"), /FILE MISSING ON DISK/);
      assert.match(readFileSync(join(wd, "HISTORY.md"), "utf8"), /Stubs written: 0 file\(s\), 0 method\(s\)/);
    }),
  );

  it(
    "history: appends only with --history, is capped at HISTORY_MAX_ENTRIES, keeps newest",
    withWorkdir(async (wd) => {
      setup(wd);
      await runReportStage(ctxFor(wd, false));
      assert.equal(existsSync(join(wd, "HISTORY.md")), false, "no history without the flag");

      for (let i = 0; i < HISTORY_MAX_ENTRIES + 3; i++) {
        const now = new Date(Date.UTC(2026, 0, 1, 0, i));
        await runReportStage(ctxFor(wd, true), { now: () => now });
      }
      const text = readFileSync(join(wd, "HISTORY.md"), "utf8");
      const entries = text.split(/^(?=## )/m).filter((e) => e.startsWith("## "));
      assert.equal(entries.length, HISTORY_MAX_ENTRIES);
      assert.ok(text.includes("2026-01-01T00:22:00.000Z"), "newest entry kept");
      assert.equal(text.includes("2026-01-01T00:00:00.000Z"), false, "oldest entries dropped");
      assert.match(text, /Stubs written: 1 file\(s\), 1 method\(s\)/);
    }),
  );

  it(
    "fails naming the artifact when an input is missing or failed; writes no REPORT.md",
    withWorkdir(async (wd) => {
      setup(wd);
      rmSync(join(wd, "artifacts", "churn.json"));
      let res = await runReportStage(ctxFor(wd));
      assert.equal(res.status, "failed");
      assert.match(res.reasons[0]!, /churn/);

      writeFileSync(
        join(wd, "artifacts", "churn.json"),
        JSON.stringify({ schemaVersion: 1, stage: "churn", status: "failed", reasons: ["git exploded"] }),
        "utf8",
      );
      res = await runReportStage(ctxFor(wd));
      assert.equal(res.status, "failed");
      assert.match(res.reasons[0]!, /churn stage failed \(git exploded\)/);
      assert.equal(existsSync(join(wd, "REPORT.md")), false);
    }),
  );

  it("seam: the report stage does not import from src/adapters/java/", () => {
    const src = readFileSync(join("src", "stages", "report.ts"), "utf8");
    assert.equal(/adapters\/java/.test(src), false);
  });

  it(
    "hoists a long shared unscored reason once above the table instead of repeating it on every row",
    withWorkdir(async (wd) => {
      setup(wd, { coverage: "unavailable" });
      const longReason =
        "unsupported-class-file: Execution failed for task ':mod:compileTestGroovy'. (JDK 26.0.2 is newer than a build compiler/plugin supports; JaCoCo 0.8.15)";
      const rankPath = join(wd, "artifacts", "rank.json");
      const rankDoc = JSON.parse(readFileSync(rankPath, "utf8")) as {
        data: { unscored: Array<{ id: string; coverageStatus: string; reason: string }> };
      };
      rankDoc.data.unscored = rankDoc.data.unscored.map((u) => ({
        id: u.id,
        coverageStatus: "unknown",
        reason: longReason,
      }));
      writeFileSync(rankPath, JSON.stringify(rankDoc, null, 2), "utf8");

      await runReportStage(ctxFor(wd));
      const md = readFileSync(join(wd, "REPORT.md"), "utf8");
      const sec = md.slice(md.indexOf("## Units without coverage data"));
      assert.ok(sec.includes(`Shared reason (\`unknown\`): ${longReason}`));
      assert.equal(sec.split(longReason).length - 1, 1, "shared reason must appear only once in the section");
      assert.match(sec, /`g\.U11_Unmeasured` \| unknown \| see above \|/);
      assert.match(sec, /`g\.U12_Unknown` \| unknown \| see above \|/);
    }),
  );
});
