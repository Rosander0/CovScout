import assert from "node:assert/strict";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import {
  makeUnitId,
  type Coverage,
  type TestableUnit,
  type UnitsData,
} from "../../src/artifacts/schemas.ts";
import {
  defaultArtifactRegistry,
  readArtifact,
  writeArtifact,
} from "../../src/artifacts/store.ts";
import { EXIT_CODES } from "../../src/cli.ts";
import { runProcess } from "../../src/process/run.ts";
import type { ChurnData } from "../../src/stages/churn.ts";
import type { IntakeData } from "../../src/stages/intake.ts";
import {
  RankDataSchema,
  computeScore,
  rankUnits,
  runRankStage,
  type RankData,
} from "../../src/stages/rank.ts";
import { StageAccessError, createStageContext } from "../../src/stages/registry.ts";

function rmTree(path: string): void {
  rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

function makeUnit(
  sourceFile: string,
  qualifiedName: string,
  coverage: Coverage,
  stubEligible = true,
  stubEligibleReason = stubEligible ? "1 stubbable uncovered method" : "No stubbable uncovered methods",
): TestableUnit {
  const lastDot = qualifiedName.lastIndexOf(".");
  return {
    id: makeUnitId("java", sourceFile, qualifiedName),
    language: "java",
    kind: "class",
    qualifiedName,
    sourceFile,
    packageName: lastDot === -1 ? null : qualifiedName.slice(0, lastDot),
    coverage,
    nestedClasses: [],
    methods: [],
    stubEligible,
    stubEligibleReason,
  };
}

function measured(linesCovered: number, linesTotal: number): Coverage {
  return {
    status: "measured",
    linesCovered,
    linesTotal,
    ratio: linesCovered / linesTotal,
  };
}

function writeStageArtifacts(
  workdir: string,
  units: TestableUnit[],
  perUnit: Array<{ id: string; commitCount: number }>,
  top = 5,
): void {
  writeArtifact<IntakeData>(workdir, "intake", {
    schemaVersion: 1,
    stage: "intake",
    status: "ok",
    reasons: [],
    data: {
      repo: {
        input: resolve(workdir, "repo"),
        source: "path",
        localPath: resolve(workdir, "repo"),
        headCommit: "abc123",
        commitCount: 10,
      },
      options: { top, buildTimeoutMinutes: 15, history: false },
      language: "java",
      buildSystem: { kind: "maven", tool: "system", command: "mvn.cmd" },
    },
  });

  writeArtifact<UnitsData>(workdir, "units", {
    schemaVersion: 1,
    stage: "units",
    status: units.length > 0 ? "ok" : "degraded",
    reasons: units.length > 0 ? [] : ["Coverage unavailable; source-scan fallback not implemented"],
    data: {
      units,
      excluded: [],
      stats: { classElements: units.length, units: units.length, folded: 0, excluded: 0 },
    },
  });

  writeArtifact<ChurnData>(workdir, "churn", {
    schemaVersion: 1,
    stage: "churn",
    status: units.length > 0 ? "ok" : "degraded",
    reasons: units.length > 0 ? [] : ["units.json contains zero units; perUnit churn list is empty"],
    data: {
      window: {
        months: 6,
        maxCommits: 100,
        headCommit: "abc123",
        headCommitDate: "2024-06-01T00:00:00.000Z",
        cutoff: "2023-12-01T00:00:00.000Z",
      },
      history: {
        shallow: false,
        commitsInClone: 10,
        earliestCommitDate: "2024-01-01T00:00:00.000Z",
        cappedByCommitLimit: false,
        effectiveSince: "2024-01-01T00:00:00.000Z",
      },
      commitsInWindow: 10,
      perUnit,
    },
  });
}

describe("rank pure math — scoring, tie-breaks, determinism", () => {
  it("computes exact scores and rounds to 9 decimal places", () => {
    const expected = Number((0.5 * Math.log(4)).toFixed(9));
    assert.equal(computeScore(0.5, 3), expected);
    assert.equal(computeScore(0.5, 3), 0.693147181);
    assert.equal(computeScore(0, 9), 2.302585093);
    assert.equal(computeScore(1, 50), 0);
    assert.equal(computeScore(0, 0), 0);

    // Verify 9-decimal rounding explicitly (1/3 * ln(2) = 0.2310490601866... -> 0.23104906)
    assert.equal(computeScore(2 / 3, 1), Number(((1 / 3) * Math.log(2)).toFixed(9)));
  });

  it("breaks ties deterministically: missed lines desc, then commitCount desc, then id asc", () => {
    // Level 1: equal score -> more missed lines wins
    {
      const fewMissed = makeUnit("src/A.java", "org.A", measured(2, 4)); // ratio 0.5, 2 missed
      const manyMissed = makeUnit("src/B.java", "org.B", measured(10, 20)); // ratio 0.5, 10 missed
      const churn = new Map([
        [fewMissed.id, 3],
        [manyMissed.id, 3],
      ]);
      const res = rankUnits([fewMissed, manyMissed], churn, 5);
      assert.deepEqual(
        res.data.ranking.map((r) => r.id),
        [manyMissed.id, fewMissed.id],
      );
    }

    // Level 2: equal score AND equal missed lines -> more commits wins
    // uMoreCommits: ratio 0.5 (10/20 -> 10 missed), 3 commits -> 0.5 * ln(4) = ln(2) = 0.693147181
    // uFewCommits:  ratio 0.0 (0/10  -> 10 missed), 1 commit  -> 1.0 * ln(2) = ln(2) = 0.693147181
    {
      const uFewCommits = makeUnit("src/A.java", "org.A", measured(0, 10));
      const uMoreCommits = makeUnit("src/B.java", "org.B", measured(10, 20));
      const churn = new Map([
        [uFewCommits.id, 1],
        [uMoreCommits.id, 3],
      ]);
      assert.equal(computeScore(0, 1), computeScore(0.5, 3));
      const res = rankUnits([uFewCommits, uMoreCommits], churn, 5);
      assert.deepEqual(
        res.data.ranking.map((r) => r.id),
        [uMoreCommits.id, uFewCommits.id],
      );
    }

    // Level 3: equal score, equal missed lines, equal commits -> id ascending wins
    {
      const uZ = makeUnit("src/Z.java", "org.Z", measured(5, 10));
      const uA = makeUnit("src/A.java", "org.A", measured(5, 10));
      const uM = makeUnit("src/M.java", "org.M", measured(5, 10));
      const churn = new Map([
        [uZ.id, 4],
        [uA.id, 4],
        [uM.id, 4],
      ]);
      const res = rankUnits([uZ, uM, uA], churn, 5);
      assert.deepEqual(
        res.data.ranking.map((r) => r.id),
        [uA.id, uM.id, uZ.id],
      );
    }
  });

  it("is deterministic: shuffling units and churn entries yields an identical artifact", async () => {
    const wd1 = mkdtempSync(join(tmpdir(), "covscout-rank-det1-"));
    const wd2 = mkdtempSync(join(tmpdir(), "covscout-rank-det2-"));
    try {
      const units = [
        makeUnit("src/A.java", "org.A", measured(2, 10)),
        makeUnit("src/B.java", "org.B", measured(2, 10)),
        makeUnit("src/C.java", "org.C", measured(0, 5), false, "Only constructors"),
        makeUnit("src/D.java", "org.D", { status: "unmeasured", reason: "no_executable_code" }, false),
        makeUnit("src/E.java", "org.E", { status: "unknown", reason: "timeout" }, false),
        makeUnit("src/F.java", "org.F", measured(5, 5), false),
      ];
      const perUnit = [
        { id: units[0]!.id, commitCount: 5 },
        { id: units[1]!.id, commitCount: 5 },
        { id: units[2]!.id, commitCount: 8 },
        { id: units[3]!.id, commitCount: 40 },
        { id: units[4]!.id, commitCount: 60 },
        { id: units[5]!.id, commitCount: 10 },
      ];

      writeStageArtifacts(wd1, units, perUnit, 5);
      writeStageArtifacts(
        wd2,
        [units[4]!, units[2]!, units[5]!, units[1]!, units[3]!, units[0]!],
        [perUnit[5]!, perUnit[1]!, perUnit[3]!, perUnit[0]!, perUnit[4]!, perUnit[2]!],
        5,
      );

      await runRankStage(createStageContext("rank", wd1, defaultArtifactRegistry), { onNote: () => {} });
      await runRankStage(createStageContext("rank", wd2, defaultArtifactRegistry), { onNote: () => {} });

      assert.deepEqual(readArtifact<RankData>(wd1, "rank"), readArtifact<RankData>(wd2, "rank"));
    } finally {
      rmTree(wd1);
      rmTree(wd2);
    }
  });
});

describe("rank stage — regressions #5, #9, #10, #11, #13, #23 and status rules", () => {
  // Regression #5: unmeasured and unknown with huge churn never outrank or enter ranking/selected
  it("regression #5: excludes unmeasured and unknown units with huge churn from ranking and selected", () => {
    const lowMeasured = makeUnit("src/Low.java", "org.Low", measured(9, 10));
    const unmeas = makeUnit("src/Unmeas.java", "org.Unmeas", { status: "unmeasured", reason: "no_executable_code" }, false);
    const unk = makeUnit("src/Unk.java", "org.Unk", { status: "unknown", reason: "build failed" }, false);

    const churn = new Map([
      [lowMeasured.id, 1],
      [unmeas.id, 1000],
      [unk.id, 2000],
    ]);

    const res = rankUnits([unmeas, unk, lowMeasured], churn, 5);
    assert.equal(res.status, "ok");
    assert.deepEqual(
      res.data.ranking.map((r) => r.id),
      [lowMeasured.id],
    );
    assert.deepEqual(
      res.data.selected.map((s) => s.id),
      [lowMeasured.id],
    );
    assert.deepEqual(res.data.unscored, [
      { id: unk.id, coverageStatus: "unknown", reason: "build failed" },
      { id: unmeas.id, coverageStatus: "unmeasured", reason: "no_executable_code" },
    ]);
  });

  // Regression #9: top-scoring unit ineligible -> replaced by next eligible, skipped with reason + NOTE
  it("regression #9: replaces ineligible top-scoring unit, records skipped with stubEligibleReason, and emits NOTE", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "covscout-rank-reg9-"));
    try {
      const uInelig = makeUnit("src/Top.java", "org.Top", measured(0, 20), false, "Only private helpers");
      const uElig = makeUnit("src/Next.java", "org.Next", measured(5, 10), true);
      writeStageArtifacts(
        workdir,
        [uInelig, uElig],
        [
          { id: uInelig.id, commitCount: 10 },
          { id: uElig.id, commitCount: 3 },
        ],
        1,
      );

      const printedNotes: string[] = [];
      const res = await runRankStage(createStageContext("rank", workdir, defaultArtifactRegistry), {
        onNote: (line) => printedNotes.push(line),
      });
      assert.equal(res.status, "ok");

      const env = readArtifact<RankData>(workdir, "rank");
      assert.equal(env.status, "ok");
      assert.deepEqual(
        env.data.selected.map((s) => ({ id: s.id, kind: s.kind })),
        [{ id: uElig.id, kind: "eligible" }],
      );
      assert.equal(env.data.skipped.length, 1);
      assert.equal(env.data.skipped[0]?.id, uInelig.id);
      assert.equal(env.data.skipped[0]?.reason, "not stub-eligible: Only private helpers");
      assert.ok(env.data.notes.some((n) => n.includes(uInelig.id) && n.includes("Only private helpers")));
      assert.deepEqual(printedNotes, env.data.notes);
    } finally {
      rmTree(workdir);
    }
  });

  // Regression #10: fallback selection still displayed in score order + status degraded
  it("regression #10: keeps fallback selection in descending score order and marks degraded", () => {
    const uFallbackHigh = makeUnit("src/High.java", "org.High", measured(0, 20), false, "Only constructors");
    const uEligMid = makeUnit("src/Mid.java", "org.Mid", measured(5, 10), true);
    const uFallbackLow = makeUnit("src/Low.java", "org.Low", measured(8, 10), false, "Only synthetics");

    const churn = new Map([
      [uFallbackHigh.id, 10],
      [uEligMid.id, 5],
      [uFallbackLow.id, 2],
    ]);

    const res = rankUnits([uFallbackLow, uEligMid, uFallbackHigh], churn, 3);
    assert.equal(res.status, "degraded");
    assert.ok(res.reasons.some((r) => /fallback/i.test(r)));
    assert.deepEqual(
      res.data.selected.map((s) => ({ id: s.id, rank: s.rank, kind: s.kind })),
      [
        { id: uFallbackHigh.id, rank: 1, kind: "fallback" },
        { id: uEligMid.id, rank: 2, kind: "eligible" },
        { id: uFallbackLow.id, rank: 3, kind: "fallback" },
      ],
    );
    assert.deepEqual(res.data.skipped, []);
  });

  // Regression #11 & #13: one unit per sourceFile (both eligible, and higher-scoring ineligible) + unique selected ids
  it("regressions #11 & #13: selects at most one unit per sourceFile including when higher-scoring unit is ineligible", () => {
    // Case A: both eligible in same file -> higher wins, lower skipped with "same file as <winner>"
    {
      const high = makeUnit("src/Shared.java", "org.High", measured(0, 10), true);
      const low = makeUnit("src/Shared.java", "org.Low", measured(5, 10), true);
      const other = makeUnit("src/Other.java", "org.Other", measured(8, 10), true);
      const churn = new Map([
        [high.id, 5],
        [low.id, 5],
        [other.id, 5],
      ]);

      const res = rankUnits([high, low, other], churn, 2);
      assert.equal(res.status, "ok");
      assert.deepEqual(
        res.data.selected.map((s) => s.id),
        [high.id, other.id],
      );
      assert.equal(new Set(res.data.selected.map((s) => s.id)).size, res.data.selected.length);
      assert.deepEqual(res.data.skipped, [
        { id: low.id, score: computeScore(0.5, 5), reason: `same file as ${high.id}` },
      ]);
    }

    // Case B: higher-scoring unit in same file is INELIGIBLE, lower-scoring is ELIGIBLE ->
    // eligible one is selected and ineligible one is NOT also selected as fallback.
    {
      const highInelig = makeUnit("src/Shared.java", "org.HighInelig", measured(0, 10), false, "No stubbable methods");
      const lowElig = makeUnit("src/Shared.java", "org.LowElig", measured(5, 10), true);
      const churn = new Map([
        [highInelig.id, 5],
        [lowElig.id, 5],
      ]);

      const res = rankUnits([highInelig, lowElig], churn, 2);
      assert.equal(res.status, "ok");
      assert.deepEqual(
        res.data.selected.map((s) => ({ id: s.id, kind: s.kind })),
        [{ id: lowElig.id, kind: "eligible" }],
      );
      assert.equal(res.data.skipped.length, 1);
      assert.equal(res.data.skipped[0]?.id, highInelig.id);
      assert.equal(res.data.skipped[0]?.reason, "not stub-eligible: No stubbable methods");
    }
  });

  // Regression #23: input agreement between units.json and churn.json
  it("regression #23: fails with no artifact data when a unit is missing from churn or churn has extra ids", async () => {
    const wdMissing = mkdtempSync(join(tmpdir(), "covscout-rank-reg23-miss-"));
    const wdExtra = mkdtempSync(join(tmpdir(), "covscout-rank-reg23-extra-"));
    try {
      const u1 = makeUnit("src/A.java", "org.A", measured(0, 10));
      const u2 = makeUnit("src/B.java", "org.B", measured(0, 10));

      // Missing u2 from churn
      writeStageArtifacts(wdMissing, [u1, u2], [{ id: u1.id, commitCount: 3 }], 5);
      const resMiss = await runRankStage(createStageContext("rank", wdMissing, defaultArtifactRegistry), {
        onNote: () => {},
      });
      assert.equal(resMiss.status, "failed");
      assert.ok(resMiss.reasons.some((r) => r.includes(u2.id)), `expected ${u2.id} in ${JSON.stringify(resMiss.reasons)}`);
      const envMiss = readArtifact<RankData>(wdMissing, "rank");
      assert.equal(envMiss.status, "failed");
      assert.equal(envMiss.data, undefined);

      // Extra churn entry not in units
      const extraId = makeUnitId("java", "src/Ghost.java", "org.Ghost");
      writeStageArtifacts(
        wdExtra,
        [u1],
        [
          { id: u1.id, commitCount: 3 },
          { id: extraId, commitCount: 4 },
        ],
        5,
      );
      const resExtra = await runRankStage(createStageContext("rank", wdExtra, defaultArtifactRegistry), {
        onNote: () => {},
      });
      assert.equal(resExtra.status, "failed");
      assert.ok(resExtra.reasons.some((r) => r.includes(extraId)));
      const envExtra = readArtifact<RankData>(wdExtra, "rank");
      assert.equal(envExtra.status, "failed");
      assert.equal(envExtra.data, undefined);
    } finally {
      rmTree(wdMissing);
      rmTree(wdExtra);
    }
  });

  it("handles zero-score units, small candidate pool (status ok + note), no candidates (degraded), and zero units (degraded)", () => {
    // Zero-score (fully covered + zero commits) + candidate pool smaller than top -> status ok + note
    {
      const uCand = makeUnit("src/Cand.java", "org.Cand", measured(0, 10));
      const uFull = makeUnit("src/Full.java", "org.Full", measured(10, 10), false);
      const uNoChurn = makeUnit("src/NoChurn.java", "org.NoChurn", measured(0, 10));
      const churn = new Map([
        [uCand.id, 3],
        [uFull.id, 10],
        [uNoChurn.id, 0],
      ]);

      const res = rankUnits([uCand, uFull, uNoChurn], churn, 5);
      assert.equal(res.status, "ok");
      assert.equal(res.data.stats.zeroScore, 2);
      assert.equal(res.data.stats.candidates, 1);
      assert.equal(res.data.selected.length, 1);
      assert.ok(res.data.notes.some((n) => /selected 1 of top 5/i.test(n)));
    }

    // No candidates at all (all zero-score / unscored) -> degraded
    {
      const uFull = makeUnit("src/Full.java", "org.Full", measured(10, 10), false);
      const uUnmeas = makeUnit("src/U.java", "org.U", { status: "unmeasured", reason: "no_executable_code" }, false);
      const res = rankUnits(
        [uFull, uUnmeas],
        new Map([
          [uFull.id, 5],
          [uUnmeas.id, 5],
        ]),
        5,
      );
      assert.equal(res.status, "degraded");
      assert.equal(res.data.selected.length, 0);
      assert.ok(res.reasons.some((r) => /no rankable candidates/i.test(r)));
    }

    // Zero units -> degraded
    {
      const res = rankUnits([], new Map(), 5);
      assert.equal(res.status, "degraded");
      assert.equal(res.data.stats.units, 0);
      assert.ok(res.reasons.some((r) => /no units/i.test(r)));
    }
  });

  it("reads top from intake options (1, 2, 5) and works standalone via CLI --stage rank --workdir --dump", async () => {
    const units = Array.from({ length: 6 }, (_, i) =>
      makeUnit(`src/C${i}.java`, `org.C${i}`, measured(0, 10 + i)),
    );
    const perUnit = units.map((u, i) => ({ id: u.id, commitCount: i + 1 }));

    for (const top of [1, 2, 5]) {
      const wd = mkdtempSync(join(tmpdir(), `covscout-rank-top${top}-`));
      try {
        writeStageArtifacts(wd, units, perUnit, top);
        const runRes = await runProcess(process.execPath, [
          "src/cli.ts",
          "--stage",
          "rank",
          "--workdir",
          wd,
        ]);
        assert.equal(runRes.exitCode, EXIT_CODES.OK, `stderr: ${runRes.stderr}`);

        const dumpRes = await runProcess(process.execPath, [
          "src/cli.ts",
          "--stage",
          "rank",
          "--workdir",
          wd,
          "--dump",
        ]);
        assert.equal(dumpRes.exitCode, EXIT_CODES.OK, `stderr: ${dumpRes.stderr}`);
        const dumped = JSON.parse(dumpRes.stdout) as { status: string; data: RankData };
        assert.equal(dumped.status, "ok");
        assert.equal(dumped.data.top, top);
        assert.equal(dumped.data.selected.length, top);
      } finally {
        rmTree(wd);
      }
    }
  });
});

