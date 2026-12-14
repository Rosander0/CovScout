import { z } from "zod";
import {
  CommitCountSchema,
  UnitIdSchema,
  type StageStatus,
  type TestableUnit,
  type UnitsData,
} from "../artifacts/schemas.ts";
import { defaultArtifactRegistry } from "../artifacts/store.ts";
import type { ChurnData } from "./churn.ts";
import type { IntakeData } from "./intake.ts";
import type { StageContext } from "./registry.ts";

export const SelectedUnitSchema = z.object({
  id: UnitIdSchema,
  rank: z.number().int().min(1),
  score: z.number().gt(0),
  kind: z.enum(["eligible", "fallback"]),
});

export type SelectedUnit = z.infer<typeof SelectedUnitSchema>;

export const RankedCandidateSchema = z.object({
  id: UnitIdSchema,
  rank: z.number().int().min(1),
  score: z.number().gt(0),
  coverageRatio: z.number().min(0).max(1),
  commitCount: CommitCountSchema,
});

export type RankedCandidate = z.infer<typeof RankedCandidateSchema>;

export const SkippedCandidateSchema = z.object({
  id: UnitIdSchema,
  score: z.number().gt(0),
  reason: z.string().min(1),
});

export type SkippedCandidate = z.infer<typeof SkippedCandidateSchema>;

export const UnscoredUnitSchema = z.object({
  id: UnitIdSchema,
  coverageStatus: z.enum(["unmeasured", "unknown"]),
  reason: z.string().min(1),
});

export type UnscoredUnit = z.infer<typeof UnscoredUnitSchema>;

export const RankStatsSchema = z.object({
  units: z.number().int().min(0),
  candidates: z.number().int().min(0),
  zeroScore: z.number().int().min(0),
  unscored: z.number().int().min(0),
  selected: z.number().int().min(0),
  skipped: z.number().int().min(0),
});

export type RankStats = z.infer<typeof RankStatsSchema>;

function checkUniqueIds(
  items: readonly { id: string }[],
  listPath: string,
  ctx: z.RefinementCtx,
): Set<string> {
  const seen = new Set<string>();
  for (let i = 0; i < items.length; i++) {
    const id = items[i]!.id;
    if (seen.has(id)) {
      ctx.addIssue({
        code: "custom",
        path: [listPath, i, "id"],
        message: `Duplicate id in ${listPath}: "${id}"`,
      });
    }
    seen.add(id);
  }
  return seen;
}

