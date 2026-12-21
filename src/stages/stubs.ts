import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { selectStubAdapter } from "../adapters/select.ts";
import {
  StubsDataSchema,
  type RenderedStub,
  type SkippedStub,
  type StubAdapter,
  type StubsData,
  type WrittenStub,
} from "../adapters/types.ts";
import {
  normalizeRepoRelativePath,
  type StageStatus,
  type UnitMethod,
  type UnitsData,
} from "../artifacts/schemas.ts";
import {
  artifactFilePath,
  defaultArtifactRegistry,
  readArtifact,
} from "../artifacts/store.ts";
import { MAX_STUB_METHODS_PER_CLASS } from "../config/limits.ts";
import type { IntakeData } from "./intake.ts";
import type { RankData } from "./rank.ts";
import type { StageContext } from "./registry.ts";

export { StubsDataSchema, type StubsData };

defaultArtifactRegistry.register("stubs", StubsDataSchema);

export type AtomicFileWriter = (absPath: string, content: string) => void;

export interface StubsStageDeps {
  selectAdapter?: (language: string) => StubAdapter;
  writeFileAtomic?: AtomicFileWriter;
}

function writeFileAtomicDefault(absPath: string, content: string): void {
  const parent = dirname(absPath);
  mkdirSync(parent, { recursive: true });
  const tmpPath = join(
    parent,
    `.covscout-stub.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    writeFileSync(tmpPath, content, "utf8");
    renameSync(tmpPath, absPath);
  } catch (err: unknown) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Best-effort cleanup of temp file.
    }
    throw err;
  }
}

function isStrictlyInsideDir(rootDir: string, candidatePath: string): boolean {
  const rel = relative(rootDir, candidatePath);
  if (rel.length === 0) return false;
  if (rel === ".." || rel.startsWith("../") || rel.startsWith("..\\")) return false;
  if (isAbsolute(rel)) return false;
  return true;
}

function listFilesUnderStubsDir(stubsRoot: string): string[] {
  const files: string[] = [];
  if (!existsSync(stubsRoot)) return files;

  const walk = (absDir: string, relPrefix: string): void => {
    const entries = readdirSync(absDir, { withFileTypes: true });
    for (const entry of entries) {
      const absPath = join(absDir, entry.name);
      const relPath = relPrefix.length > 0 ? `${relPrefix}/${entry.name}` : `stubs/${entry.name}`;
      if (entry.isDirectory()) {
        walk(absPath, relPath);
      } else {
        files.push(relPath);
      }
    }
  };

  walk(stubsRoot, "");
  files.sort((a, b) => a.localeCompare(b));
  return files;
}

function pruneEmptyDirsUnder(rootDir: string): void {
  if (!existsSync(rootDir)) return;
  const prune = (dir: string): boolean => {
    const entries = readdirSync(dir, { withFileTypes: true });
    let empty = true;
    for (const entry of entries) {
      const child = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (prune(child)) {
          try {
            rmdirSync(child);
          } catch {
            empty = false;
          }
        } else {
          empty = false;
        }
      } else {
        empty = false;
      }
    }
    return empty;
  };
  prune(rootDir);
}

function missedLinesForMethod(m: UnitMethod): number {
  if (m.coverage.status !== "measured") return 0;
  return Math.max(0, m.coverage.linesTotal - m.coverage.linesCovered);
}

function sortStubbableMethods(methods: readonly UnitMethod[]): UnitMethod[] {
  return [...methods].sort((a, b) => {
    const missedDiff = missedLinesForMethod(b) - missedLinesForMethod(a);
    if (missedDiff !== 0) return missedDiff;
    const nameDiff = a.name.localeCompare(b.name);
    if (nameDiff !== 0) return nameDiff;
    return a.descriptor.localeCompare(b.descriptor);
  });
}

export async function runStubsStage(
  ctx: StageContext,
  deps: StubsStageDeps = {},
): Promise<StageStatus> {
  const fail = (reasons: string[]): StageStatus => {
    ctx.write<StubsData>("stubs", {
      schemaVersion: 1,
      stage: "stubs",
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
    return fail([`Cannot run stubs: failed to read intake artifact (${detail})`]);
  }
  if (intakeEnv.status === "failed") {
    return fail([`Cannot run stubs: intake stage failed (${intakeEnv.reasons.join("; ")})`]);
  }

  let unitsEnv;
  try {
    unitsEnv = ctx.read<UnitsData>("units");
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    return fail([`Cannot run stubs: failed to read units artifact (${detail})`]);
  }
  if (unitsEnv.status === "failed") {
    return fail([`Cannot run stubs: units stage failed (${unitsEnv.reasons.join("; ")})`]);
  }

  let rankEnv;
  try {
    rankEnv = ctx.read<RankData>("rank");
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    return fail([`Cannot run stubs: failed to read rank artifact (${detail})`]);
  }
  if (rankEnv.status === "failed") {
    return fail([`Cannot run stubs: rank stage failed (${rankEnv.reasons.join("; ")})`]);
  }

  const intake = intakeEnv.data;
  const cloneDir = intake.repo.localPath;
  if (!existsSync(cloneDir) || !statSync(cloneDir).isDirectory()) {
    return fail([`Cannot run stubs: clone directory is missing at "${cloneDir}"`]);
  }

  const selectAdapter = deps.selectAdapter ?? selectStubAdapter;
  let adapter: StubAdapter;
  try {
    adapter = selectAdapter(intake.language);
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    return fail([`Cannot run stubs: ${detail}`]);
  }

  const stubsRoot = resolve(ctx.workdir, "stubs");
  const existingStubFiles = listFilesUnderStubsDir(stubsRoot);

  if (existingStubFiles.length > 0) {
    const prevArtifactPath = artifactFilePath(ctx.workdir, "stubs");
    const ownedLower = new Set<string>();
    const ownedFilesToDelete: string[] = [];

    if (existsSync(prevArtifactPath)) {
      try {
        const prevEnv = readArtifact<StubsData>(ctx.workdir, "stubs");
        if (prevEnv.status !== "failed" && prevEnv.data !== undefined) {
          for (const w of prevEnv.data.written) {
            ownedLower.add(w.path.toLowerCase());
            ownedFilesToDelete.push(w.path);
          }
        }
      } catch {
        // Treat unreadable/invalid previous stubs.json as owning nothing.
      }
    }

    const foreign = existingStubFiles.filter((relPath) => !ownedLower.has(relPath.toLowerCase()));
    if (foreign.length > 0) {
      return fail([
        `Cannot run stubs: "${stubsRoot}" contains file(s) not owned by previous stubs.json (${foreign.slice(0, 5).join(", ")})`,
      ]);
    }

    // Delete only the files listed in previous stubs.json.
    for (const relPath of ownedFilesToDelete) {
      const absPath = resolve(ctx.workdir, relPath);
      if (isStrictlyInsideDir(stubsRoot, absPath) && existsSync(absPath)) {
        rmSync(absPath, { force: true });
      }
    }
    pruneEmptyDirsUnder(stubsRoot);
  }

  const environment = adapter.detectEnvironment(cloneDir);
  const writeAtomic = deps.writeFileAtomic ?? writeFileAtomicDefault;

  const unitsById = new Map(unitsEnv.data.units.map((u) => [u.id, u]));
  const eligibleSelected = rankEnv.data.selected.filter((s) => s.kind === "eligible");

  const written: WrittenStub[] = [];
  const skipped: SkippedStub[] = [];
  const seenUnitIds = new Set<string>();
  const usedPathsLower = new Set<string>();
  let usedUnmapped = false;

  for (const sel of eligibleSelected) {
    if (seenUnitIds.has(sel.id)) {
      continue;
    }
    seenUnitIds.add(sel.id);

    const unit = unitsById.get(sel.id);
    if (unit === undefined) {
      skipped.push({ unitId: sel.id, reason: "unit not found in units artifact" });
      continue;
    }

    const stubbable = sortStubbableMethods(unit.methods.filter((m) => m.stubbable));
    if (stubbable.length === 0) {
      skipped.push({ unitId: sel.id, reason: "no stubbable methods" });
      continue;
    }

    const chosenMethods = stubbable.slice(0, MAX_STUB_METHODS_PER_CLASS);
    const omittedMethods = stubbable.length - chosenMethods.length;

    const toValidatedStubRelPath = (relPath: string): string => {
      if (relPath.includes("\\")) {
        throw new Error(`Stub path must use POSIX separators: "${relPath}"`);
      }
      const cleanRel = normalizeRepoRelativePath(relPath);
      return normalizeRepoRelativePath(`stubs/${cleanRel}`);
    };

    let rendered: RenderedStub;
    let fullRelPath: string;
    try {
      rendered = adapter.renderStub(unit, chosenMethods, environment);
      fullRelPath = toValidatedStubRelPath(rendered.relPath);

      let disambiguator = 2;
      while (usedPathsLower.has(fullRelPath.toLowerCase())) {
        rendered = adapter.renderStub(unit, chosenMethods, environment, disambiguator);
        fullRelPath = toValidatedStubRelPath(rendered.relPath);
        disambiguator++;
      }
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : String(err);
      skipped.push({ unitId: sel.id, reason: detail });
      continue;
    }

    if (!fullRelPath.startsWith("stubs/")) {
      skipped.push({
        unitId: sel.id,
        reason: `resolved stub path escapes stubs directory: "${fullRelPath}"`,
      });
      continue;
    }

    const absTarget = resolve(ctx.workdir, fullRelPath);
    if (!isStrictlyInsideDir(stubsRoot, absTarget)) {
      skipped.push({
        unitId: sel.id,
        reason: `resolved stub path escapes stubs directory: "${absTarget}"`,
      });
      continue;
    }

    try {
      writeAtomic(absTarget, rendered.content);
      if (!existsSync(absTarget) || !statSync(absTarget).isFile()) {
        throw new Error(`stub file not found on disk after write: "${absTarget}"`);
      }
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : String(err);
      skipped.push({ unitId: sel.id, reason: `failed to write stub file: ${detail}` });
      continue;
    }

    usedPathsLower.add(fullRelPath.toLowerCase());
    if (rendered.relPath.startsWith("unmapped/")) {
      usedUnmapped = true;
    }

    written.push({
      unitId: sel.id,
      path: fullRelPath,
      className: rendered.className,
      testMethods: [...rendered.testMethodNames],
      targetMethods: chosenMethods.map((m) => ({
        owner: m.owner,
        name: m.name,
        descriptor: m.descriptor,
      })),
      omittedMethods,
    });
  }

  const stats = {
    selectedEligible: seenUnitIds.size,
    filesWritten: written.length,
    methodsWritten: written.reduce((sum, w) => sum + w.testMethods.length, 0),
    omittedMethods: written.reduce((sum, w) => sum + w.omittedMethods, 0),
  };

  const reasons: string[] = [];
  if (stats.selectedEligible === 0) {
    reasons.push("No eligible units selected for stub generation");
  }
  for (const s of skipped) {
    reasons.push(`Skipped ${s.unitId}: ${s.reason}`);
  }
  if (usedUnmapped) {
    reasons.push(
      "One or more stubs used the unmapped/ layout because sourceFile had no src/main/java segment",
    );
  }
  if (environment.junit.testFilesScanned > 0 && environment.junit.jupiterFiles === 0) {
    reasons.push(
      `JUnit 5 (org.junit.jupiter) was not detected in ${environment.junit.testFilesScanned} scanned test file(s); generated stubs may not compile`,
    );
  }

  const status = reasons.length === 0 ? "ok" : "degraded";
  const data: StubsData = {
    stubsDir: "stubs",
    environment,
    written,
    skipped,
    stats,
  };

  ctx.write<StubsData>("stubs", {
    schemaVersion: 1,
    stage: "stubs",
    status,
    reasons,
    data,
  });

  return { status, reasons };
}
