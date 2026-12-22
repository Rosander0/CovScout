import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import type { CoverageRawData, StubAdapter } from "../src/adapters/types.ts";
import type { UnitExtractor } from "../src/adapters/types.ts";
import { makeUnitId, type StageName, type StageStatus, type UnitsData } from "../src/artifacts/schemas.ts";
import { defaultArtifactRegistry, writeArtifact } from "../src/artifacts/store.ts";
import { EXIT_CODES, runCli } from "../src/cli.ts";
import { TOOL_PROBE_TIMEOUT_MS } from "../src/config/limits.ts";
import { runProcess } from "../src/process/run.ts";
import { runChurnStage } from "../src/stages/churn.ts";
import { runIntakeStage } from "../src/stages/intake.ts";
import { runRankStage } from "../src/stages/rank.ts";
import { createStageContext, getStageSpec } from "../src/stages/registry.ts";
import { runReportStage } from "../src/stages/report.ts";
import { runStubsStage } from "../src/stages/stubs.ts";
import { runUnitsStage } from "../src/stages/units.ts";

const INTEGRATION_ENABLED = process.env["COVSCOUT_INTEGRATION"] === "1";
const OPTIONS = { top: 5, buildTimeoutMinutes: 10, history: false };

function rmTree(path: string): void {
  rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

async function createGitRepo(files: Record<string, string>, extraCommits = 0): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "covscout-e2e-repo-"));
  const git = async (args: readonly string[]) => {
    const res = await runProcess("git", ["-C", dir, ...args], {
      timeoutMs: TOOL_PROBE_TIMEOUT_MS,
      env: { GIT_TERMINAL_PROMPT: "0" },
    });
    if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  };
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), content, "utf8");
  }
  await git(["init", "-b", "main"]);
  await git(["config", "user.email", "test@example.com"]);
  await git(["config", "user.name", "Test User"]);
  await git(["add", "-A"]);
  await git(["commit", "-m", "initial"]);
  for (let i = 0; i < extraCommits; i++) {
    for (const rel of Object.keys(files).filter((f) => f.endsWith(".java"))) {
      writeFileSync(join(dir, rel), `${files[rel]}// change ${i}\n`, "utf8");
    }
    await git(["commit", "-am", `change ${i}`]);
  }
  return dir;
}

/** Real stages for intake only; every later stage is replaced by a stub returning `status`. */
function onlyIntakeReal(status: "ok" | "degraded") {
  return (stage: StageName) =>
    stage === "intake"
      ? getStageSpec(stage)
      : {
          ...getStageSpec(stage),
          run: async (): Promise<StageStatus> =>
            status === "ok"
              ? { status: "ok", reasons: [] }
              : { status: "degraded", reasons: ["simulated degradation"] },
        };
}

describe("full run: success-path cleanup (regression #4, success half)", () => {
  it("deletes <workdir>/repo after an ok run and after a degraded run, keeps artifacts, prints the report path", async () => {
    const repo = await createGitRepo({ "pom.xml": "<project/>" });
    const wdOk = mkdtempSync(join(tmpdir(), "covscout-e2e-ok-"));
    const wdDegraded = mkdtempSync(join(tmpdir(), "covscout-e2e-deg-"));
    try {
      let out = "";
      const ok = await runCli([repo, "--workdir", wdOk], {
        io: { stdout: (s) => void (out += s), stderr: () => {} },
        getStage: onlyIntakeReal("ok"),
      });
      assert.equal(ok, EXIT_CODES.OK);
      assert.equal(existsSync(join(wdOk, "repo")), false, "clone must be deleted on success");
      assert.equal(existsSync(join(wdOk, "artifacts", "intake.json")), true);
      assert.ok(out.includes(join(wdOk, "REPORT.md")));

      const degraded = await runCli([repo, "--workdir", wdDegraded], {
        io: { stdout: () => {}, stderr: () => {} },
        getStage: onlyIntakeReal("degraded"),
      });
      assert.equal(degraded, EXIT_CODES.DEGRADED);
      assert.equal(existsSync(join(wdDegraded, "repo")), false, "clone must be deleted on a degraded run");
    } finally {
      rmTree(repo);
      rmTree(wdOk);
      rmTree(wdDegraded);
    }
  });

  it("reports a failed success-path cleanup on stderr and downgrades exit 0 to 1", async () => {
    const repo = await createGitRepo({ "pom.xml": "<project/>" });
    const wd = mkdtempSync(join(tmpdir(), "covscout-e2e-clean-"));
    try {
      let err = "";
      const code = await runCli([repo, "--workdir", wd], {
        io: { stdout: () => {}, stderr: (s) => void (err += s) },
        getStage: onlyIntakeReal("ok"),
        removeDir: () => {
          throw new Error("EBUSY: locked");
        },
      });
      assert.equal(code, EXIT_CODES.DEGRADED);
      assert.match(err, /Cleanup error.*EBUSY: locked/);
    } finally {
      rmTree(repo);
      rmTree(wd);
    }
  });
});

