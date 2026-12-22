import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import {
  buildGradleCoverageArgv,
  buildGradleInitScript,
  buildMavenCoverageArgv,
  buildMavenRepoAgentArgv,
  createJavaCoverageAdapter,
  detectMavenAgentClash,
  extractErrorExcerpt,
  extractLogTail,
  isStackFrameLine,
} from "../../src/adapters/java/coverage.ts";
import type { CoverageAdapter, CoverageRawData } from "../../src/adapters/types.ts";
import { defaultArtifactRegistry, readArtifact, writeArtifact } from "../../src/artifacts/store.ts";
import { JACOCO_VERSION } from "../../src/config/limits.ts";
import type { ProcessRunner, RunOptions, RunResult } from "../../src/process/run.ts";
import { CoverageRawDataSchema, runCoverageStage } from "../../src/stages/coverage.ts";
import type { IntakeData } from "../../src/stages/intake.ts";
import { createStageContext } from "../../src/stages/registry.ts";

function rmTree(path: string): void {
  rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

interface RecordedCall {
  command: string;
  args: readonly string[];
  options: RunOptions;
}

function makeFakeResult(overrides: Partial<RunResult> = {}): RunResult {
  return {
    exitCode: 0,
    signal: null,
    stdout: "",
    stderr: "",
    truncated: false,
    timedOut: false,
    durationMs: 12,
    ...overrides,
  };
}

function writeIntakeFixture(
  workdir: string,
  cloneDir: string,
  overrides: Partial<{
    kind: "maven" | "gradle";
    tool: "wrapper" | "system";
    command: string;
    buildTimeoutMinutes: number;
  }> = {},
): IntakeData {
  const kind = overrides.kind ?? "maven";
  const tool = overrides.tool ?? "system";
  const command = overrides.command ?? (kind === "maven" ? "mvn.cmd" : "gradle.bat");
  const buildTimeoutMinutes = overrides.buildTimeoutMinutes ?? 15;

  const data: IntakeData = {
    repo: {
      input: cloneDir,
      source: "path",
      localPath: cloneDir,
      headCommit: "deadbeef",
      commitCount: 1,
    },
    options: {
      top: 5,
      buildTimeoutMinutes,
      history: false,
    },
    language: "java",
    buildSystem: { kind, tool, command },
  };

  writeArtifact<IntakeData>(workdir, "intake", {
    schemaVersion: 1,
    stage: "intake",
    status: "ok",
    reasons: [],
    data,
  });

  return data;
}

const SAMPLE_JACOCO_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<!DOCTYPE report PUBLIC "-//JACOCO//DTD Report 1.1//EN" "report.dtd">\n<report name="demo"><package name="com/example"/></report>\n';

describe("CoverageRawDataSchema invariants", () => {
  const defaultArgv = buildMavenCoverageArgv("mvn.cmd");
  const defaultLogPath = resolve("logs", "coverage-build-1.log");
  const baseData: CoverageRawData = {
    mode: "jacoco",
    tool: { name: "jacoco", version: JACOCO_VERSION },
    jdk: { versionString: 'java version "26.0.2" 2026-07-21' },
    build: {
      kind: "maven",
      strategy: "inject",
      argv: defaultArgv,
      exitCode: 0,
      timedOut: false,
      durationMs: 100,
      truncated: false,
      logPath: defaultLogPath,
      errorExcerpt: [],
      forkDump: null,
      logTail: ["[INFO] BUILD SUCCESS"],
      attempts: [
        {
          strategy: "inject",
          argv: defaultArgv,
          exitCode: 0,
          timedOut: false,
          durationMs: 100,
          truncated: false,
          logPath: defaultLogPath,
          outcome: "ok",
        },
      ],
    },
    reports: [{ format: "jacoco-xml", path: "target/site/jacoco/jacoco.xml", module: "." }],
    execFiles: ["target/jacoco.exec"],
  };

  it("enforces mode/reports, strategy/attempt consistency, errorExcerpt, and length bounds", () => {
    assert.equal(CoverageRawDataSchema.safeParse(baseData).success, true);
    assert.equal(
      CoverageRawDataSchema.safeParse({
        ...baseData,
        mode: "unavailable",
        reports: [],
        execFiles: [],
        build: {
          ...baseData.build,
          exitCode: 1,
          errorExcerpt: ["[ERROR] Compilation failure"],
          attempts: [
            {
              ...baseData.build.attempts[0]!,
              exitCode: 1,
              outcome: "build-failed",
            },
          ],
        },
      }).success,
      true,
    );

    // mode "jacoco" with empty reports -> invalid
    assert.equal(
      CoverageRawDataSchema.safeParse({ ...baseData, mode: "jacoco", reports: [] }).success,
      false,
    );

    // mode "unavailable" with non-empty reports -> invalid
    assert.equal(
      CoverageRawDataSchema.safeParse({ ...baseData, mode: "unavailable" }).success,
      false,
    );

    // strategy mismatch with final attempt -> invalid
    assert.equal(
      CoverageRawDataSchema.safeParse({
        ...baseData,
        build: { ...baseData.build, strategy: "repo-agent" },
      }).success,
      false,
    );

    // non-empty errorExcerpt when final outcome is ok -> invalid
    assert.equal(
      CoverageRawDataSchema.safeParse({
        ...baseData,
        build: { ...baseData.build, errorExcerpt: ["[ERROR] stray"] },
      }).success,
      false,
    );

    // empty errorExcerpt when final outcome is non-ok -> invalid
    assert.equal(
      CoverageRawDataSchema.safeParse({
        ...baseData,
        mode: "unavailable",
        reports: [],
        build: {
          ...baseData.build,
          exitCode: 1,
          errorExcerpt: [],
          attempts: [{ ...baseData.build.attempts[0]!, exitCode: 1, outcome: "build-failed" }],
        },
      }).success,
      false,
    );

    // >2 attempts -> invalid
    assert.equal(
      CoverageRawDataSchema.safeParse({
        ...baseData,
        build: {
          ...baseData.build,
          attempts: [
            baseData.build.attempts[0]!,
            baseData.build.attempts[0]!,
            baseData.build.attempts[0]!,
          ],
        },
      }).success,
      false,
    );

    // >15 logTail lines -> invalid
    assert.equal(
      CoverageRawDataSchema.safeParse({
        ...baseData,
        build: {
          ...baseData.build,
          logTail: Array.from({ length: 16 }, (_, i) => `line ${i}`),
        },
      }).success,
      false,
    );

    // >20 forkDump lines -> invalid
    assert.equal(
      CoverageRawDataSchema.safeParse({
        ...baseData,
        build: {
          ...baseData.build,
          forkDump: Array.from({ length: 21 }, (_, i) => `dump ${i}`),
        },
      }).success,
      false,
    );
  });
});

describe("Java coverage command builders", () => {
  it("builds exact Maven argv for wrapper and system commands using JACOCO_VERSION without -ntp", () => {
    const sysArgv = buildMavenCoverageArgv("mvn.cmd");
    assert.deepEqual(sysArgv, [
      "mvn.cmd",
      "-B",
      "-Dmaven.test.failure.ignore=true",
      `org.jacoco:jacoco-maven-plugin:${JACOCO_VERSION}:prepare-agent`,
      "test",
      `org.jacoco:jacoco-maven-plugin:${JACOCO_VERSION}:report`,
    ]);
    assert.equal(sysArgv.includes("-ntp"), false);

    const wrapperCmd = resolve("work", "repo", "mvnw.cmd");
    const wrapperArgv = buildMavenCoverageArgv(wrapperCmd);
    assert.deepEqual(wrapperArgv, [
      wrapperCmd,
      "-B",
      "-Dmaven.test.failure.ignore=true",
      `org.jacoco:jacoco-maven-plugin:${JACOCO_VERSION}:prepare-agent`,
      "test",
      `org.jacoco:jacoco-maven-plugin:${JACOCO_VERSION}:report`,
    ]);
  });

  it("builds exact Gradle argv and init script with pinned JACOCO_VERSION and XML enabled outside clone", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "covscout-gradle-unit-"));
    const cloneDir = join(workdir, "repo");
    mkdirSync(cloneDir, { recursive: true });

    try {
      const intake = writeIntakeFixture(workdir, cloneDir, {
        kind: "gradle",
        tool: "wrapper",
        command: resolve(cloneDir, "gradlew.bat"),
      });

      const calls: RecordedCall[] = [];
      const fakeRun: ProcessRunner = async (command, args = [], options = {}) => {
        calls.push({ command, args, options });
        if (command === "java") {
          return makeFakeResult({ stderr: 'openjdk version "21.0.5" 2024-10-15\n' });
        }
        const xmlPath = join(cloneDir, "build", "reports", "jacoco", "test", "jacocoTestReport.xml");
        const execPath = join(cloneDir, "build", "jacoco", "test.exec");
        mkdirSync(dirname(xmlPath), { recursive: true });
        mkdirSync(dirname(execPath), { recursive: true });
        writeFileSync(xmlPath, SAMPLE_JACOCO_XML, "utf8");
        writeFileSync(execPath, "exec-bytes", "utf8");
        return makeFakeResult({ exitCode: 0, stdout: "BUILD SUCCESSFUL\n" });
      };

      const ctx = createStageContext("coverage", workdir, defaultArtifactRegistry);
      const status = await runCoverageStage(ctx, {
        selectAdapter: () => createJavaCoverageAdapter(fakeRun),
      });

      assert.equal(status.status, "ok");
      const buildCall = calls.find((c) => c.command === intake.buildSystem.command);
      assert.ok(buildCall, "expected gradle command to be invoked");

      const expectedInit = resolve(workdir, "jacoco-init.gradle");
      assert.deepEqual(
        [buildCall.command, ...buildCall.args],
        buildGradleCoverageArgv(intake.buildSystem.command, expectedInit),
      );
      assert.equal(buildCall.args.includes("--no-daemon"), true);
      assert.equal(existsSync(expectedInit), true, "init script must be written under <workdir>/");
      assert.equal(
        expectedInit.startsWith(resolve(cloneDir)),
        false,
        "init script must be written outside the clone",
      );

      const script = readFileSync(expectedInit, "utf8");
      assert.equal(script, buildGradleInitScript(JACOCO_VERSION));
      assert.ok(script.includes(JACOCO_VERSION));
      assert.ok(script.includes("apply plugin: 'jacoco'"));
      assert.ok(script.includes("xml.required"));

      const env = readArtifact<CoverageRawData>(workdir, "coverage-raw");
      assert.equal(env.status, "ok");
      assert.equal(env.data.mode, "jacoco");
      assert.deepEqual(env.data.reports, [
        {
          format: "jacoco-xml",
          path: "build/reports/jacoco/test/jacocoTestReport.xml",
          module: ".",
        },
      ]);
      assert.deepEqual(env.data.execFiles, ["build/jacoco/test.exec"]);
    } finally {
      rmTree(workdir);
    }
  });
});