export const RankDataSchema = z
  .object({
    top: z.number().int().min(1),
    selected: z.array(SelectedUnitSchema),
    ranking: z.array(RankedCandidateSchema),
    skipped: z.array(SkippedCandidateSchema),
    unscored: z.array(UnscoredUnitSchema),
    stats: RankStatsSchema,
    notes: z.array(z.string().min(1)),
  })
  .superRefine((val, ctx) => {
    if (val.stats.units !== val.stats.candidates + val.stats.zeroScore + val.stats.unscored) {
      ctx.addIssue({
        code: "custom",
        path: ["stats", "units"],
        message: `stats.units (${val.stats.units}) must equal candidates (${val.stats.candidates}) + zeroScore (${val.stats.zeroScore}) + unscored (${val.stats.unscored})`,
      });
    }
    if (val.stats.candidates !== val.ranking.length) {
      ctx.addIssue({
        code: "custom",
        path: ["stats", "candidates"],
        message: `stats.candidates (${val.stats.candidates}) must equal ranking.length (${val.ranking.length})`,
      });
    }
    if (val.stats.unscored !== val.unscored.length) {
      ctx.addIssue({
        code: "custom",
        path: ["stats", "unscored"],
        message: `stats.unscored (${val.stats.unscored}) must equal unscored.length (${val.unscored.length})`,
      });
    }
    if (val.stats.selected !== val.selected.length) {
      ctx.addIssue({
        code: "custom",
        path: ["stats", "selected"],
        message: `stats.selected (${val.stats.selected}) must equal selected.length (${val.selected.length})`,
      });
    }
    if (val.stats.skipped !== val.skipped.length) {
      ctx.addIssue({
        code: "custom",
        path: ["stats", "skipped"],
        message: `stats.skipped (${val.stats.skipped}) must equal skipped.length (${val.skipped.length})`,
      });
    }
    if (val.selected.length > val.top) {
      ctx.addIssue({
        code: "custom",
        path: ["selected"],
        message: `selected.length (${val.selected.length}) exceeds top (${val.top})`,
      });
    }

    const rankingIds = checkUniqueIds(val.ranking, "ranking", ctx);
    const selectedIds = checkUniqueIds(val.selected, "selected", ctx);
    checkUniqueIds(val.skipped, "skipped", ctx);
    checkUniqueIds(val.unscored, "unscored", ctx);

    for (let i = 0; i < val.selected.length; i++) {
      const sel = val.selected[i]!;
      if (!rankingIds.has(sel.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["selected", i, "id"],
          message: `selected id "${sel.id}" is not present in ranking`,
        });
      }
      if (i > 0 && sel.score > val.selected[i - 1]!.score) {
        ctx.addIssue({
          code: "custom",
          path: ["selected", i, "score"],
          message: `selected must be sorted by score descending (${sel.score} > ${val.selected[i - 1]!.score})`,
        });
      }
    }

    for (let i = 1; i < val.ranking.length; i++) {
      const cur = val.ranking[i]!;
      const prev = val.ranking[i - 1]!;
      if (cur.score > prev.score) {
        ctx.addIssue({
          code: "custom",
          path: ["ranking", i, "score"],
          message: `ranking must be sorted by score descending (${cur.score} > ${prev.score})`,
        });
      }
    }

    // Keep unused check variable explicit so selectedIds uniqueness stays verified.
    void selectedIds;
  });

export type RankData = z.infer<typeof RankDataSchema>;

defaultArtifactRegistry.register("rank", RankDataSchema);

const SCORE_DECIMALS = 9;

/**
 * Computes ranking score: (1 - lineCoverage) * ln(1 + commitCount), rounded to 9 decimal places.
 */
export function computeScore(coverageRatio: number, commitCount: number): number {
  const raw = (1 - coverageRatio) * Math.log(1 + commitCount);
  const rounded = Number(raw.toFixed(SCORE_DECIMALS));
  return rounded === 0 ? 0 : rounded;
}

interface InternalCandidate {
  readonly id: string;
  readonly sourceFile: string;
  readonly score: number;
  readonly coverageRatio: number;
  readonly missedLines: number;
  readonly commitCount: number;
  readonly stubEligible: boolean;
  readonly stubEligibleReason: string;
}

