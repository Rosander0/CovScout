import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import type { StubsData } from "../../src/adapters/types.ts";
import { makeUnitId, type UnitsData } from "../../src/artifacts/schemas.ts";
import { defaultArtifactRegistry, readArtifact, writeArtifact } from "../../src/artifacts/store.ts";
import { GIT_QUICK_TIMEOUT_MS, TOOL_PROBE_TIMEOUT_MS } from "../../src/config/limits.ts";
import { runProcess } from "../../src/process/run.ts";
import type { IntakeData } from "../../src/stages/intake.ts";
import type { RankData } from "../../src/stages/rank.ts";
import { createStageContext } from "../../src/stages/registry.ts";
import { runStubsStage } from "../../src/stages/stubs.ts";

const INTEGRATION_ENABLED = process.env["COVSCOUT_INTEGRATION"] === "1";

function rmTree(path: string): void {
  rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

function skipExplicitly(t: TestContext, label: string, reason: string): void {
  console.log(`SKIPPED: ${label} (${reason})`);
  t.skip(reason);
}

async function isToolInstalled(command: string, args: readonly string[]): Promise<boolean> {
  try {
    const res = await runProcess(command, args, { timeoutMs: TOOL_PROBE_TIMEOUT_MS });
    return !res.timedOut && res.exitCode === 0;
  } catch {
    return false;
  }
}

const POM_XML = `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 http://maven.apache.org/xsd/maven-4.0.0.xsd">
  <modelVersion>4.0.0</modelVersion>
  <groupId>com.example</groupId>
  <artifactId>covscout-stubs-fixture</artifactId>
  <version>1.0.0</version>
  <properties>
    <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
  </properties>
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
      <plugin>
        <groupId>org.apache.maven.plugins</groupId>
        <artifactId>maven-compiler-plugin</artifactId>
        <version>3.14.1</version>
      </plugin>
      <plugin>
        <groupId>org.apache.maven.plugins</groupId>
        <artifactId>maven-surefire-plugin</artifactId>
        <version>3.5.3</version>
      </plugin>
    </plugins>
  </build>
</project>
`;

const CALCULATOR_JAVA = `package com.example;

public class Calculator {
    public int add(int a, int b) {
        return a + b;
    }

    public int multiply(int a, int b) {
        return a * b;
    }
}
`;

const EXISTING_TEST_JAVA = `package com.example;

import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.assertEquals;

class CalculatorTest {
    @Test
    void addsTwoNumbers() {
        assertEquals(5, new Calculator().add(2, 3));
    }
}
`;

describe("stubs stage integration (COVSCOUT_INTEGRATION=1) and gated real smoke", () => {
  it("compiles and runs generated JUnit 5 stubs with real Maven (BUILD SUCCESS, Skipped == methodsWritten)", async (t) => {
    const label = "Maven stubs compile/run integration";
    if (!INTEGRATION_ENABLED) {
      skipExplicitly(t, label, "COVSCOUT_INTEGRATION is not set to 1");
      return;
    }
    const mvnCmd = process.platform === "win32" ? "mvn.cmd" : "mvn";
    if (!(await isToolInstalled(mvnCmd, ["-version"]))) {
      skipExplicitly(t, label, `${mvnCmd} is not installed`);
      return;
    }

    const workdir = mkdtempSync(join(tmpdir(), "covscout-stubs-int-"));
    const cloneDir = join(workdir, "repo");

    try {
      const write = (rel: string, content: string) => {
        const abs = join(cloneDir, rel);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, content, "utf8");
      };
      write("pom.xml", POM_XML);
      write("src/main/java/com/example/Calculator.java", CALCULATOR_JAVA);
      write("src/test/java/com/example/CalculatorTest.java", EXISTING_TEST_JAVA);

      const unitId = makeUnitId(
        "java",
        "src/main/java/com/example/Calculator.java",
        "com.example.Calculator",
      );

      writeArtifact<IntakeData>(workdir, "intake", {
        schemaVersion: 1,
        stage: "intake",
        status: "ok",
        reasons: [],
        data: {
          repo: {
            input: cloneDir,
            source: "path",
            localPath: cloneDir,
            headCommit: "abc123",
            commitCount: 1,
          },
          options: { top: 5, buildTimeoutMinutes: 5, history: false },
          language: "java",
          buildSystem: { kind: "maven", tool: "system", command: mvnCmd },
        },
      });

      writeArtifact<UnitsData>(workdir, "units", {
        schemaVersion: 1,
        stage: "units",
        status: "ok",
        reasons: [],
        data: {
          units: [
            {
              id: unitId,
              language: "java",
              kind: "class",
              qualifiedName: "com.example.Calculator",
              sourceFile: "src/main/java/com/example/Calculator.java",
              packageName: "com.example",
              coverage: { status: "measured", linesCovered: 1, linesTotal: 3, ratio: 1 / 3 },
              nestedClasses: [],
              methods: [
                {
                  owner: "com/example/Calculator",
                  name: "add",
                  descriptor: "(II)I",
                  line: 4,
                  coverage: { status: "measured", linesCovered: 1, linesTotal: 1, ratio: 1 },
                  stubbable: false,
                  notStubbableReason: "fully covered",
                },
                {
                  owner: "com/example/Calculator",
                  name: "multiply",
                  descriptor: "(II)I",
                  line: 8,
                  coverage: { status: "measured", linesCovered: 0, linesTotal: 2, ratio: 0 },
                  stubbable: true,
                },
              ],
              stubEligible: true,
              stubEligibleReason: "1 stubbable method",
            },
          ],
          excluded: [],
          stats: { classElements: 1, units: 1, folded: 0, excluded: 0 },
        },
      });

      writeArtifact<RankData>(workdir, "rank", {
        schemaVersion: 1,
        stage: "rank",
        status: "ok",
        reasons: [],
        data: {
          top: 5,
          selected: [{ id: unitId, rank: 1, score: 0.46209812, kind: "eligible" }],
          ranking: [
            { id: unitId, rank: 1, score: 0.46209812, coverageRatio: 1 / 3, commitCount: 1 },
          ],
          skipped: [],
          unscored: [],
          notes: [],
          stats: {
            units: 1,
            candidates: 1,
            zeroScore: 0,
            unscored: 0,
            selected: 1,
            skipped: 0,
          },
        },
      });

      const ctx = createStageContext("stubs", workdir, defaultArtifactRegistry);
      const res = await runStubsStage(ctx);
      assert.equal(res.status, "ok", `expected ok stubs, got reasons=${JSON.stringify(res.reasons)}`);

      const stubsEnv = readArtifact<StubsData>(workdir, "stubs");
      assert.equal(stubsEnv.status, "ok");
      assert.equal(stubsEnv.data.stats.filesWritten, 1);
      assert.equal(stubsEnv.data.stats.methodsWritten, 1);

      // Copy generated stubs into fixture's src/test/java
      for (const w of stubsEnv.data.written) {
        const relInsideRepo = w.path.replace(/^stubs\//, "");
        const dest = join(cloneDir, relInsideRepo);
        mkdirSync(dirname(dest), { recursive: true });
        copyFileSync(join(workdir, w.path), dest);
      }

      const mvnRes = await runProcess(mvnCmd, ["-B", "test"], {
        cwd: cloneDir,
        timeoutMs: 3 * 60_000,
      });
      assert.equal(
        mvnRes.exitCode,
        0,
        `mvn -B test failed:\n${mvnRes.stdout}\n${mvnRes.stderr}`,
      );
      assert.match(mvnRes.stdout, /BUILD SUCCESS/);

      const skippedMatch = /Skipped:\s*(\d+)/g;
      let lastSkipped = -1;
      let m: RegExpExecArray | null;
      while ((m = skippedMatch.exec(mvnRes.stdout)) !== null) {
        lastSkipped = Number.parseInt(m[1]!, 10);
      }
      assert.equal(
        lastSkipped,
        stubsEnv.data.stats.methodsWritten,
        `expected Maven Skipped count (${lastSkipped}) === methodsWritten (${stubsEnv.data.stats.methodsWritten})`,
      );
    } finally {
      rmTree(workdir);
    }
  });

  it("gated smoke test (COVSCOUT_REAL_WORKDIR): runs stubs without modifying clone and prints stats", async (t) => {
    const realWorkdir = process.env["COVSCOUT_REAL_WORKDIR"];
    if (!realWorkdir) {
      skipExplicitly(t, "real workdir stubs smoke test", "COVSCOUT_REAL_WORKDIR is not set");
      return;
    }

    const intakeEnv = readArtifact<IntakeData>(realWorkdir, "intake");
    assert.notEqual(intakeEnv.status, "failed");
    if (intakeEnv.status === "failed") assert.fail("unreachable");

    const cloneDir = intakeEnv.data.repo.localPath;
    const statusBefore = await runProcess("git", ["-C", cloneDir, "status", "--porcelain"], {
      timeoutMs: GIT_QUICK_TIMEOUT_MS,
      env: { GIT_TERMINAL_PROMPT: "0" },
    });

    const ctx = createStageContext("stubs", realWorkdir, defaultArtifactRegistry);
    const res = await runStubsStage(ctx);
    assert.notEqual(res.status, "failed", `stubs failed: ${JSON.stringify(res.reasons)}`);

    const statusAfter = await runProcess("git", ["-C", cloneDir, "status", "--porcelain"], {
      timeoutMs: GIT_QUICK_TIMEOUT_MS,
      env: { GIT_TERMINAL_PROMPT: "0" },
    });
    assert.equal(statusAfter.stdout, statusBefore.stdout, "stubs stage must never modify the clone");

    const stubsEnv = readArtifact<StubsData>(realWorkdir, "stubs");
    assert.notEqual(stubsEnv.status, "failed");
    if (stubsEnv.status === "failed") assert.fail("unreachable");

    console.log(
      `REAL STUBS SMOKE: status=${stubsEnv.status} filesWritten=${stubsEnv.data.stats.filesWritten} methodsWritten=${stubsEnv.data.stats.methodsWritten} omitted=${stubsEnv.data.stats.omittedMethods}`,
    );
    for (const w of stubsEnv.data.written) {
      console.log(`  - ${w.path} (${w.testMethods.length} methods)`);
    }
  });
});