describe("seam: a fake adapter drives units -> churn -> rank -> stubs -> report", () => {
  it("produces a report and a stub without any Java adapter code", async () => {
    const repo = await createGitRepo(
      {
        "pom.xml": "<project/>",
        "src/main/java/org/fake/Fake.java": "package org.fake;\nclass Fake {}\n",
        "src/main/java/org/fake/Other.java": "package org.fake;\ninterface Other {}\n",
      },
      2,
    );
    const wd = mkdtempSync(join(tmpdir(), "covscout-e2e-seam-"));
    const ctx = (stage: StageName) =>
      createStageContext(stage, wd, defaultArtifactRegistry, { repoInput: repo, options: OPTIONS });
    try {
      assert.equal((await runIntakeStage(ctx("intake"))).status, "ok");

      writeArtifact<CoverageRawData>(wd, "coverage-raw", {
        schemaVersion: 1,
        stage: "coverage",
        status: "ok",
        reasons: [],
        data: {
          mode: "jacoco",
          tool: { name: "jacoco", version: "0.8.15" },
          jdk: { versionString: null },
          build: {
            kind: "maven",
            strategy: "inject",
            argv: ["mvn", "test"],
            exitCode: 0,
            timedOut: false,
            durationMs: 1,
            truncated: false,
            logPath: "logs/x.log",
            errorExcerpt: [],
            forkDump: null,
            logTail: [],
            attempts: [
              {
                strategy: "inject",
                argv: ["mvn", "test"],
                exitCode: 0,
                timedOut: false,
                durationMs: 1,
                truncated: false,
                logPath: "logs/x.log",
                outcome: "ok",
              },
            ],
          },
          reports: [{ format: "jacoco-xml", path: "target/site/jacoco/jacoco.xml", module: "." }],
          execFiles: ["target/jacoco.exec"],
        },
      });

      const fakeId = makeUnitId("java", "src/main/java/org/fake/Fake.java", "org.fake.Fake");
      const otherId = makeUnitId("java", "src/main/java/org/fake/Other.java", "org.fake.Other");
      const unitsData: UnitsData = {
        units: [
          {
            id: fakeId,
            language: "java",
            kind: "class",
            qualifiedName: "org.fake.Fake",
            sourceFile: "src/main/java/org/fake/Fake.java",
            packageName: "org.fake",
            coverage: { status: "measured", linesCovered: 0, linesTotal: 5, ratio: 0 },
            nestedClasses: [],
            methods: [
              {
                owner: "org/fake/Fake",
                name: "run",
                descriptor: "()V",
                line: 1,
                coverage: { status: "measured", linesCovered: 0, linesTotal: 5, ratio: 0 },
                stubbable: true,
              },
            ],
            stubEligible: true,
            stubEligibleReason: "1 stubbable uncovered method",
          },
          {
            id: otherId,
            language: "java",
            kind: "class",
            qualifiedName: "org.fake.Other",
            sourceFile: "src/main/java/org/fake/Other.java",
            packageName: "org.fake",
            coverage: { status: "unmeasured", reason: "no_executable_code" },
            nestedClasses: [],
            methods: [],
            stubEligible: false,
            stubEligibleReason: "no executable code",
          },
        ],
        excluded: [],
        stats: { classElements: 2, units: 2, folded: 0, excluded: 0 },
      };
      const fakeExtractor: UnitExtractor = {
        language: "java",
        async extract() {
          return { status: "ok", reasons: [], data: unitsData };
        },
      };
      const fakeStubs: StubAdapter = {
        language: "java",
        detectEnvironment: () => ({
          indent: "  ",
          suffix: "Spec",
          licenseHeader: null,
          junit: { jupiterFiles: 1, junit4Files: 0, testngFiles: 0, testFilesScanned: 1 },
        }),
        renderStub: () => ({
          relPath: "fake/FakeSpec.java",
          className: "FakeSpec",
          content: "// fake stub\n",
          testMethodNames: ["run"],
        }),
      };

      assert.equal((await runUnitsStage(ctx("units"), { selectExtractor: () => fakeExtractor })).status, "ok");
      assert.equal((await runChurnStage(ctx("churn"))).status, "ok");
      assert.equal((await runRankStage(ctx("rank"), { onNote: () => {} })).status, "ok");
      assert.equal((await runStubsStage(ctx("stubs"), { selectAdapter: () => fakeStubs })).status, "ok");
      const report = await runReportStage(ctx("report"));
      assert.equal(report.status, "ok", JSON.stringify(report.reasons));

      const md = readFileSync(join(wd, "REPORT.md"), "utf8");
      assert.match(md, /`org\.fake\.Fake`.*FakeSpec: 1 method\(s\)/);
      assert.match(md, /`org\.fake\.Other`.*unmeasured.*no_executable_code/);
      assert.equal(readFileSync(join(wd, "stubs", "fake", "FakeSpec.java"), "utf8"), "// fake stub\n");
    } finally {
      rmTree(repo);
      rmTree(wd);
    }
  });
});

