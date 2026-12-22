import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CoverageRawData, StubsData } from "../adapters/types.ts";
import type { StageStatus, TestableUnit, UnitsData } from "../artifacts/schemas.ts";
import type { ArtifactName } from "../artifacts/schemas.ts";
import { HISTORY_MAX_ENTRIES, MAX_STUB_METHODS_PER_CLASS } from "../config/limits.ts";
import type { ChurnData } from "./churn.ts";
import type { IntakeData } from "./intake.ts";
import type { RankData } from "./rank.ts";
import type { StageContext } from "./registry.ts";

const MAX_LISTED_EXCLUDED = 20;
const HISTORY_TITLE = "# covscout history\n\n";

export interface ReportStageDeps {
  now?: () => Date;
}

export interface ReportInputs {
  readonly intake: IntakeData;
  readonly coverage: CoverageRawData;
  readonly coverageReasons: readonly string[];
  readonly units: UnitsData;
  readonly churn: ChurnData;
  readonly rank: RankData;
  readonly stubs: StubsData;
  /** Paths from stubs.written that exist on disk (the owner of "stubs written" truth for the report). */
  readonly verifiedStubPaths: ReadonlySet<string>;
  readonly stageStatuses: ReadonlyArray<{ stage: string; status: string; reasons: readonly string[] }>;
}

function cell(text: string): string {
  return text.replace(/\r?\n/g, " ").replace(/\|/g, "\\|");
}

function code(text: string): string {
  return `\`${text.replace(/`/g, "'")}\``;
}

function coverageText(unit: TestableUnit): string {
  const c = unit.coverage;
  if (c.status === "measured") {
    return `${(c.ratio * 100).toFixed(1)}% (${c.linesCovered}/${c.linesTotal} lines)`;
  }
  return `${c.status}: ${c.reason}`;
}

function table(header: readonly string[], rows: readonly (readonly string[])[]): string[] {
  return [
    `| ${header.join(" | ")} |`,
    `| ${header.map(() => "---").join(" | ")} |`,
    ...rows.map((r) => `| ${r.map(cell).join(" | ")} |`),
  ];
}

