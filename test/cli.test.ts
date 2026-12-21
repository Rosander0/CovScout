import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { z } from "zod";
import { makeUnitId } from "../src/artifacts/schemas.ts";
import {
  ArtifactRegistry,
  defaultArtifactRegistry,
  writeArtifact,
} from "../src/artifacts/store.ts";
import { EXIT_CODES, parseCliArgs, runCli } from "../src/cli.ts";
import { JACOCO_VERSION } from "../src/config/limits.ts";
import { runProcess } from "../src/process/run.ts";
import { getStageSpec } from "../src/stages/registry.ts";

function createCapturedIO() {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: (s: string) => {
        stdout += s;
      },
      stderr: (s: string) => {
        stderr += s;
      },
    },
    getStdout: () => stdout,
    getStderr: () => stderr,
  };
}

describe("CLI argument parsing and execution", () => {
  it("accepts flags in any position around <repo>", () => {
    const expected = {
      repo: "https://example.com/repo.git",
      top: 3,
      buildTimeoutMinutes: 20,
      history: true,
      dump: false,
    };

    assert.deepEqual(
      parseCliArgs(["https://example.com/repo.git", "--top", "3", "--build-timeout", "20", "--history"]),
      expected,
    );
    assert.deepEqual(
      parseCliArgs(["--history", "--top", "3", "https://example.com/repo.git", "--build-timeout=20"]),
      expected,
    );
    assert.deepEqual(
      parseCliArgs(["--build-timeout", "20", "--history", "--top=3", "https://example.com/repo.git"]),
      expected,
    );
  });

  it("exits 64 on every bad-usage case", async () => {
    const badCases: string[][] = [
      [],
      ["repo1", "repo2"],
      ["repo1", "--unknown"],
      ["--stage", "nonexistent", "--workdir", "w"],
      ["--stage", "rank"],
      ["--dump", "repo1"],
      ["repo1", "--top", "0"],
      ["repo1", "--top", "-2"],
      ["repo1", "--top", "1.5"],
      ["repo1", "--top", "abc"],
      ["repo1", "--top"],
      ["repo1", "--build-timeout", "0"],
      ["repo1", "--build-timeout", "-5"],
      ["repo1", "--build-timeout", "nope"],
      ["repo1", "--build-timeout"],
      ["repo1", "--history=true"],
      ["--stage", "rank", "--workdir", "w", "--dump=true"],
      ["--stage", "--workdir", "w"],
      ["--stage", "rank", "--workdir"],
    ];

    for (const argv of badCases) {
      const cap = createCapturedIO();
      const code = await runCli(argv, { io: cap.io });
      assert.equal(code, EXIT_CODES.USAGE, `expected exit 64 for argv=${JSON.stringify(argv)}`);
      assert.ok(cap.getStderr().length > 0, `expected usage error message for argv=${JSON.stringify(argv)}`);
    }
  });

  it("exits 2 naming the missing artifact when running --stage report on an empty workdir via node src/cli.ts", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "covscout-cli-"));
    try {
      const res = await runProcess(process.execPath, [
        "src/cli.ts",
        "--stage",
        "report",
        "--workdir",
        workdir,
      ]);

      assert.equal(res.exitCode, EXIT_CODES.FAILED);
      assert.match(res.stderr, /intake/);
      assert.match(res.stderr, /report/);
    } finally {
      rmSync(workdir, { recursive: true, force: true });
    }
  });

  it("rejects --stage intake without <repo> with exit 64 and accepts --stage coverage without <repo>", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "covscout-stage-repo-"));
    try {
      const capIntake = createCapturedIO();
      const intakeCode = await runCli(["--stage", "intake", "--workdir", workdir], {
        io: capIntake.io,
      });
      assert.equal(intakeCode, EXIT_CODES.USAGE);
      assert.match(capIntake.getStderr(), /<repo>/);

      const parsedCoverage = parseCliArgs(["--stage", "coverage", "--workdir", workdir]);
      assert.equal(parsedCoverage.stage, "coverage");
      assert.equal(parsedCoverage.repo, undefined);

      let reachedStage = false;
      const capCov = createCapturedIO();
      const covCode = await runCli(["--stage", "coverage", "--workdir", workdir], {
        io: capCov.io,
        getStage: (stage) => ({
          ...getStageSpec(stage),
          run: async (ctx) => {
            reachedStage = true;
            return getStageSpec(stage).run(ctx);
          },
        }),
      });
      assert.equal(reachedStage, true);
      assert.equal(covCode, EXIT_CODES.FAILED);
      assert.match(capCov.getStderr(), /intake/i);
    } finally {
      rmSync(workdir, { recursive: true, force: true });
    }
  });

  it("supports --stage without --dump to run, and --stage with --dump to inspect read-only", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "covscout-dump-"));
    try {
      const registry = new ArtifactRegistry();
      registry.register("intake", z.object({ repo: z.string() }));

      let stageRuns = 0;
      const capRun = createCapturedIO();
      const runCode = await runCli(["demo-repo", "--workdir", workdir, "--stage", "intake"], {
        io: capRun.io,
        registry,
        getStage: (stage) => ({
          ...getStageSpec(stage),
          run: async (ctx) => {
            stageRuns++;
            ctx.write("intake", {
              schemaVersion: 1,
              stage: "intake",
              status: "ok",
              reasons: [],
              data: { repo: "demo" },
            });
            return { status: "ok", reasons: [] };
          },
        }),
      });
      assert.equal(runCode, EXIT_CODES.OK);
      assert.equal(stageRuns, 1);

      const capDump = createCapturedIO();
      const dumpCode = await runCli(["--workdir", workdir, "--dump", "--stage", "intake"], {
        io: capDump.io,
        registry,
        getStage: (stage) => ({
          ...getStageSpec(stage),
          run: async () => {
            assert.fail("--dump must never run the stage");
          },
        }),
      });
      assert.equal(dumpCode, EXIT_CODES.OK);
      const dumped = JSON.parse(capDump.getStdout()) as { schemaVersion: number; data: { repo: string } };
      assert.equal(dumped.schemaVersion, 1);
      assert.equal(dumped.data.repo, "demo");

      const capDeg = createCapturedIO();
      const degCode = await runCli(["demo-repo", "--stage", "intake", "--workdir", workdir], {
        io: capDeg.io,
        registry,
        getStage: (stage) => ({
          ...getStageSpec(stage),
          run: async () => ({ status: "degraded", reasons: ["partial data"] }),
        }),
      });
      assert.equal(degCode, EXIT_CODES.DEGRADED);
      assert.match(capDeg.getStderr(), /partial data/);
    } finally {
      rmSync(workdir, { recursive: true, force: true });
    }
  });

  it("regression #30: --stage <name> --dump is strictly read-only for every implemented stage, handles missing and failed artifacts", async () => {
    function snapshotTree(root: string): Map<string, { bytes: Buffer; mtimeMs: number }> {
      const snap = new Map<string, { bytes: Buffer; mtimeMs: number }>();
      const walk = (dir: string) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const full = join(dir, entry.name);
          if (entry.isDirectory()) {
            walk(full);
          } else if (entry.isFile()) {
            const st = statSync(full);
            snap.set(full, { bytes: readFileSync(full), mtimeMs: st.mtimeMs });
          }
        }
      };
      walk(root);
      return snap;
    }

    const workdir = mkdtempSync(join(tmpdir(), "covscout-reg30-"));
    const cloneDir = resolve(workdir, "repo");
    const logPath = resolve(workdir, "logs", "coverage-build-1.log");
    const unitId = makeUnitId("java", "src/main/java/org/x/Foo.java", "org.x.Foo");

    try {
      // Populate valid artifacts for all 5 implemented stages.
      writeArtifact(workdir, "intake", {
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
          options: { top: 5, buildTimeoutMinutes: 15, history: false },
          language: "java",
          buildSystem: { kind: "maven", tool: "system", command: "mvn.cmd" },
        },
      });

      writeArtifact(workdir, "coverage-raw", {
        schemaVersion: 1,
        stage: "coverage",
        status: "ok",
        reasons: [],
        data: {
          mode: "jacoco",
          tool: { name: "jacoco", version: JACOCO_VERSION },
          jdk: { versionString: 'java version "26.0.2"' },
          build: {
            kind: "maven",
            strategy: "inject",
            argv: ["mvn.cmd", "test"],
            exitCode: 0,
            timedOut: false,
            durationMs: 10,
            truncated: false,
            logPath,
            errorExcerpt: [],
            forkDump: null,
            logTail: ["[INFO] BUILD SUCCESS"],
            attempts: [
              {
                strategy: "inject",
                argv: ["mvn.cmd", "test"],
                exitCode: 0,
                timedOut: false,
                durationMs: 10,
                truncated: false,
                logPath,
                outcome: "ok",
              },
            ],
          },
          reports: [{ format: "jacoco-xml", path: "target/site/jacoco/jacoco.xml", module: "." }],
          execFiles: ["target/jacoco.exec"],
        },
      });

      writeArtifact(workdir, "units", {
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
              qualifiedName: "org.x.Foo",
              sourceFile: "src/main/java/org/x/Foo.java",
              packageName: "org.x",
              coverage: { status: "measured", linesCovered: 0, linesTotal: 5, ratio: 0 },
              nestedClasses: [],
              methods: [
                {
                  owner: "org/x/Foo",
                  name: "bar",
                  descriptor: "()V",
                  line: 3,
                  coverage: { status: "measured", linesCovered: 0, linesTotal: 5, ratio: 0 },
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

      writeArtifact(workdir, "churn", {
        schemaVersion: 1,
        stage: "churn",
        status: "ok",
        reasons: [],
        data: {
          window: {
            months: 6,
            maxCommits: 100,
            headCommit: "abc123",
            headCommitDate: "2026-01-01T00:00:00.000Z",
            cutoff: "2025-07-01T00:00:00.000Z",
          },
          history: {
            shallow: false,
            commitsInClone: 1,
            earliestCommitDate: "2026-01-01T00:00:00.000Z",
            cappedByCommitLimit: false,
            effectiveSince: "2026-01-01T00:00:00.000Z",
          },
          commitsInWindow: 1,
          perUnit: [{ id: unitId, commitCount: 1 }],
        },
      });

      writeArtifact(workdir, "rank", {
        schemaVersion: 1,
        stage: "rank",
        status: "ok",
        reasons: [],
        data: {
          top: 5,
          selected: [{ id: unitId, rank: 1, score: 0.693147181, kind: "eligible" }],
          ranking: [
            { id: unitId, rank: 1, score: 0.693147181, coverageRatio: 0, commitCount: 1 },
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

      const before = snapshotTree(workdir);
      const implementedStages = ["intake", "coverage", "units", "churn", "rank"] as const;

      for (const stage of implementedStages) {
        const cap = createCapturedIO();
        const code = await runCli(["--stage", stage, "--workdir", workdir, "--dump"], {
          io: cap.io,
          registry: defaultArtifactRegistry,
          getStage: (s) => ({
            ...getStageSpec(s),
            run: async () => {
              assert.fail(`--dump must never execute stage "${s}" or spawn any process`);
            },
          }),
        });
        assert.equal(code, EXIT_CODES.OK, `dump of ${stage} failed: ${cap.getStderr()}`);
        const parsed = JSON.parse(cap.getStdout()) as { stage: string; status: string };
        assert.equal(parsed.stage, stage);
        assert.equal(parsed.status, "ok");
      }

      const after = snapshotTree(workdir);
      assert.equal(after.size, before.size, "--dump must not create or delete any file");
      for (const [filePath, prev] of before) {
        const cur = after.get(filePath);
        assert.ok(cur, `file vanished during --dump: ${filePath}`);
        assert.equal(cur.bytes.equals(prev.bytes), true, `file bytes changed: ${filePath}`);
        assert.equal(cur.mtimeMs, prev.mtimeMs, `file mtime changed: ${filePath}`);
      }

      // Missing artifact -> exit 2 naming artifact and workdir.
      const emptyWorkdir = mkdtempSync(join(tmpdir(), "covscout-reg30-missing-"));
      try {
        const capMissing = createCapturedIO();
        const missingCode = await runCli(
          ["--stage", "coverage", "--workdir", emptyWorkdir, "--dump"],
          {
            io: capMissing.io,
            getStage: (s) => ({
              ...getStageSpec(s),
              run: async () => {
                assert.fail("--dump must not run stage when artifact is missing");
              },
            }),
          },
        );
        assert.equal(missingCode, EXIT_CODES.FAILED);
        assert.ok(capMissing.getStderr().includes("coverage-raw.json"));
        assert.ok(capMissing.getStderr().includes(emptyWorkdir));
      } finally {
        rmSync(emptyWorkdir, { recursive: true, force: true });
      }

      // Failed artifact -> printed as it is, exit 2, stage never runs, file untouched.
      const failedWorkdir = mkdtempSync(join(tmpdir(), "covscout-reg30-failed-"));
      try {
        writeArtifact(failedWorkdir, "intake", {
          schemaVersion: 1,
          stage: "intake",
          status: "failed",
          reasons: ["no supported build system"],
        });
        const beforeFailed = snapshotTree(failedWorkdir);

        const capFailed = createCapturedIO();
        const failedCode = await runCli(
          ["--stage", "intake", "--workdir", failedWorkdir, "--dump"],
          {
            io: capFailed.io,
            getStage: (s) => ({
              ...getStageSpec(s),
              run: async () => {
                assert.fail("--dump must not run stage on failed artifact");
              },
            }),
          },
        );
        assert.equal(failedCode, EXIT_CODES.FAILED);
        const dumpedFailed = JSON.parse(capFailed.getStdout()) as {
          status: string;
          reasons: string[];
        };
        assert.equal(dumpedFailed.status, "failed");
        assert.deepEqual(dumpedFailed.reasons, ["no supported build system"]);

        const afterFailed = snapshotTree(failedWorkdir);
        for (const [filePath, prev] of beforeFailed) {
          const cur = afterFailed.get(filePath);
          assert.ok(cur);
          assert.equal(cur.bytes.equals(prev.bytes), true);
          assert.equal(cur.mtimeMs, prev.mtimeMs);
        }
      } finally {
        rmSync(failedWorkdir, { recursive: true, force: true });
      }
    } finally {
      rmSync(workdir, { recursive: true, force: true });
    }
  });
});