const CALCULATOR_JAVA = `package com.example;

public class Calculator {
    public int add(int a, int b) {
        return a + b;
    }

    public int subtract(int a, int b) {
        return a - b;
    }
}
`;

const CALCULATOR_TEST_JAVA = `package com.example;

import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.assertEquals;

class CalculatorTest {
    @Test
    void addsTwoNumbers() {
        assertEquals(5, new Calculator().add(2, 3));
    }
}
`;

const POM = `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>com.example</groupId>
  <artifactId>covscout-e2e</artifactId>
  <version>1.0.0</version>
  <properties><project.build.sourceEncoding>UTF-8</project.build.sourceEncoding></properties>
  <dependencies>
    <dependency>
      <groupId>org.junit.jupiter</groupId>
      <artifactId>junit-jupiter</artifactId>
      <version>5.11.4</version>
      <scope>test</scope>
    </dependency>
  </dependencies>
  <build>
    <plugins>
      <plugin><groupId>org.apache.maven.plugins</groupId><artifactId>maven-compiler-plugin</artifactId><version>3.14.1</version></plugin>
      <plugin><groupId>org.apache.maven.plugins</groupId><artifactId>maven-surefire-plugin</artifactId><version>3.5.3</version></plugin>
    </plugins>
  </build>
</project>
`;