function compareCandidates(a: InternalCandidate, b: InternalCandidate): number {
  if (a.score !== b.score) return b.score - a.score;
  if (a.missedLines !== b.missedLines) return b.missedLines - a.missedLines;
  if (a.commitCount !== b.commitCount) return b.commitCount - a.commitCount;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export interface RankComputationResult {
  readonly status: "ok" | "degraded";
  readonly reasons: string[];
  readonly data: RankData;
}

/**
 * Pure ranking and two-phase selection function (no I/O).
 * Caller must validate that churnById agrees with units before calling.
 */
export function rankUnits(
  units: readonly TestableUnit[],
  churnById: ReadonlyMap<string, number>,
  top: number,
): RankComputationResult {
  const candidates: InternalCandidate[] = [];
  const unscored: UnscoredUnit[] = [];
  let zeroScore = 0;

  for (const unit of units) {
    if (unit.coverage.status !== "measured") {
      unscored.push({
        id: unit.id,
        coverageStatus: unit.coverage.status,
        reason: unit.coverage.reason,
      });
      continue;
    }

    const commitCount = churnById.get(unit.id)!;
    const score = computeScore(unit.coverage.ratio, commitCount);

    if (score <= 0) {
      zeroScore++;
      continue;
    }

    candidates.push({
      id: unit.id,
      sourceFile: unit.sourceFile,
      score,
      coverageRatio: unit.coverage.ratio,
      missedLines: unit.coverage.linesTotal - unit.coverage.linesCovered,
      commitCount,
      stubEligible: unit.stubEligible,
      stubEligibleReason: unit.stubEligibleReason,
    });
  }

  candidates.sort(compareCandidates);
  unscored.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const ranking: RankedCandidate[] = candidates.map((c, idx) => ({
    id: c.id,
    rank: idx + 1,
    score: c.score,
    coverageRatio: c.coverageRatio,
    commitCount: c.commitCount,
  }));

  const selectedInternal: Array<{ candidate: InternalCandidate; kind: "eligible" | "fallback" }> = [];
  const selectedFileWinner = new Map<string, string>();
  const skippedList: SkippedCandidate[] = [];
  const passedOverIneligible: InternalCandidate[] = [];
  const notes: string[] = [];

  // Phase 1: walk candidates in order; take stub-eligible units, at most one per sourceFile.
  let skippedIneligibleCount = 0;
  for (const candidate of candidates) {
    if (selectedInternal.length >= top) break;

    const existingWinner = selectedFileWinner.get(candidate.sourceFile);
    if (existingWinner !== undefined) {
      const reason = `same file as ${existingWinner}`;
      skippedList.push({ id: candidate.id, score: candidate.score, reason });
      notes.push(`NOTE: skipped ${candidate.id} (score ${candidate.score}): ${reason}`);
      continue;
    }

    if (!candidate.stubEligible) {
      const reason = `not stub-eligible: ${candidate.stubEligibleReason}`;
      skippedList.push({ id: candidate.id, score: candidate.score, reason });
      passedOverIneligible.push(candidate);
      skippedIneligibleCount++;
      notes.push(`NOTE: skipped ${candidate.id} (score ${candidate.score}): ${reason}`);
      continue;
    }

    selectedInternal.push({ candidate, kind: "eligible" });
    selectedFileWinner.set(candidate.sourceFile, candidate.id);
    if (skippedIneligibleCount > 0) {
      notes.push(
        `NOTE: selected ${candidate.id} (score ${candidate.score}) as replacement for skipped stub-ineligible candidate(s)`,
      );
    }
  }

  // Phase 2: if fewer than top were selected, fill remaining slots with passed-over
  // ineligible candidates (highest-scoring first, at most one per file), removing them from skipped.
  let fallbackCount = 0;
  if (selectedInternal.length < top && passedOverIneligible.length > 0) {
    const fallbackSelectedIds = new Set<string>();

    for (const candidate of passedOverIneligible) {
      if (selectedInternal.length >= top) break;

      const existingWinner = selectedFileWinner.get(candidate.sourceFile);
      if (existingWinner !== undefined) {
        continue;
      }

      selectedInternal.push({ candidate, kind: "fallback" });
      selectedFileWinner.set(candidate.sourceFile, candidate.id);
      fallbackSelectedIds.add(candidate.id);
      fallbackCount++;
      notes.push(
        `NOTE: fallback selected ${candidate.id} (score ${candidate.score}) despite not stub-eligible (${candidate.stubEligibleReason})`,
      );
    }

    if (fallbackSelectedIds.size > 0) {
      for (let i = skippedList.length - 1; i >= 0; i--) {
        if (fallbackSelectedIds.has(skippedList[i]!.id)) {
          skippedList.splice(i, 1);
        }
      }
    }
  }

  if (selectedInternal.length < top) {
    notes.push(
      `NOTE: selected ${selectedInternal.length} of top ${top} requested (candidate pool had ${selectedInternal.length} selectable unit(s))`,
    );
  }

  // Final selected list is always displayed in score order (same deterministic comparator).
  selectedInternal.sort((a, b) => compareCandidates(a.candidate, b.candidate));

  const selected: SelectedUnit[] = selectedInternal.map((entry, idx) => ({
    id: entry.candidate.id,
    rank: idx + 1,
    score: entry.candidate.score,
    kind: entry.kind,
  }));

  const data: RankData = {
    top,
    selected,
    ranking,
    skipped: skippedList,
    unscored,
    stats: {
      units: units.length,
      candidates: ranking.length,
      zeroScore,
      unscored: unscored.length,
      selected: selected.length,
      skipped: skippedList.length,
    },
    notes,
  };

  const reasons: string[] = [];
  if (units.length === 0) {
    reasons.push("No units available to rank");
  } else if (ranking.length === 0) {
    reasons.push("No rankable candidates with score > 0");
  }
  if (fallbackCount > 0) {
    reasons.push(
      `Fallback selection used: ${fallbackCount} stub-ineligible unit(s) selected to fill top ${top}`,
    );
  }

  const status = reasons.length > 0 ? "degraded" : "ok";
  return { status, reasons, data };
}

export interface RankStageDeps {
  onNote?: (line: string) => void;
}

export async function runRankStage(
  ctx: StageContext,
  deps: RankStageDeps = {},
): Promise<StageStatus> {
  const onNote = deps.onNote ?? ((line: string) => process.stderr.write(`${line}\n`));

  const fail = (reason: string): StageStatus => {
    const reasons = [reason];
    ctx.write<RankData>("rank", {
      schemaVersion: 1,
      stage: "rank",
      status: "failed",
      reasons,
    });
    return { status: "failed", reasons };
  };

  let intakeEnv;
  try {
    intakeEnv = ctx.read<IntakeData>("intake");
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    return fail(`Cannot run rank: failed to read intake artifact (${detail})`);
  }
  if (intakeEnv.status === "failed") {
    return fail(`Cannot run rank: intake stage failed (${intakeEnv.reasons.join("; ")})`);
  }

  let unitsEnv;
  try {
    unitsEnv = ctx.read<UnitsData>("units");
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    return fail(`Cannot run rank: failed to read units artifact (${detail})`);
  }
  if (unitsEnv.status === "failed") {
    return fail(`Cannot run rank: units stage failed (${unitsEnv.reasons.join("; ")})`);
  }

  let churnEnv;
  try {
    churnEnv = ctx.read<ChurnData>("churn");
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    return fail(`Cannot run rank: failed to read churn artifact (${detail})`);
  }
  if (churnEnv.status === "failed") {
    return fail(`Cannot run rank: churn stage failed (${churnEnv.reasons.join("; ")})`);
  }

  const units = unitsEnv.data.units;
  const perUnit = churnEnv.data.perUnit;

  // Input agreement check (Regression #23): units and churn must have the exact same id set.
  const unitIdSet = new Set<string>();
  const duplicateUnitIds: string[] = [];
  for (const unit of units) {
    if (unitIdSet.has(unit.id)) {
      duplicateUnitIds.push(unit.id);
    }
    unitIdSet.add(unit.id);
  }
  if (duplicateUnitIds.length > 0) {
    return fail(`Input mismatch: duplicate unit id(s) in units.json: ${duplicateUnitIds.join(", ")}`);
  }

  const churnById = new Map<string, number>();
  const extraInChurn: string[] = [];
  for (const entry of perUnit) {
    churnById.set(entry.id, entry.commitCount);
    if (!unitIdSet.has(entry.id)) {
      extraInChurn.push(entry.id);
    }
  }

  const missingInChurn: string[] = [];
  for (const unit of units) {
    if (!churnById.has(unit.id)) {
      missingInChurn.push(unit.id);
    }
  }

  if (missingInChurn.length > 0 || extraInChurn.length > 0) {
    const parts: string[] = [];
    if (missingInChurn.length > 0) {
      parts.push(`unit(s) missing from churn.json: ${missingInChurn.join(", ")}`);
    }
    if (extraInChurn.length > 0) {
      parts.push(`extra churn entry(s) not in units.json: ${extraInChurn.join(", ")}`);
    }
    return fail(`Input mismatch between units.json and churn.json: ${parts.join("; ")}`);
  }

  const top = intakeEnv.data.options.top;
  const result = rankUnits(units, churnById, top);

  for (const note of result.data.notes) {
    onNote(note);
  }

  ctx.write<RankData>("rank", {
    schemaVersion: 1,
    stage: "rank",
    status: result.status,
    reasons: result.reasons,
    data: result.data,
  });

  return { status: result.status, reasons: result.reasons };
}