/** Pure: same inputs, same bytes. No clock, no filesystem. */
export function renderReport(inp: ReportInputs): string {
  const unitById = new Map(inp.units.units.map((u) => [u.id, u]));
  const rankingById = new Map(inp.rank.ranking.map((r) => [r.id, r]));
  const writtenById = new Map(inp.stubs.written.map((w) => [w.unitId, w]));
  const skippedStubById = new Map(inp.stubs.skipped.map((s) => [s.unitId, s]));
  const out: string[] = [];

  out.push("# covscout report", "");
  out.push(`- Repository: ${code(inp.intake.repo.input)}`);
  out.push(`- HEAD commit: ${code(inp.intake.repo.headCommit)}`);
  out.push(`- Language / build: ${inp.intake.language} / ${inp.intake.buildSystem.kind}`);
  out.push(
    `- Units analyzed: ${inp.rank.stats.units}; scored candidates: ${inp.rank.stats.candidates}; ` +
      `selected: ${inp.rank.stats.selected} of top ${inp.rank.top}`,
  );
  out.push("");

  out.push("## Pipeline status", "");
  out.push(
    ...table(
      ["Stage", "Status", "Reasons"],
      inp.stageStatuses.map((s) => [s.stage, s.status, s.reasons.join("; ") || "-"]),
    ),
  );
  out.push("");

  out.push("## Coverage run", "");
  const cov = inp.coverage;
  if (cov.mode === "unavailable") {
    out.push("**No coverage analysis was possible.** Nothing below is measured.", "");
    for (const r of inp.coverageReasons) out.push(`- ${r}`);
    if (cov.build.errorExcerpt.length > 0) {
      out.push("", "First error lines:", "", "```", ...cov.build.errorExcerpt, "```");
    }
    if (cov.build.forkDump !== null) {
      out.push("", "Forked JVM dump:", "", "```", ...cov.build.forkDump, "```");
    }
    out.push("", `Build log: ${code(cov.build.logPath)}`);
  } else {
    out.push(`- Tool: ${cov.tool.name} ${cov.tool.version}; strategy used: ${cov.build.strategy}`);
    out.push(`- JDK: ${cov.jdk.versionString ?? "unknown"}`);
    out.push(`- Reports: ${cov.reports.length}`);
    out.push(
      ...cov.build.attempts.map(
        (a, i) => `- Attempt ${i + 1}: ${a.strategy}, outcome ${a.outcome}, ${(a.durationMs / 1000).toFixed(1)}s`,
      ),
    );
  }
  out.push("");

  out.push("## Top coverage gaps", "");
  if (inp.rank.selected.length === 0) {
    out.push("No coverage gaps were selected (no scored candidate with a score above 0).");
  } else {
    const rows = inp.rank.selected.map((sel) => {
      const unit = unitById.get(sel.id);
      const rk = rankingById.get(sel.id);
      const w = writtenById.get(sel.id);
      let stub: string;
      if (w !== undefined) {
        const verified = inp.verifiedStubPaths.has(w.path);
        stub =
          `${w.className}: ${w.testMethods.length} method(s)` +
          (w.omittedMethods > 0 ? `, ${w.omittedMethods} more uncovered method(s) have no stub` : "") +
          (verified ? "" : " (FILE MISSING ON DISK)");
      } else if (sel.kind === "fallback") {
        stub = `no stub (not stub-eligible: ${unit?.stubEligibleReason ?? "unknown"})`;
      } else {
        stub = `no stub (${skippedStubById.get(sel.id)?.reason ?? "not written"})`;
      }
      return [
        String(sel.rank),
        code(unit?.qualifiedName ?? sel.id),
        sel.score.toFixed(3),
        unit === undefined ? "?" : coverageText(unit),
        String(rk?.commitCount ?? "?"),
        sel.kind,
        stub,
      ];
    });
    out.push(...table(["#", "Class", "Score", "Line coverage", "Commits", "Kind", "Stub"], rows));
  }
  out.push("");

  out.push("## Units without coverage data", "");
  if (inp.rank.unscored.length === 0) {
    out.push(
      inp.rank.stats.units === 0
        ? "None (no units were analyzed)."
        : "None: every unit has measured coverage.",
    );
  } else {
    out.push(
      `${inp.rank.unscored.length} unit(s) could not be scored, so they are not ranked. This is not the same as covered.`,
      "",
    );
    const first = inp.rank.unscored[0]!;
    const allShareReason =
      inp.rank.unscored.length > 1 &&
      inp.rank.unscored.every(
        (u) => u.coverageStatus === first.coverageStatus && u.reason === first.reason,
      );
    const hoistSharedReason =
      allShareReason && (inp.rank.unscored.length > 20 || first.reason.length > 80);

    if (hoistSharedReason) {
      out.push(`Shared reason (${code(first.coverageStatus)}): ${first.reason}`, "");
    }

    out.push(
      ...table(
        ["Class", "Coverage", "Reason"],
        inp.rank.unscored.map((u) => [
          code(unitById.get(u.id)?.qualifiedName ?? u.id),
          u.coverageStatus,
          hoistSharedReason ? "see above" : u.reason,
        ]),
      ),
    );
  }
  out.push("");

  out.push("## Candidates skipped during selection", "");
  if (inp.rank.skipped.length === 0) {
    out.push("None.");
  } else {
    out.push(
      ...table(
        ["Class", "Score", "Reason"],
        inp.rank.skipped.map((s) => [code(unitById.get(s.id)?.qualifiedName ?? s.id), s.score.toFixed(3), s.reason]),
      ),
    );
  }
  out.push("");

  out.push("## Stubs", "");
  const st = inp.stubs.stats;
  out.push(
    `- Files written: ${inp.stubs.written.length}; test methods written: ${st.methodsWritten}; ` +
      `uncovered methods without a stub because of the ${MAX_STUB_METHODS_PER_CLASS}-per-class cap: ${st.omittedMethods}`,
  );
  out.push(`- Test suffix: ${inp.stubs.environment.suffix}; license header copied: ${inp.stubs.environment.licenseHeader === null ? "no (none found in repo tests)" : "yes"}`);
  out.push("- Stubs are scaffolding: each is `@Disabled` and needs a maintainer to write the call and assertions.");
  out.push("");

  out.push("## Churn window", "");
  const ch = inp.churn;
  out.push(`- Counted from ${ch.history.effectiveSince} to the HEAD commit (${ch.window.headCommitDate}).`);
  out.push(
    `- Limits: last ${ch.window.months} months or ${ch.window.maxCommits} commits, whichever is shorter` +
      (ch.history.cappedByCommitLimit ? "; the commit limit is the one that applied." : "."),
  );
  out.push(`- Commits in window: ${ch.commitsInWindow}; commits in clone: ${ch.history.commitsInClone}`);
  out.push("");

  if (inp.units.excluded.length > 0) {
    out.push("## Classes excluded from analysis", "");
    out.push(`${inp.units.excluded.length} class(es) were excluded.`, "");
    out.push(
      ...table(
        ["Class", "Reason"],
        inp.units.excluded.slice(0, MAX_LISTED_EXCLUDED).map((e) => [code(e.className), e.reason]),
      ),
    );
    if (inp.units.excluded.length > MAX_LISTED_EXCLUDED) {
      out.push("", `...and ${inp.units.excluded.length - MAX_LISTED_EXCLUDED} more.`);
    }
    out.push("");
  }

  return `${out.join("\n").trimEnd()}\n`;
}