describe("rank stage — schema refinements, access control, static seam, golden file, and gated smoke", () => {
  it("rejects every RankDataSchema superRefine violation", () => {
    const id1 = makeUnitId("java", "src/A.java", "org.A");
    const id2 = makeUnitId("java", "src/B.java", "org.B");
    const id3 = makeUnitId("java", "src/C.java", "org.C");

    const valid: RankData = {
      top: 2,
      selected: [
        { id: id1, rank: 1, score: 2.0, kind: "eligible" },
        { id: id2, rank: 2, score: 1.0, kind: "eligible" },
      ],
      ranking: [
        { id: id1, rank: 1, score: 2.0, coverageRatio: 0, commitCount: 5 },
        { id: id2, rank: 2, score: 1.0, coverageRatio: 0.5, commitCount: 5 },
      ],
      skipped: [],
      unscored: [],
      stats: { units: 2, candidates: 2, zeroScore: 0, unscored: 0, selected: 2, skipped: 0 },
      notes: [],
    };
    assert.equal(RankDataSchema.safeParse(valid).success, true);

    // 1. stats.units != candidates + zeroScore + unscored
    assert.equal(
      RankDataSchema.safeParse({ ...valid, stats: { ...valid.stats, units: 99 } }).success,
      false,
    );

    // 2. selected.length > top
    assert.equal(RankDataSchema.safeParse({ ...valid, top: 1 }).success, false);

    // 3. selected id not in ranking
    assert.equal(
      RankDataSchema.safeParse({
        ...valid,
        selected: [
          { id: id1, rank: 1, score: 2.0, kind: "eligible" },
          { id: id3, rank: 2, score: 1.0, kind: "eligible" },
        ],
      }).success,
      false,
    );

    // 4. duplicate selected ids
    assert.equal(
      RankDataSchema.safeParse({
        ...valid,
        selected: [
          { id: id1, rank: 1, score: 2.0, kind: "eligible" },
          { id: id1, rank: 2, score: 2.0, kind: "eligible" },
        ],
      }).success,
      false,
    );

    // 5. duplicate ranking ids
    assert.equal(
      RankDataSchema.safeParse({
        ...valid,
        ranking: [
          { id: id1, rank: 1, score: 2.0, coverageRatio: 0, commitCount: 5 },
          { id: id1, rank: 2, score: 1.0, coverageRatio: 0.5, commitCount: 5 },
        ],
      }).success,
      false,
    );

    // 6. ranking not sorted by score descending
    assert.equal(
      RankDataSchema.safeParse({
        ...valid,
        ranking: [
          { id: id2, rank: 1, score: 1.0, coverageRatio: 0.5, commitCount: 5 },
          { id: id1, rank: 2, score: 2.0, coverageRatio: 0, commitCount: 5 },
        ],
      }).success,
      false,
    );

    // 7. selected not sorted by score descending
    assert.equal(
      RankDataSchema.safeParse({
        ...valid,
        selected: [
          { id: id2, rank: 1, score: 1.0, kind: "eligible" },
          { id: id1, rank: 2, score: 2.0, kind: "eligible" },
        ],
      }).success,
      false,
    );

    // 8. duplicate skipped ids and duplicate unscored ids
    assert.equal(
      RankDataSchema.safeParse({
        ...valid,
        skipped: [
          { id: id3, score: 0.5, reason: "a" },
          { id: id3, score: 0.5, reason: "b" },
        ],
        stats: { ...valid.stats, skipped: 2 },
      }).success,
      false,
    );
    assert.equal(
      RankDataSchema.safeParse({
        ...valid,
        unscored: [
          { id: id3, coverageStatus: "unmeasured", reason: "a" },
          { id: id3, coverageStatus: "unmeasured", reason: "b" },
        ],
        stats: { ...valid.stats, units: 4, unscored: 2 },
      }).success,
      false,
    );
  });

  it("enforces access control and has zero imports from src/adapters/", () => {
    const source = readFileSync(resolve("src", "stages", "rank.ts"), "utf8");
    assert.equal(/adapters\//.test(source), false, "src/stages/rank.ts must not import from src/adapters/");

    const wd = mkdtempSync(join(tmpdir(), "covscout-rank-acl-"));
    try {
      const ctx = createStageContext("rank", wd, defaultArtifactRegistry);
      for (const forbidden of ["coverage-raw", "rank", "stubs"] as const) {
        assert.throws(() => ctx.read(forbidden), StageAccessError);
      }
    } finally {
      rmTree(wd);
    }
  });

  it("golden file: 12-unit fixture matches hand-checked golden-expected-rank.json verbatim", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "covscout-rank-golden-"));
    try {
      const artDir = join(workdir, "artifacts");
      mkdirSync(artDir, { recursive: true });
      copyFileSync(resolve("test", "fixtures", "rank", "golden-intake.json"), join(artDir, "intake.json"));
      copyFileSync(resolve("test", "fixtures", "rank", "golden-units.json"), join(artDir, "units.json"));
      copyFileSync(resolve("test", "fixtures", "rank", "golden-churn.json"), join(artDir, "churn.json"));

      const expected = JSON.parse(
        readFileSync(resolve("test", "fixtures", "rank", "golden-expected-rank.json"), "utf8"),
      ) as unknown;

      const ctx = createStageContext("rank", workdir, defaultArtifactRegistry);
      const res = await runRankStage(ctx, { onNote: () => {} });
      assert.equal(res.status, "degraded");

      const actual = readArtifact<RankData>(workdir, "rank");
      assert.deepEqual(actual, expected);
    } finally {
      rmTree(workdir);
    }
  });

  it("gated smoke test (COVSCOUT_REAL_WORKDIR): validates rank invariants and prints top selections", async (t) => {
    const realWorkdir = process.env["COVSCOUT_REAL_WORKDIR"];
    if (!realWorkdir) {
      console.log("SKIPPED: real workdir rank smoke test (COVSCOUT_REAL_WORKDIR is not set)");
      t.skip("COVSCOUT_REAL_WORKDIR is not set");
      return;
    }

    const unitsEnv = readArtifact<UnitsData>(realWorkdir, "units");
    assert.notEqual(unitsEnv.status, "failed");
    if (unitsEnv.status === "failed") assert.fail("unreachable");

    const ctx = createStageContext("rank", realWorkdir, defaultArtifactRegistry);
    const res = await runRankStage(ctx, { onNote: () => {} });
    assert.notEqual(res.status, "failed", `rank failed on real workdir: ${JSON.stringify(res.reasons)}`);

    const rankEnv = readArtifact<RankData>(realWorkdir, "rank");
    assert.notEqual(rankEnv.status, "failed");
    if (rankEnv.status === "failed") assert.fail("unreachable");

    assert.equal(RankDataSchema.safeParse(rankEnv.data).success, true);

    const unscoredIds = new Set(rankEnv.data.unscored.map((u) => u.id));
    for (const sel of rankEnv.data.selected) {
      assert.equal(unscoredIds.has(sel.id), false, "unscored unit must never be selected");
      assert.ok(sel.score > 0, "zero-score unit must never be selected");
    }

    console.log(
      `REAL RANK STATS: status=${rankEnv.status} top=${rankEnv.data.top} selected=${rankEnv.data.selected.length} candidates=${rankEnv.data.stats.candidates}`,
    );
    for (const sel of rankEnv.data.selected) {
      console.log(`  #${sel.rank} [${sel.kind}] score=${sel.score} ${sel.id}`);
    }
  });
});
