import { z } from "zod";
import {
  RepoRelativePathSchema,
  UnitIdSchema,
  normalizeRepoRelativePath,
  type TestableUnit,
  type UnitMethod,
  type UnitsData,
} from "../artifacts/schemas.ts";
import type { IntakeData } from "../stages/intake.ts";

const ModulePathSchema = z.string().superRefine((val, ctx) => {
  if (val === ".") return;
  if (val.includes("\\")) {
    ctx.addIssue({
      code: "custom",
      message: `Module path must use POSIX separators: "${val}"`,
    });
    return;
  }
  try {
    const normalized = normalizeRepoRelativePath(val);
    if (normalized !== val) {
      ctx.addIssue({
        code: "custom",
        message: `Module path is not normalized: "${val}"`,
      });
    }
  } catch (err: unknown) {
    ctx.addIssue({
      code: "custom",
      message: err instanceof Error ? err.message : "Invalid module path",
    });
  }
});

export const CoverageReportEntrySchema = z.object({
  format: z.literal("jacoco-xml"),
  path: RepoRelativePathSchema,
  module: ModulePathSchema,
});

export type CoverageReportEntry = z.infer<typeof CoverageReportEntrySchema>;

export const COVERAGE_STRATEGIES = ["inject", "repo-agent"] as const;
export const CoverageStrategySchema = z.enum(COVERAGE_STRATEGIES);
export type CoverageStrategy = z.infer<typeof CoverageStrategySchema>;

export const COVERAGE_ATTEMPT_OUTCOMES = [
  "ok",
  "agent-clash",
  "fork-crash",
  "unsupported-class-file",
  "no-data",
  "build-failed",
  "timeout",
] as const;
export const CoverageAttemptOutcomeSchema = z.enum(COVERAGE_ATTEMPT_OUTCOMES);
export type CoverageAttemptOutcome = z.infer<typeof CoverageAttemptOutcomeSchema>;

export const CoverageAttemptSchema = z.object({
  strategy: CoverageStrategySchema,
  argv: z.array(z.string().min(1)).min(1),
  exitCode: z.number().int().nullable(),
  timedOut: z.boolean(),
  durationMs: z.number().min(0),
  truncated: z.boolean(),
  logPath: z.string().min(1),
  outcome: CoverageAttemptOutcomeSchema,
});

export type CoverageAttempt = z.infer<typeof CoverageAttemptSchema>;

export const CoverageRawDataSchema = z
  .object({
    mode: z.enum(["jacoco", "unavailable"]),
    tool: z.object({
      name: z.literal("jacoco"),
      version: z.string().min(1),
    }),
    jdk: z.object({
      versionString: z.string().min(1).nullable(),
    }),
    build: z.object({
      kind: z.enum(["maven", "gradle"]),
      strategy: CoverageStrategySchema,
      argv: z.array(z.string().min(1)).min(1),
      exitCode: z.number().int().nullable(),
      timedOut: z.boolean(),
      durationMs: z.number().min(0),
      truncated: z.boolean(),
      logPath: z.string().min(1),
      errorExcerpt: z.array(z.string()).max(15),
      forkDump: z.array(z.string()).max(20).nullable(),
      logTail: z.array(z.string()).max(15),
      attempts: z.array(CoverageAttemptSchema).min(1).max(2),
    }),
    reports: z.array(CoverageReportEntrySchema),
    execFiles: z.array(RepoRelativePathSchema),
  })
  .superRefine((val, ctx) => {
    if (val.mode === "jacoco" && val.reports.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["reports"],
        message: 'mode "jacoco" requires a non-empty reports array',
      });
    }
    if (val.mode === "unavailable" && val.reports.length > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["reports"],
        message: 'mode "unavailable" requires an empty reports array',
      });
    }

    const lastAttempt = val.build.attempts[val.build.attempts.length - 1];
    if (lastAttempt !== undefined) {
      if (val.build.strategy !== lastAttempt.strategy) {
        ctx.addIssue({
          code: "custom",
          path: ["build", "strategy"],
          message: `build.strategy ("${val.build.strategy}") must match final attempt strategy ("${lastAttempt.strategy}")`,
        });
      }
      if (val.build.logPath !== lastAttempt.logPath) {
        ctx.addIssue({
          code: "custom",
          path: ["build", "logPath"],
          message: "build.logPath must match final attempt logPath",
        });
      }
      if (val.build.exitCode !== lastAttempt.exitCode) {
        ctx.addIssue({
          code: "custom",
          path: ["build", "exitCode"],
          message: "build.exitCode must match final attempt exitCode",
        });
      }
      if (val.build.timedOut !== lastAttempt.timedOut) {
        ctx.addIssue({
          code: "custom",
          path: ["build", "timedOut"],
          message: "build.timedOut must match final attempt timedOut",
        });
      }
      if (val.build.truncated !== lastAttempt.truncated) {
        ctx.addIssue({
          code: "custom",
          path: ["build", "truncated"],
          message: "build.truncated must match final attempt truncated",
        });
      }
      if (lastAttempt.outcome === "ok" && val.build.errorExcerpt.length > 0) {
        ctx.addIssue({
          code: "custom",
          path: ["build", "errorExcerpt"],
          message: 'build.errorExcerpt must be empty when final attempt outcome is "ok"',
        });
      }
      if (lastAttempt.outcome !== "ok" && val.build.errorExcerpt.length === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["build", "errorExcerpt"],
          message: `build.errorExcerpt must be non-empty when final attempt outcome is "${lastAttempt.outcome}"`,
        });
      }
    }
  });