export function appendHistoryEntry(path: string, entry: string): void {
  const existing = existsSync(path) ? readFileSync(path, "utf8").replace(/\r\n/g, "\n") : "";
  const entries = existing.split(/^(?=## )/m).filter((e) => e.startsWith("## "));
  entries.push(entry);
  const kept = entries.slice(-HISTORY_MAX_ENTRIES).map((e) => e.trimEnd());
  writeFileSync(path, `${HISTORY_TITLE}${kept.join("\n\n")}\n`, "utf8");
}

export async function runReportStage(
  ctx: StageContext,
  deps: ReportStageDeps = {},
): Promise<StageStatus> {
  const failed = (reason: string): StageStatus => ({ status: "failed", reasons: [reason] });

  const loaded: Partial<Record<ArtifactName, { status: string; reasons: string[]; data: unknown }>> = {};
  const names: ArtifactName[] = ["intake", "coverage-raw", "units", "churn", "rank", "stubs"];
  for (const name of names) {
    let env;
    try {
      env = ctx.read(name);
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : String(err);
      return failed(`Cannot run report: failed to read ${name} artifact (${detail})`);
    }
    if (env.status === "failed" || env.data === undefined) {
      return failed(`Cannot run report: ${name} stage failed (${env.reasons.join("; ")})`);
    }
    loaded[name] = env as { status: string; reasons: string[]; data: unknown };
  }

  const get = <T>(name: ArtifactName): T => loaded[name]!.data as T;
  const intake = get<IntakeData>("intake");
  const units = get<UnitsData>("units");
  const stubs = get<StubsData>("stubs");
  const rank = get<RankData>("rank");
  const coverage = get<CoverageRawData>("coverage-raw");

  const verifiedStubPaths = new Set(
    stubs.written.filter((w) => existsSync(join(ctx.workdir, w.path))).map((w) => w.path),
  );

  const reasons: string[] = [];
  if (coverage.mode === "unavailable") {
    reasons.push("Coverage was unavailable, so no coverage analysis was possible");
  } else if (units.units.length === 0) {
    reasons.push("No units were found to analyze");
  }
  if (verifiedStubPaths.size !== stubs.written.length) {
    reasons.push(
      `stubs.json lists ${stubs.written.length} file(s) but only ${verifiedStubPaths.size} exist under the workdir`,
    );
  }

  const stageStatuses = names.map((name) => ({
    stage: name === "coverage-raw" ? "coverage" : name,
    status: loaded[name]!.status,
    reasons: loaded[name]!.reasons,
  }));

  const markdown = renderReport({
    intake,
    coverage,
    coverageReasons: loaded["coverage-raw"]!.reasons,
    units,
    churn: get<ChurnData>("churn"),
    rank,
    stubs,
    verifiedStubPaths,
    stageStatuses,
  });
  writeFileSync(join(ctx.workdir, "REPORT.md"), markdown, "utf8");

  if (ctx.options?.history === true || intake.options.history) {
    const written = stubs.written.filter((w) => verifiedStubPaths.has(w.path));
    const methods = written.reduce((sum, w) => sum + w.testMethods.length, 0);
    const date = (deps.now ?? (() => new Date()))().toISOString();
    appendHistoryEntry(
      join(ctx.workdir, "HISTORY.md"),
      [
        `## ${date} ${intake.repo.input}`,
        `- HEAD: ${intake.repo.headCommit}`,
        `- Report status: ${reasons.length > 0 ? "degraded" : "ok"}`,
        `- Coverage: ${coverage.mode}`,
        `- Units analyzed: ${rank.stats.units}; selected: ${rank.stats.selected}`,
        `- Stubs written: ${written.length} file(s), ${methods} method(s)`,
      ].join("\n"),
    );
  }

  return reasons.length > 0 ? { status: "degraded", reasons } : { status: "ok", reasons: [] };
}