describe("coverage stage preconditions, classifications, and seam", () => {
  it("fails without spawning any process when intake is missing, failed, or clone directory is missing", async () => {
    const cases = ["missing-intake", "failed-intake", "missing-clone"] as const;

    for (const kind of cases) {
      const workdir = mkdtempSync(join(tmpdir(), `covscout-cov-${kind}-`));
      try {
        if (kind === "failed-intake") {
          writeArtifact<IntakeData>(workdir, "intake", {
            schemaVersion: 1,
            stage: "intake",
            status: "failed",
            reasons: ["no supported build system"],
          });
        } else if (kind === "missing-clone") {
          writeIntakeFixture(workdir, join(workdir, "nonexistent-repo"));
        }

        let spawned = 0;
        const fakeRun: ProcessRunner = async () => {
          spawned++;
          return makeFakeResult();
        };

        const ctx = createStageContext("coverage", workdir, defaultArtifactRegistry);
        const res = await runCoverageStage(ctx, {
          selectAdapter: () => createJavaCoverageAdapter(fakeRun),
        });

        assert.equal(res.status, "failed", `case: ${kind}`);
        assert.ok(res.reasons.length > 0, `expected failure reason for ${kind}`);
        assert.equal(spawned, 0, `no process should be spawned for ${kind}`);

        const env = readArtifact<CoverageRawData>(workdir, "coverage-raw");
        assert.equal(env.status, "failed");
        assert.equal(env.data, undefined);
      } finally {
        rmTree(workdir);
      }
    }
  });

  it("classifies non-zero exit (with 15-line logTail), timeout (using intake timeout), no-data argLine, truncation, and unsupported class file", async () => {
    // 1. Non-zero exit with >15 log lines -> degraded + 15-line logTail
    {
      const workdir = mkdtempSync(join(tmpdir(), "covscout-cov-nonzero-"));
      const cloneDir = join(workdir, "repo");
      mkdirSync(cloneDir, { recursive: true });
      try {
        writeIntakeFixture(workdir, cloneDir);
        const lines = Array.from({ length: 60 }, (_, i) => `log line ${i + 1}`).join("\n") + "\n";
        const fakeRun: ProcessRunner = async (cmd) => {
          if (cmd === "java") return makeFakeResult({ stderr: 'java version "26.0.2"\n' });
          return makeFakeResult({ exitCode: 1, stderr: lines });
        };

        const ctx = createStageContext("coverage", workdir, defaultArtifactRegistry);
        const res = await runCoverageStage(ctx, {
          selectAdapter: () => createJavaCoverageAdapter(fakeRun),
        });
        assert.equal(res.status, "degraded");
        assert.ok(res.reasons[0]!.startsWith("build-failed: log line 1"));
        assert.ok(res.reasons.some((r) => /exit code 1/i.test(r)));

        const env = readArtifact<CoverageRawData>(workdir, "coverage-raw");
        assert.equal(env.status, "degraded");
        assert.equal(env.data.mode, "unavailable");
        assert.equal(env.data.build.logTail.length, 15);
        assert.equal(env.data.build.logTail[0], "log line 46");
        assert.equal(env.data.build.logTail[14], "log line 60");
        assert.equal(env.data.build.logPath, resolve(workdir, "logs", "coverage-build-1.log"));
        assert.equal(existsSync(env.data.build.logPath), true);
        assert.equal(existsSync(join(cloneDir, "coverage-build-1.log")), false);
      } finally {
        rmTree(workdir);
      }
    }

    // 2. Timeout derives ms from intake.options.buildTimeoutMinutes (not hardcoded)
    {
      const workdir = mkdtempSync(join(tmpdir(), "covscout-cov-timeout-"));
      const cloneDir = join(workdir, "repo");
      mkdirSync(cloneDir, { recursive: true });
      try {
        writeIntakeFixture(workdir, cloneDir, { buildTimeoutMinutes: 7 });
        let observedTimeoutMs: number | undefined;
        const fakeRun: ProcessRunner = async (cmd, _args, opts) => {
          if (cmd === "java") return makeFakeResult({ stderr: 'java version "21.0.1"\n' });
          observedTimeoutMs = opts?.timeoutMs;
          return makeFakeResult({ exitCode: null, timedOut: true, durationMs: 420_000 });
        };

        const ctx = createStageContext("coverage", workdir, defaultArtifactRegistry);
        const res = await runCoverageStage(ctx, {
          selectAdapter: () => createJavaCoverageAdapter(fakeRun),
        });
        assert.equal(observedTimeoutMs, 7 * 60_000);
        assert.equal(res.status, "degraded");
        assert.ok(res.reasons.some((r) => /timed out/i.test(r)));

        const env = readArtifact<CoverageRawData>(workdir, "coverage-raw");
        assert.equal(env.status, "degraded");
        assert.equal(env.data.mode, "unavailable");
        assert.equal(env.data.build.timedOut, true);
      } finally {
        rmTree(workdir);
      }
    }

    // 3. Build succeeded (exit 0) but produced no exec/XML -> degraded with argLine reason
    {
      const workdir = mkdtempSync(join(tmpdir(), "covscout-cov-nodata-"));
      const cloneDir = join(workdir, "repo");
      mkdirSync(cloneDir, { recursive: true });
      try {
        writeIntakeFixture(workdir, cloneDir);
        const fakeRun: ProcessRunner = async (cmd) => {
          if (cmd === "java") return makeFakeResult({ stderr: 'java version "21.0.1"\n' });
          return makeFakeResult({ exitCode: 0, stdout: "[INFO] BUILD SUCCESS\n" });
        };

        const ctx = createStageContext("coverage", workdir, defaultArtifactRegistry);
        const res = await runCoverageStage(ctx, {
          selectAdapter: () => createJavaCoverageAdapter(fakeRun),
        });
        assert.equal(res.status, "degraded");
        assert.ok(res.reasons.some((r) => /argLine/i.test(r)));

        const env = readArtifact<CoverageRawData>(workdir, "coverage-raw");
        assert.equal(env.status, "degraded");
        assert.equal(env.data.mode, "unavailable");
        assert.deepEqual(env.data.reports, []);
      } finally {
        rmTree(workdir);
      }
    }

    // 4. Output truncated -> degraded even when report exists
    {
      const workdir = mkdtempSync(join(tmpdir(), "covscout-cov-trunc-"));
      const cloneDir = join(workdir, "repo");
      mkdirSync(cloneDir, { recursive: true });
      try {
        writeIntakeFixture(workdir, cloneDir);
        const fakeRun: ProcessRunner = async (cmd) => {
          if (cmd === "java") return makeFakeResult({ stderr: 'java version "21.0.1"\n' });
          const xmlPath = join(cloneDir, "target", "site", "jacoco", "jacoco.xml");
          mkdirSync(dirname(xmlPath), { recursive: true });
          writeFileSync(xmlPath, SAMPLE_JACOCO_XML, "utf8");
          return makeFakeResult({ exitCode: 0, truncated: true, stdout: "tail..." });
        };

        const ctx = createStageContext("coverage", workdir, defaultArtifactRegistry);
        const res = await runCoverageStage(ctx, {
          selectAdapter: () => createJavaCoverageAdapter(fakeRun),
        });
        assert.equal(res.status, "degraded");
        assert.ok(res.reasons.some((r) => /truncated/i.test(r)));

        const env = readArtifact<CoverageRawData>(workdir, "coverage-raw");
        assert.equal(env.status, "degraded");
        assert.equal(env.data.mode, "jacoco");
        assert.equal(env.data.build.truncated, true);
      } finally {
        rmTree(workdir);
      }
    }

    // 5. Unsupported class file major version -> degraded naming both JDK version and JACOCO_VERSION
    {
      const workdir = mkdtempSync(join(tmpdir(), "covscout-cov-classver-"));
      const cloneDir = join(workdir, "repo");
      mkdirSync(cloneDir, { recursive: true });
      try {
        writeIntakeFixture(workdir, cloneDir);
        const jdkLine = 'java version "27.0.1" 2027-01-19';
        const fakeRun: ProcessRunner = async (cmd) => {
          if (cmd === "java") return makeFakeResult({ stderr: `${jdkLine}\n` });
          return makeFakeResult({
            exitCode: 1,
            stderr: "java.lang.IllegalArgumentException: Unsupported class file major version 71\n",
          });
        };

        const ctx = createStageContext("coverage", workdir, defaultArtifactRegistry);
        const res = await runCoverageStage(ctx, {
          selectAdapter: () => createJavaCoverageAdapter(fakeRun),
        });
        assert.equal(res.status, "degraded");
        assert.ok(
          res.reasons.some((r) => r.includes(jdkLine) && r.includes(JACOCO_VERSION)),
          `expected reason naming both JDK "${jdkLine}" and JaCoCo "${JACOCO_VERSION}", got ${JSON.stringify(res.reasons)}`,
        );
      } finally {
        rmTree(workdir);
      }
    }

    // 6. Gradle compileTestGroovy failing with Unsupported class file major version -> names build compiler/plugin, JDK, and JACOCO_VERSION
    {
      const workdir = mkdtempSync(join(tmpdir(), "covscout-cov-groovyver-"));
      const cloneDir = join(workdir, "repo");
      mkdirSync(cloneDir, { recursive: true });
      try {
        writeIntakeFixture(workdir, cloneDir, { kind: "gradle" });
        const jdkLine = 'java version "26.0.2" 2026-07-21';
        const fakeRun: ProcessRunner = async (cmd) => {
          if (cmd === "java") return makeFakeResult({ stderr: `${jdkLine}\n` });
          return makeFakeResult({
            exitCode: 1,
            stderr: [
              "* What went wrong:",
              "Execution failed for task ':mod:compileTestGroovy'.",
              "> General error during conversion: Unsupported class file major version 70",
              "* Try:",
            ].join("\n"),
          });
        };

        const ctx = createStageContext("coverage", workdir, defaultArtifactRegistry);
        const res = await runCoverageStage(ctx, {
          selectAdapter: () => createJavaCoverageAdapter(fakeRun),
        });
        assert.equal(res.status, "degraded");
        assert.match(res.reasons[0]!, /^unsupported-class-file:/);
        assert.match(res.reasons[0]!, /build compiler\/plugin/);
        assert.ok(res.reasons[0]!.includes(jdkLine) && res.reasons[0]!.includes(JACOCO_VERSION));
      } finally {
        rmTree(workdir);
      }
    }
  });

  it("discovers multi-module XML/exec outputs, skips .git/node_modules, and rejects invalid XML", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "covscout-cov-walk-"));
    const cloneDir = join(workdir, "repo");
    mkdirSync(cloneDir, { recursive: true });
    try {
      writeIntakeFixture(workdir, cloneDir);
      const fakeRun: ProcessRunner = async (cmd) => {
        if (cmd === "java") return makeFakeResult({ stderr: 'java version "26.0.2"\n' });
        const write = (rel: string, content: string) => {
          const p = join(cloneDir, rel);
          mkdirSync(dirname(p), { recursive: true });
          writeFileSync(p, content, "utf8");
        };
        write("target/jacoco.exec", "exec");
        write("target/site/jacoco/jacoco.xml", SAMPLE_JACOCO_XML);
        write("sub/mod-a/target/jacoco.exec", "exec");
        write("sub/mod-a/target/site/jacoco/jacoco.xml", SAMPLE_JACOCO_XML);
        write(".git/target/site/jacoco/jacoco.xml", SAMPLE_JACOCO_XML);
        write("node_modules/pkg/target/site/jacoco/jacoco.xml", SAMPLE_JACOCO_XML);
        write("bad-mod/target/site/jacoco/jacoco.xml", "<html>not jacoco</html>");
        return makeFakeResult({ exitCode: 0, stdout: "ok" });
      };

      const ctx = createStageContext("coverage", workdir, defaultArtifactRegistry);
      const res = await runCoverageStage(ctx, {
        selectAdapter: () => createJavaCoverageAdapter(fakeRun),
      });
      // Degraded because bad-mod XML was invalid and ignored.
      assert.equal(res.status, "degraded");
      assert.ok(res.reasons.some((r) => /bad-mod\/target\/site\/jacoco\/jacoco\.xml/.test(r)));

      const env = readArtifact<CoverageRawData>(workdir, "coverage-raw");
      assert.equal(env.status, "degraded");
      assert.equal(env.data.mode, "jacoco");
      assert.deepEqual(env.data.reports, [
        { format: "jacoco-xml", path: "sub/mod-a/target/site/jacoco/jacoco.xml", module: "sub/mod-a" },
        { format: "jacoco-xml", path: "target/site/jacoco/jacoco.xml", module: "." },
      ]);
      assert.deepEqual(env.data.execFiles, ["sub/mod-a/target/jacoco.exec", "target/jacoco.exec"]);
    } finally {
      rmTree(workdir);
    }
  });

  it("static check: src/stages/coverage.ts does not import from src/adapters/java/", () => {
    const source = readFileSync(resolve("src", "stages", "coverage.ts"), "utf8");
    assert.equal(/adapters\/java/.test(source), false, "src/stages/coverage.ts must not import from src/adapters/java/");
  });

  it("seam proof: a fake CoverageAdapter drives the coverage stage and produces a valid artifact", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "covscout-cov-seam-"));
    const cloneDir = join(workdir, "repo");
    mkdirSync(cloneDir, { recursive: true });
    try {
      writeIntakeFixture(workdir, cloneDir);
      let seenLogPath = "";

      const fakeAdapter: CoverageAdapter = {
        language: "java",
        async run(input) {
          seenLogPath = input.logPath;
          return {
            status: "ok",
            reasons: [],
            data: {
              mode: "jacoco",
              tool: { name: "jacoco", version: JACOCO_VERSION },
              jdk: { versionString: "fake-jdk 1" },
              build: {
                kind: "maven",
                strategy: "inject",
                argv: ["fake-mvn", "test"],
                exitCode: 0,
                timedOut: false,
                durationMs: 5,
                truncated: false,
                logPath: input.logPath,
                errorExcerpt: [],
                forkDump: null,
                logTail: ["fake ok"],
                attempts: [
                  {
                    strategy: "inject",
                    argv: ["fake-mvn", "test"],
                    exitCode: 0,
                    timedOut: false,
                    durationMs: 5,
                    truncated: false,
                    logPath: input.logPath,
                    outcome: "ok",
                  },
                ],
              },
              reports: [{ format: "jacoco-xml", path: "target/site/jacoco/jacoco.xml", module: "." }],
              execFiles: ["target/jacoco.exec"],
            },
          };
        },
      };

      const ctx = createStageContext("coverage", workdir, defaultArtifactRegistry);
      const res = await runCoverageStage(ctx, { selectAdapter: () => fakeAdapter });
      assert.equal(res.status, "ok");
      assert.equal(seenLogPath, resolve(workdir, "logs", "coverage-build-1.log"));

      const env = readArtifact<CoverageRawData>(workdir, "coverage-raw");
      assert.equal(env.status, "ok");
      assert.equal(env.data.mode, "jacoco");
      assert.equal(env.data.jdk.versionString, "fake-jdk 1");
    } finally {
      rmTree(workdir);
    }
  });
});