export type CoverageRawData = z.infer<typeof CoverageRawDataSchema>;

export interface CoverageAdapterInput {
  readonly workdir: string;
  readonly intake: IntakeData;
  readonly logPath: string;
}

export interface CoverageAdapterOutput {
  readonly status: "ok" | "degraded";
  readonly reasons: string[];
  readonly data: CoverageRawData;
}

export interface CoverageAdapter {
  readonly language: string;
  run(input: CoverageAdapterInput): Promise<CoverageAdapterOutput>;
}

export interface UnitExtractorInput {
  readonly workdir: string;
  readonly intake: IntakeData;
  readonly coverageRaw: CoverageRawData;
  readonly coverageReasons?: readonly string[];
}

export interface UnitExtractorOutput {
  readonly status: "ok" | "degraded" | "failed";
  readonly reasons: string[];
  readonly data?: UnitsData;
}

export interface UnitExtractor {
  readonly language: string;
  extract(input: UnitExtractorInput): Promise<UnitExtractorOutput>;
}

export const StubJunitCountsSchema = z.object({
  jupiterFiles: z.number().int().min(0),
  junit4Files: z.number().int().min(0),
  testngFiles: z.number().int().min(0),
  testFilesScanned: z.number().int().min(0),
});
export type StubJunitCounts = z.infer<typeof StubJunitCountsSchema>;

export const StubEnvironmentSchema = z.object({
  indent: z.string().min(1),
  suffix: z.string().min(1),
  licenseHeader: z.string().min(1).nullable(),
  junit: StubJunitCountsSchema,
});
export type StubEnvironment = z.infer<typeof StubEnvironmentSchema>;

export const StubTargetMethodSchema = z.object({
  owner: z.string().min(1),
  name: z.string().min(1),
  descriptor: z.string().min(1),
});
export type StubTargetMethod = z.infer<typeof StubTargetMethodSchema>;

export const WrittenStubSchema = z
  .object({
    unitId: UnitIdSchema,
    path: RepoRelativePathSchema,
    className: z.string().min(1),
    testMethods: z.array(z.string().min(1)).min(1),
    targetMethods: z.array(StubTargetMethodSchema).min(1),
    omittedMethods: z.number().int().min(0),
  })
  .superRefine((val, ctx) => {
    if (!val.path.startsWith("stubs/")) {
      ctx.addIssue({
        code: "custom",
        path: ["path"],
        message: `Written stub path must start with "stubs/": "${val.path}"`,
      });
    }
    if (val.testMethods.length !== val.targetMethods.length) {
      ctx.addIssue({
        code: "custom",
        path: ["testMethods"],
        message: `testMethods.length (${val.testMethods.length}) must equal targetMethods.length (${val.targetMethods.length})`,
      });
    }
  });