describe("real Maven end-to-end (COVSCOUT_INTEGRATION=1)", () => {
  it("full run on a small Maven repo: report, stub for the uncovered method, clone deleted", async (t: TestContext) => {
    if (!INTEGRATION_ENABLED) {
      console.log("SKIPPED: real Maven end-to-end (COVSCOUT_INTEGRATION is not set to 1)");
      t.skip("COVSCOUT_INTEGRATION is not set to 1");
      return;
    }
    const repo = await createGitRepo(
      {
        "pom.xml": POM,
        "src/main/java/com/example/Calculator.java": CALCULATOR_JAVA,
        "src/test/java/com/example/CalculatorTest.java": CALCULATOR_TEST_JAVA,
      },
      1,
    );
    const wd = mkdtempSync(join(tmpdir(), "covscout-e2e-real-"));
    try {
      let err = "";
      const code = await runCli([repo, "--workdir", wd, "--top", "3", "--history"], {
        io: { stdout: () => {}, stderr: (s) => void (err += s) },
      });
      assert.ok(code === EXIT_CODES.OK || code === EXIT_CODES.DEGRADED, `exit ${code}: ${err}`);
      const md = readFileSync(join(wd, "REPORT.md"), "utf8");
      assert.match(md, /`com\.example\.Calculator`/);
      assert.equal(existsSync(join(wd, "repo")), false, "clone must be deleted after the run");
      assert.equal(existsSync(join(wd, "stubs", "src", "test", "java", "com", "example", "CalculatorCovscoutTest.java")), true);
      assert.match(readFileSync(join(wd, "HISTORY.md"), "utf8"), /Stubs written: 1 file\(s\), 1 method\(s\)/);
    } finally {
      rmTree(repo);
      rmTree(wd);
    }
  });
});

describe("Task 4.1: unavailable-coverage pipeline (units source-scan -> churn -> rank -> stubs -> report)", () => {
  it("flows source-scanned unknown units through churn, rank, stubs, and report cleanly", async () => {
    const repo = await createGitRepo(
      {
        "pom.xml": "<project/>",
        "src/main/java/org/demo/Alpha.java": "package org.demo;\npublic class Alpha {}\nclass Beta {}\n",
        "src/test/java/org/demo/AlphaTest.java": "package org.demo;\nclass AlphaTest {}\n",
      },
      2,
    );
    const wd = mkdtempSync(join(tmpdir(), "covscout-e2e-fallback-"));
    const ctx = (stage: StageName) =>
      createStageContext(stage, wd, defaultArtifactRegistry, { repoInput: repo, options: OPTIONS });
    try {
      assert.equal((await runIntakeStage(ctx("intake"))).status, "ok");
      writeArtifact<CoverageRawData>(wd, "coverage-raw", {
        schemaVersion: 1,
        stage: "coverage",
        status: "degraded",
        reasons: ["no-data: Build succeeded (exit 0) but produced no JaCoCo XML report"],
        data: {
          mode: "unavailable",
          tool: { name: "jacoco", version: "0.8.15" },
          jdk: { versionString: null },
          build: {
            kind: "maven",
            strategy: "inject",
            argv: ["mvn", "test"],
            exitCode: 0,
            timedOut: false,
            durationMs: 10,
            truncated: false,
            logPath: "logs/coverage-build-1.log",
            errorExcerpt: ["Build succeeded (exit 0) but produced no JaCoCo XML report"],
            forkDump: null,
            logTail: [],
            attempts: [
              {
                strategy: "inject",
                argv: ["mvn", "test"],
                exitCode: 0,
                timedOut: false,
                durationMs: 10,
                truncated: false,
                logPath: "logs/coverage-build-1.log",
                outcome: "no-data",
              },
            ],
          },
          reports: [],
          execFiles: [],
        },
      });

      assert.equal((await runUnitsStage(ctx("units"))).status, "degraded");
      assert.equal((await runChurnStage(ctx("churn"))).status, "ok");
      assert.equal((await runRankStage(ctx("rank"), { onNote: () => {} })).status, "degraded");
      assert.equal((await runStubsStage(ctx("stubs"))).status, "degraded");
      assert.equal((await runReportStage(ctx("report"))).status, "degraded");

      const md = readFileSync(join(wd, "REPORT.md"), "utf8");
      assert.match(md, /Units analyzed: 2; scored candidates: 0; selected: 0/);
      assert.match(md, /\*\*No coverage analysis was possible\.\*\*/);
      assert.match(md, /`org\.demo\.Alpha` \| unknown \|/);
      assert.match(md, /`org\.demo\.Beta` \| unknown \|/);
      assert.equal(md.includes("AlphaTest"), false, "test sources must never appear as units");
    } finally {
      rmTree(repo);
      rmTree(wd);
    }
  });
});
