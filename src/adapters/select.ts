import type { ProcessRunner } from "../process/run.ts";
import { createJavaCoverageAdapter } from "./java/coverage.ts";
import { createJavaStubAdapter } from "./java/stubs.ts";
import { createJavaUnitExtractor } from "./java/units.ts";
import type { CoverageAdapter, StubAdapter, UnitExtractor } from "./types.ts";

export function selectCoverageAdapter(
  language: string,
  run?: ProcessRunner,
): CoverageAdapter {
  if (language === "java") {
    return createJavaCoverageAdapter(run);
  }
  throw new Error(`Unsupported language for coverage stage: "${language}"`);
}

export function selectUnitExtractor(language: string): UnitExtractor {
  if (language === "java") {
    return createJavaUnitExtractor();
  }
  throw new Error(`Unsupported language for units stage: "${language}"`);
}

export function selectStubAdapter(language: string): StubAdapter {
  if (language === "java") {
    return createJavaStubAdapter();
  }
  throw new Error(`Unsupported language for stubs stage: "${language}"`);
}