export type WrittenStub = z.infer<typeof WrittenStubSchema>;

export const SkippedStubSchema = z.object({
  unitId: UnitIdSchema,
  reason: z.string().min(1),
});
export type SkippedStub = z.infer<typeof SkippedStubSchema>;

export const StubsStatsSchema = z.object({
  selectedEligible: z.number().int().min(0),
  filesWritten: z.number().int().min(0),
  methodsWritten: z.number().int().min(0),
  omittedMethods: z.number().int().min(0),
});
export type StubsStats = z.infer<typeof StubsStatsSchema>;

export const StubsDataSchema = z
  .object({
    stubsDir: z.literal("stubs"),
    environment: StubEnvironmentSchema,
    written: z.array(WrittenStubSchema),
    skipped: z.array(SkippedStubSchema),
    stats: StubsStatsSchema,
  })
  .superRefine((val, ctx) => {
    if (val.stats.filesWritten !== val.written.length) {
      ctx.addIssue({
        code: "custom",
        path: ["stats", "filesWritten"],
        message: `stats.filesWritten (${val.stats.filesWritten}) must equal written.length (${val.written.length})`,
      });
    }
    const methodsWritten = val.written.reduce((sum, w) => sum + w.testMethods.length, 0);
    if (val.stats.methodsWritten !== methodsWritten) {
      ctx.addIssue({
        code: "custom",
        path: ["stats", "methodsWritten"],
        message: `stats.methodsWritten (${val.stats.methodsWritten}) must equal total testMethods (${methodsWritten})`,
      });
    }
    const omittedTotal = val.written.reduce((sum, w) => sum + w.omittedMethods, 0);
    if (val.stats.omittedMethods !== omittedTotal) {
      ctx.addIssue({
        code: "custom",
        path: ["stats", "omittedMethods"],
        message: `stats.omittedMethods (${val.stats.omittedMethods}) must equal total omittedMethods (${omittedTotal})`,
      });
    }
    if (val.stats.selectedEligible !== val.written.length + val.skipped.length) {
      ctx.addIssue({
        code: "custom",
        path: ["stats", "selectedEligible"],
        message: `stats.selectedEligible (${val.stats.selectedEligible}) must equal written.length + skipped.length (${val.written.length + val.skipped.length})`,
      });
    }

    const seenPaths = new Set<string>();
    const seenUnitIds = new Set<string>();
    for (let i = 0; i < val.written.length; i++) {
      const w = val.written[i]!;
      const lowerPath = w.path.toLowerCase();
      if (seenPaths.has(lowerPath)) {
        ctx.addIssue({
          code: "custom",
          path: ["written", i, "path"],
          message: `Duplicate written stub path (case-insensitive): "${w.path}"`,
        });
      }
      seenPaths.add(lowerPath);

      if (seenUnitIds.has(w.unitId)) {
        ctx.addIssue({
          code: "custom",
          path: ["written", i, "unitId"],
          message: `Duplicate unitId in written: "${w.unitId}"`,
        });
      }
      seenUnitIds.add(w.unitId);
    }

    for (let i = 0; i < val.skipped.length; i++) {
      const s = val.skipped[i]!;
      if (seenUnitIds.has(s.unitId)) {
        ctx.addIssue({
          code: "custom",
          path: ["skipped", i, "unitId"],
          message: `Duplicate unitId across written/skipped: "${s.unitId}"`,
        });
      }
      seenUnitIds.add(s.unitId);
    }
  });

export type StubsData = z.infer<typeof StubsDataSchema>;

export interface RenderedStub {
  readonly relPath: string;
  readonly className: string;
  readonly content: string;
  readonly testMethodNames: string[];
}

export interface StubAdapter {
  readonly language: string;
  detectEnvironment(clonePath: string): StubEnvironment;
  renderStub(
    unit: TestableUnit,
    methods: readonly UnitMethod[],
    environment: StubEnvironment,
    disambiguator?: number,
  ): RenderedStub;
}
