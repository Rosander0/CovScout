import { z } from "zod";
import {
  RepoRelativePathSchema,
  normalizeRepoRelativePath,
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