describe("Task 3.1 coverage hardening (agent-clash retry, diagnostics, regressions #26 and #27)", () => {
  it("regression #26: detects agent-clash (both signals and each signal alone) and retries once with repo-agent", async () => {
    const fixtureLog = readFileSync(
      resolve("test", "fixtures", "coverage", "agent-clash-attempt1.log"),
      "utf8",
    );

    const linkageOnly =
      'Exception in thread "main" java.lang.reflect.InvocationTargetException\n' +
      "Caused by: java.lang.LinkageError: loader 'bootstrap' attempted duplicate class definition for java.lang.$JaCoCo. (java.lang.$JaCoCo is in module java.base of loader 'bootstrap')\n";
    const dualAgentsOnly =
      '[ERROR] Command was cmd.exe /X /C ""C:\\Program Files\\Java\\jdk-26.0.2\\bin\\java" ' +
      "-javaagent:C:\\\\Users\\\\Vraj\\\\.m2\\\\repository\\\\org\\\\jacoco\\\\org.jacoco.agent\\\\0.8.16\\\\org.jacoco.agent-0.8.16-runtime.jar=destfile=C:\\\\x\\\\target\\\\jacoco.exec " +
      "-javaagent:C:\\\\Users\\\\Vraj\\\\.m2\\\\repository\\\\org\\\\jacoco\\\\org.jacoco.agent\\\\0.8.15\\\\org.jacoco.agent-0.8.15-runtime.jar=destfile=C:\\\\x\\\\target\\\\jacoco.exec " +
      '-jar C:\\\\x\\\\target\\\\surefire\\\\surefirebooter.jar"\n';

    // Pure function checks (both signals, each alone, and negatives)
    assert.equal(detectMavenAgentClash(fixtureLog), true);
    assert.equal(detectMavenAgentClash(linkageOnly), true);
    assert.equal(detectMavenAgentClash(dualAgentsOnly), true);
    assert.equal(
      detectMavenAgentClash(
        "[ERROR] Command was java -javaagent:/m2/org/jacoco/org.jacoco.agent/0.8.15/org.jacoco.agent-0.8.15-runtime.jar=destfile=a.exec -jar booter.jar\n",
      ),
      false,
    );
    // Two separate single-agent lines (e.g. two modules) must not trigger agent-clash
    assert.equal(
      detectMavenAgentClash(
        "java -javaagent:/m2/org.jacoco.agent/0.8.15/a.jar -jar b.jar\n" +
          "java -javaagent:/m2/org.jacoco.agent/0.8.16/b.jar -jar c.jar\n",
      ),
      false,
    );

    for (const [label, attempt1Output] of [
      ["both-signals", fixtureLog],
      ["linkage-only", linkageOnly],
      ["dual-javaagent-only", dualAgentsOnly],
    ] as const) {
      const workdir = mkdtempSync(join(tmpdir(), `covscout-r26-${label}-`));
      const cloneDir = join(workdir, "repo");
      mkdirSync(cloneDir, { recursive: true });
      try {
        writeIntakeFixture(workdir, cloneDir);
        const buildCalls: RecordedCall[] = [];

        const fakeRun: ProcessRunner = async (command, args = [], options = {}) => {
          if (command === "java") return makeFakeResult({ stderr: 'java version "26.0.2"\n' });
          buildCalls.push({ command, args, options });
          if (buildCalls.length === 1) {
            return makeFakeResult({ exitCode: 1, stdout: attempt1Output });
          }
          const xmlPath = join(cloneDir, "target", "site", "jacoco", "jacoco.xml");
          const execPath = join(cloneDir, "target", "jacoco.exec");
          mkdirSync(dirname(xmlPath), { recursive: true });
          writeFileSync(xmlPath, SAMPLE_JACOCO_XML, "utf8");
          writeFileSync(execPath, "non-empty-exec", "utf8");
          return makeFakeResult({ exitCode: 0, stdout: "[INFO] BUILD SUCCESS\n" });
        };

        const ctx = createStageContext("coverage", workdir, defaultArtifactRegistry);
        const res = await runCoverageStage(ctx, {
          selectAdapter: () => createJavaCoverageAdapter(fakeRun),
        });

        assert.equal(res.status, "ok", `case ${label} should succeed on retry`);
        assert.deepEqual(res.reasons, []);
        assert.equal(buildCalls.length, 2, `case ${label} should invoke Maven twice`);
        assert.deepEqual(
          [buildCalls[1]!.command, ...buildCalls[1]!.args],
          buildMavenRepoAgentArgv("mvn.cmd", JACOCO_VERSION),
        );

        const env = readArtifact<CoverageRawData>(workdir, "coverage-raw");
        assert.equal(env.status, "ok");
        assert.equal(env.data.mode, "jacoco");
        assert.equal(env.data.build.strategy, "repo-agent");
        assert.equal(env.data.build.attempts.length, 2);
        assert.equal(env.data.build.attempts[0]!.strategy, "inject");
        assert.equal(env.data.build.attempts[0]!.outcome, "agent-clash");
        assert.equal(
          env.data.build.attempts[0]!.logPath,
          resolve(workdir, "logs", "coverage-build-1.log"),
        );
        assert.equal(env.data.build.attempts[1]!.strategy, "repo-agent");
        assert.equal(env.data.build.attempts[1]!.outcome, "ok");
        assert.equal(
          env.data.build.attempts[1]!.logPath,
          resolve(workdir, "logs", "coverage-build-2.log"),
        );
        assert.equal(env.data.build.logPath, resolve(workdir, "logs", "coverage-build-2.log"));
        assert.equal(existsSync(resolve(workdir, "logs", "coverage-build-1.log")), true);
        assert.equal(existsSync(resolve(workdir, "logs", "coverage-build-2.log")), true);
        assert.deepEqual(env.data.build.errorExcerpt, []);
      } finally {
        rmTree(workdir);
      }
    }
  });

  it("detection negatives: compile error, unsupported-class-file, timeout, and Gradle do NOT retry", async () => {
    const cases: Array<{
      name: string;
      kind: "maven" | "gradle";
      result: Partial<RunResult>;
      expectedOutcome: CoverageRawData["build"]["attempts"][number]["outcome"];
    }> = [
      {
        name: "compile-error",
        kind: "maven",
        result: {
          exitCode: 1,
          stdout: "[ERROR] COMPILATION ERROR :\n[ERROR] /src/Foo.java:[10,5] cannot find symbol\n",
        },
        expectedOutcome: "build-failed",
      },
      {
        name: "unsupported-class-file",
        kind: "maven",
        result: {
          exitCode: 1,
          stderr:
            "[ERROR] java.lang.IllegalArgumentException: Unsupported class file major version 71\n",
        },
        expectedOutcome: "unsupported-class-file",
      },
      {
        name: "timeout",
        kind: "maven",
        result: { exitCode: null, timedOut: true, durationMs: 60_000 },
        expectedOutcome: "timeout",
      },
      {
        name: "gradle-no-retry",
        kind: "gradle",
        result: {
          exitCode: 1,
          stderr:
            "Caused by: java.lang.LinkageError: duplicate class definition for java.lang.$JaCoCo\n* What went wrong:\nExecution failed for task ':test'.\n",
        },
        expectedOutcome: "build-failed",
      },
    ];

    for (const c of cases) {
      const workdir = mkdtempSync(join(tmpdir(), `covscout-neg-${c.name}-`));
      const cloneDir = join(workdir, "repo");
      mkdirSync(cloneDir, { recursive: true });
      try {
        writeIntakeFixture(workdir, cloneDir, { kind: c.kind });
        let buildSpawns = 0;
        const fakeRun: ProcessRunner = async (cmd) => {
          if (cmd === "java") return makeFakeResult({ stderr: 'java version "26.0.2"\n' });
          buildSpawns++;
          return makeFakeResult(c.result);
        };

        const ctx = createStageContext("coverage", workdir, defaultArtifactRegistry);
        const res = await runCoverageStage(ctx, {
          selectAdapter: () => createJavaCoverageAdapter(fakeRun),
        });
        assert.equal(res.status, "degraded", `case ${c.name}`);
        assert.equal(buildSpawns, 1, `case ${c.name} must not retry`);

        const env = readArtifact<CoverageRawData>(workdir, "coverage-raw");
        assert.equal(env.status, "degraded");
        assert.equal(env.data.build.attempts.length, 1);
        assert.equal(env.data.build.attempts[0]!.outcome, c.expectedOutcome);
        assert.ok(
          res.reasons[0]!.startsWith(`${c.expectedOutcome}: `),
          `first reason should start with classification "${c.expectedOutcome}: ", got "${res.reasons[0]}"`,
        );
      } finally {
        rmTree(workdir);
      }
    }
  });

  it("retries at most once: attempt 2 failing gives degraded, 2 attempts, reasons describing both, no third spawn", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "covscout-retry-once-"));
    const cloneDir = join(workdir, "repo");
    mkdirSync(cloneDir, { recursive: true });
    try {
      writeIntakeFixture(workdir, cloneDir);
      const fixtureLog = readFileSync(
        resolve("test", "fixtures", "coverage", "agent-clash-attempt1.log"),
        "utf8",
      );
      let buildSpawns = 0;
      const fakeRun: ProcessRunner = async (cmd) => {
        if (cmd === "java") return makeFakeResult({ stderr: 'java version "26.0.2"\n' });
        buildSpawns++;
        if (buildSpawns === 1) {
          return makeFakeResult({ exitCode: 1, stdout: fixtureLog });
        }
        return makeFakeResult({
          exitCode: 1,
          stdout: "[ERROR] Failed to execute goal jacoco:report: Execution data missing\n",
        });
      };

      const ctx = createStageContext("coverage", workdir, defaultArtifactRegistry);
      const res = await runCoverageStage(ctx, {
        selectAdapter: () => createJavaCoverageAdapter(fakeRun),
      });

      assert.equal(buildSpawns, 2, "must never spawn a third attempt");
      assert.equal(res.status, "degraded");
      assert.ok(
        res.reasons[0]!.startsWith(
          "build-failed: [ERROR] Failed to execute goal jacoco:report: Execution data missing",
        ),
        `unexpected first reason: ${res.reasons[0]}`,
      );
      assert.ok(
        res.reasons.some((r) => /Attempt 1 \(inject\)/.test(r) && /agent-clash/.test(r)),
        `expected attempt 1 reason, got ${JSON.stringify(res.reasons)}`,
      );

      const env = readArtifact<CoverageRawData>(workdir, "coverage-raw");
      assert.equal(env.status, "degraded");
      assert.equal(env.data.build.strategy, "repo-agent");
      assert.equal(env.data.build.attempts.length, 2);
      assert.equal(env.data.build.attempts[0]!.outcome, "agent-clash");
      assert.equal(env.data.build.attempts[1]!.outcome, "build-failed");
    } finally {
      rmTree(workdir);
    }
  });

  it("before attempt 2, deletes only exec files discovered after attempt 1 and leaves other files untouched", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "covscout-del-exec-"));
    const cloneDir = join(workdir, "repo");
    mkdirSync(cloneDir, { recursive: true });
    try {
      writeIntakeFixture(workdir, cloneDir);
      const keepFile = join(cloneDir, "target", "keep.txt");
      const otherExec = join(cloneDir, "other.exec");
      mkdirSync(dirname(keepFile), { recursive: true });
      writeFileSync(keepFile, "do not delete", "utf8");
      writeFileSync(otherExec, "not a maven target/jacoco.exec", "utf8");

      const attempt1Exec = join(cloneDir, "target", "jacoco.exec");
      const attempt1EmptyExec = join(cloneDir, "mod-a", "target", "jacoco.exec");
      let attempt2ObservedExecDeleted = false;
      let attempt2ObservedEmptyExecDeleted = false;
      let attempt2ObservedOthersKept = false;
      let buildSpawns = 0;

      const fakeRun: ProcessRunner = async (cmd) => {
        if (cmd === "java") return makeFakeResult({ stderr: 'java version "26.0.2"\n' });
        buildSpawns++;
        if (buildSpawns === 1) {
          mkdirSync(dirname(attempt1Exec), { recursive: true });
          mkdirSync(dirname(attempt1EmptyExec), { recursive: true });
          writeFileSync(attempt1Exec, "stale-exec", "utf8");
          writeFileSync(attempt1EmptyExec, "", "utf8");
          return makeFakeResult({
            exitCode: 1,
            stdout:
              "Caused by: java.lang.LinkageError: loader 'bootstrap' attempted duplicate class definition for java.lang.$JaCoCo.\n",
          });
        }
        attempt2ObservedExecDeleted = !existsSync(attempt1Exec);
        attempt2ObservedEmptyExecDeleted = !existsSync(attempt1EmptyExec);
        attempt2ObservedOthersKept = existsSync(keepFile) && existsSync(otherExec);

        const xmlPath = join(cloneDir, "target", "site", "jacoco", "jacoco.xml");
        mkdirSync(dirname(xmlPath), { recursive: true });
        writeFileSync(xmlPath, SAMPLE_JACOCO_XML, "utf8");
        writeFileSync(attempt1Exec, "fresh-exec", "utf8");
        return makeFakeResult({ exitCode: 0, stdout: "[INFO] BUILD SUCCESS\n" });
      };

      const ctx = createStageContext("coverage", workdir, defaultArtifactRegistry);
      const res = await runCoverageStage(ctx, {
        selectAdapter: () => createJavaCoverageAdapter(fakeRun),
      });

      assert.equal(res.status, "ok");
      assert.equal(attempt2ObservedExecDeleted, true);
      assert.equal(attempt2ObservedEmptyExecDeleted, true);
      assert.equal(attempt2ObservedOthersKept, true);
    } finally {
      rmTree(workdir);
    }
  });

  it("regression #27: excludes zero-byte exec files, filters stack frames from errorExcerpt and logTail (max 15)", async () => {
    assert.equal(isStackFrameLine("\tat java.base/java.lang.Thread.run(Thread.java:1583)"), true);
    assert.equal(isStackFrameLine("[ERROR] \tat org.foo.Bar.baz(Bar.java:42)"), true);
    assert.equal(isStackFrameLine("[ERROR]     at org.foo.Bar.baz(Bar.java:42)"), true);
    assert.equal(isStackFrameLine("[ERROR] Compilation failed"), false);

    const workdir = mkdtempSync(join(tmpdir(), "covscout-r27-"));
    const cloneDir = join(workdir, "repo");
    mkdirSync(cloneDir, { recursive: true });
    try {
      writeIntakeFixture(workdir, cloneDir);

      const mavenOutput = [
        "[INFO] Building demo",
        ...Array.from({ length: 20 }, (_, i) => [
          `[ERROR] Real error ${i + 1}`,
          `[ERROR] \tat com.example.StackFrame.method${i + 1}(StackFrame.java:${i + 1})`,
          `\tat java.base/java.lang.reflect.Method.invoke(Method.java:${i + 1})`,
        ]).flat(),
        "[INFO] Summary line 1",
        "\tat org.apache.maven.Main.main(Main.java:1)",
        "[INFO] BUILD FAILURE",
      ].join("\n");

      const fakeRun: ProcessRunner = async (cmd) => {
        if (cmd === "java") return makeFakeResult({ stderr: 'java version "26.0.2"\n' });
        const emptyExec = join(cloneDir, "target", "jacoco.exec");
        const realExec = join(cloneDir, "sub", "target", "jacoco.exec");
        mkdirSync(dirname(emptyExec), { recursive: true });
        mkdirSync(dirname(realExec), { recursive: true });
        writeFileSync(emptyExec, "", "utf8");
        writeFileSync(realExec, "valid-exec-bytes", "utf8");
        return makeFakeResult({ exitCode: 1, stdout: mavenOutput });
      };

      const ctx = createStageContext("coverage", workdir, defaultArtifactRegistry);
      const res = await runCoverageStage(ctx, {
        selectAdapter: () => createJavaCoverageAdapter(fakeRun),
      });

      assert.equal(res.status, "degraded");
      const env = readArtifact<CoverageRawData>(workdir, "coverage-raw");
      assert.equal(env.status, "degraded");

      // Zero-byte target/jacoco.exec excluded; non-empty sub/target/jacoco.exec included.
      assert.deepEqual(env.data.execFiles, ["sub/target/jacoco.exec"]);

      // errorExcerpt has first 15 non-frame [ERROR] lines only.
      assert.equal(env.data.build.errorExcerpt.length, 15);
      assert.equal(env.data.build.errorExcerpt[0], "[ERROR] Real error 1");
      assert.equal(env.data.build.errorExcerpt[14], "[ERROR] Real error 15");
      assert.equal(env.data.build.errorExcerpt.some(isStackFrameLine), false);

      // logTail has at most 15 lines and zero stack frames.
      assert.equal(env.data.build.logTail.length, 15);
      assert.equal(env.data.build.logTail.some(isStackFrameLine), false);
      assert.equal(env.data.build.logTail[env.data.build.logTail.length - 1], "[INFO] BUILD FAILURE");

      // First reason names classification + first error line.
      assert.ok(
        res.reasons[0]!.startsWith("build-failed: [ERROR] Real error 1"),
        `unexpected first reason: ${res.reasons[0]}`,
      );
    } finally {
      rmTree(workdir);
    }
  });

  it("captures forkDump (max 20 lines from newest dump/dumpstream) only when forked VM terminated", async () => {
    // 1. Forked VM terminated + dump files exist -> captures first 20 lines of newest dump
    {
      const workdir = mkdtempSync(join(tmpdir(), "covscout-forkdump-yes-"));
      const cloneDir = join(workdir, "repo");
      mkdirSync(cloneDir, { recursive: true });
      try {
        writeIntakeFixture(workdir, cloneDir);
        const oldDump = join(cloneDir, "target", "surefire-reports", "2026-01-01.dump");
        const newDump = join(
          cloneDir,
          "mod-b",
          "target",
          "surefire-reports",
          "2026-01-02.dumpstream",
        );
        mkdirSync(dirname(oldDump), { recursive: true });
        mkdirSync(dirname(newDump), { recursive: true });
        writeFileSync(oldDump, "old dump line 1\n", "utf8");
        const oldTime = new Date(Date.now() - 60_000);
        utimesSync(oldDump, oldTime, oldTime);
        const newDumpLines = Array.from({ length: 30 }, (_, i) => `new dump line ${i + 1}`).join(
          "\n",
        );
        writeFileSync(newDump, newDumpLines + "\n", "utf8");

        const fakeRun: ProcessRunner = async (cmd) => {
          if (cmd === "java") return makeFakeResult({ stderr: 'java version "26.0.2"\n' });
          return makeFakeResult({
            exitCode: 1,
            stdout:
              "[ERROR] The forked VM terminated without properly saying goodbye. VM crash or System.exit called?\n",
          });
        };

        const ctx = createStageContext("coverage", workdir, defaultArtifactRegistry);
        const res = await runCoverageStage(ctx, {
          selectAdapter: () => createJavaCoverageAdapter(fakeRun),
        });
        assert.equal(res.status, "degraded");
        assert.ok(res.reasons[0]!.startsWith("fork-crash: [ERROR] The forked VM terminated"));

        const env = readArtifact<CoverageRawData>(workdir, "coverage-raw");
        assert.equal(env.status, "degraded");
        assert.equal(env.data.build.attempts[0]!.outcome, "fork-crash");
        assert.ok(env.data.build.forkDump !== null);
        assert.equal(env.data.build.forkDump.length, 20);
        assert.equal(env.data.build.forkDump[0], "new dump line 1");
        assert.equal(env.data.build.forkDump[19], "new dump line 20");
      } finally {
        rmTree(workdir);
      }
    }

    // 2. Output does NOT mention forked VM terminating -> forkDump is null even if dump file exists
    {
      const workdir = mkdtempSync(join(tmpdir(), "covscout-forkdump-no-"));
      const cloneDir = join(workdir, "repo");
      mkdirSync(cloneDir, { recursive: true });
      try {
        writeIntakeFixture(workdir, cloneDir);
        const dump = join(cloneDir, "target", "surefire-reports", "stale.dump");
        mkdirSync(dirname(dump), { recursive: true });
        writeFileSync(dump, "stale dump\n", "utf8");

        const fakeRun: ProcessRunner = async (cmd) => {
          if (cmd === "java") return makeFakeResult({ stderr: 'java version "26.0.2"\n' });
          return makeFakeResult({ exitCode: 1, stdout: "[ERROR] Regular compile failure\n" });
        };

        const ctx = createStageContext("coverage", workdir, defaultArtifactRegistry);
        await runCoverageStage(ctx, {
          selectAdapter: () => createJavaCoverageAdapter(fakeRun),
        });

        const env = readArtifact<CoverageRawData>(workdir, "coverage-raw");
        assert.equal(env.status, "degraded");
        assert.equal(env.data.build.forkDump, null);
      } finally {
        rmTree(workdir);
      }
    }
  });

  it("extracts Gradle errorExcerpt from '* What went wrong:' section and populates first reason", async () => {
    const gradleFailure = [
      "> Task :compileJava FAILED",
      "",
      "FAILURE: Build failed with an exception.",
      "",
      "* What went wrong:",
      "Execution failed for task ':compileJava'.",
      "> Compilation failed; see the compiler error output for details.",
      "    at org.gradle.api.tasks.compile.JavaCompile.performCompilation(JavaCompile.java:100)",
      "",
      "* Try:",
      "> Run with --stacktrace option to get the stack trace.",
      "",
      "BUILD FAILED in 2s",
    ].join("\n");

    assert.deepEqual(extractErrorExcerpt("gradle", gradleFailure), [
      "Execution failed for task ':compileJava'.",
      "> Compilation failed; see the compiler error output for details.",
    ]);
    assert.equal(extractLogTail(gradleFailure).some(isStackFrameLine), false);

    const workdir = mkdtempSync(join(tmpdir(), "covscout-gradle-err-"));
    const cloneDir = join(workdir, "repo");
    mkdirSync(cloneDir, { recursive: true });
    try {
      writeIntakeFixture(workdir, cloneDir, { kind: "gradle" });
      const fakeRun: ProcessRunner = async (cmd) => {
        if (cmd === "java") return makeFakeResult({ stderr: 'openjdk version "21.0.5"\n' });
        return makeFakeResult({ exitCode: 1, stderr: gradleFailure });
      };

      const ctx = createStageContext("coverage", workdir, defaultArtifactRegistry);
      const res = await runCoverageStage(ctx, {
        selectAdapter: () => createJavaCoverageAdapter(fakeRun),
      });
      assert.equal(res.status, "degraded");
      assert.ok(
        res.reasons[0]!.startsWith("build-failed: Execution failed for task ':compileJava'."),
        `unexpected first reason: ${res.reasons[0]}`,
      );

      const env = readArtifact<CoverageRawData>(workdir, "coverage-raw");
      assert.equal(env.status, "degraded");
      assert.deepEqual(env.data.build.errorExcerpt, [
        "Execution failed for task ':compileJava'.",
        "> Compilation failed; see the compiler error output for details.",
      ]);
    } finally {
      rmTree(workdir);
    }
  });

  it("regression #28: shares --build-timeout across attempts (50s/60s skips retry; 20s/60s gives attempt 2 exact 40s timeout)", async () => {
    const fixtureLog = readFileSync(
      resolve("test", "fixtures", "coverage", "agent-clash-attempt1.log"),
      "utf8",
    );

    // Case 1: attempt 1 uses 50s of a 60s budget -> no retry, degraded, reason says budget ran out
    {
      const workdir = mkdtempSync(join(tmpdir(), "covscout-r28-exhausted-"));
      const cloneDir = join(workdir, "repo");
      mkdirSync(cloneDir, { recursive: true });
      try {
        writeIntakeFixture(workdir, cloneDir, { buildTimeoutMinutes: 1 });
        let nowMs = 1_000_000;
        const observedTimeouts: Array<number | undefined> = [];

        const fakeRun: ProcessRunner = async (cmd, _args, opts) => {
          if (cmd === "java") return makeFakeResult({ stderr: 'java version "26.0.2"\n' });
          observedTimeouts.push(opts?.timeoutMs);
          nowMs += 50_000;
          return makeFakeResult({ exitCode: 1, durationMs: 50_000, stdout: fixtureLog });
        };

        const ctx = createStageContext("coverage", workdir, defaultArtifactRegistry);
        const res = await runCoverageStage(ctx, {
          selectAdapter: () => createJavaCoverageAdapter(fakeRun, () => nowMs),
        });

        assert.deepEqual(observedTimeouts, [60_000]);
        assert.equal(res.status, "degraded");
        assert.ok(
          res.reasons[0]!.startsWith("agent-clash: "),
          `expected agent-clash classification first, got ${JSON.stringify(res.reasons)}`,
        );
        assert.ok(
          res.reasons.some((r) => /budget ran out/i.test(r)),
          `expected reason saying budget ran out, got ${JSON.stringify(res.reasons)}`,
        );

        const env = readArtifact<CoverageRawData>(workdir, "coverage-raw");
        assert.equal(env.status, "degraded");
        assert.equal(env.data.mode, "unavailable");
        assert.equal(env.data.build.strategy, "inject");
        assert.equal(env.data.build.attempts.length, 1);
        assert.equal(env.data.build.attempts[0]!.outcome, "agent-clash");
      } finally {
        rmTree(workdir);
      }
    }

    // Case 2: attempt 1 uses 20s of a 60s budget -> attempt 2 receives exact 40_000ms timeout
    {
      const workdir = mkdtempSync(join(tmpdir(), "covscout-r28-remaining-"));
      const cloneDir = join(workdir, "repo");
      mkdirSync(cloneDir, { recursive: true });
      try {
        writeIntakeFixture(workdir, cloneDir, { buildTimeoutMinutes: 1 });
        let nowMs = 2_000_000;
        const observedTimeouts: Array<number | undefined> = [];

        const fakeRun: ProcessRunner = async (cmd, _args, opts) => {
          if (cmd === "java") return makeFakeResult({ stderr: 'java version "26.0.2"\n' });
          observedTimeouts.push(opts?.timeoutMs);
          if (observedTimeouts.length === 1) {
            nowMs += 20_000;
            return makeFakeResult({ exitCode: 1, durationMs: 20_000, stdout: fixtureLog });
          }
          nowMs += 5_000;
          const xmlPath = join(cloneDir, "target", "site", "jacoco", "jacoco.xml");
          const execPath = join(cloneDir, "target", "jacoco.exec");
          mkdirSync(dirname(xmlPath), { recursive: true });
          writeFileSync(xmlPath, SAMPLE_JACOCO_XML, "utf8");
          writeFileSync(execPath, "exec-bytes", "utf8");
          return makeFakeResult({ exitCode: 0, durationMs: 5_000, stdout: "[INFO] BUILD SUCCESS\n" });
        };

        const ctx = createStageContext("coverage", workdir, defaultArtifactRegistry);
        const res = await runCoverageStage(ctx, {
          selectAdapter: () => createJavaCoverageAdapter(fakeRun, () => nowMs),
        });

        assert.deepEqual(observedTimeouts, [60_000, 40_000]);
        assert.equal(res.status, "ok");
        assert.deepEqual(res.reasons, []);

        const env = readArtifact<CoverageRawData>(workdir, "coverage-raw");
        assert.equal(env.status, "ok");
        assert.equal(env.data.build.strategy, "repo-agent");
        assert.equal(env.data.build.attempts.length, 2);
        assert.equal(env.data.build.attempts[0]!.outcome, "agent-clash");
        assert.equal(env.data.build.attempts[1]!.outcome, "ok");
      } finally {
        rmTree(workdir);
      }
    }
  });
});
