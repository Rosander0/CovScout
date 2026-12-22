import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { SaxesParser, type SaxesTagPlain } from "saxes";
import {
  makeUnitId,
  type Coverage,
  type ExcludedClass,
  type NotStubbableReason,
  type TestableUnit,
  type UnitMethod,
  type UnitsData,
} from "../../artifacts/schemas.ts";
import type {
  UnitExtractor,
  UnitExtractorInput,
  UnitExtractorOutput,
} from "../types.ts";

const SKIP_DIR_NAMES = new Set([".git", "target", "build", "node_modules"]);
const TEST_SOURCE_ROOTS = new Set([
  "src/test",
  "src/integrationTest",
  "src/it",
  "src/testFixtures",
  "src/functionalTest",
  "src/e2eTest",
  "src/jcstress",
  "src/jmh",
  "src/benchmark",
  "src/benchmarks",
]);
const MAX_SOURCE_WALK_DEPTH = 30;
const MAX_SOURCE_WALK_ENTRIES = 200_000;

interface ParsedLineCounter {
  missed: number;
  covered: number;
}

interface ParsedMethod {
  name: string;
  descriptor: string;
  line: number | undefined;
  lineCounter: ParsedLineCounter | undefined;
}

interface ParsedClass {
  name: string;
  sourceFilename: string | undefined;
  lineCounter: ParsedLineCounter | undefined;
  methods: ParsedMethod[];
}

export interface ParsedJacocoReport {
  classes: ParsedClass[];
}

export class JacocoXmlParseError extends Error {
  readonly filePath: string;
  readonly line: number;
  readonly column: number;

  constructor(filePath: string, line: number, column: number, detail: string) {
    super(`Failed to parse JaCoCo XML "${filePath}" at line ${line}, column ${column}: ${detail}`);
    this.name = "JacocoXmlParseError";
    this.filePath = filePath;
    this.line = line;
    this.column = column;
  }
}

function getAttr(tag: SaxesTagPlain, name: string): string | undefined {
  const val = tag.attributes[name];
  return typeof val === "string" ? val : undefined;
}

function parseNonNegInt(raw: string | undefined): number | undefined {
  if (raw === undefined || !/^\d+$/.test(raw)) return undefined;
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) ? n : undefined;
}

/**
 * Streams a JaCoCo XML report using saxes without loading external DTDs or building a DOM.
 * Skips <sourcefile> and <line> elements and reads only LINE counters on classes and methods.
 */
export function parseJacocoXmlFile(
  absFilePath: string,
  displayPath: string = absFilePath,
): Promise<ParsedJacocoReport> {
  return new Promise<ParsedJacocoReport>((resolve, reject) => {
    const parser = new SaxesParser({ xmlns: false });
    const classes: ParsedClass[] = [];

    let sawRoot = false;
    let inSourceFile = false;
    let currentClass: ParsedClass | null = null;
    let currentMethod: ParsedMethod | null = null;
    let failed = false;

    const stream = createReadStream(absFilePath, { encoding: "utf8", highWaterMark: 64 * 1024 });

    const failParse = (detail: string, line = parser.line, column = parser.column): void => {
      if (failed) return;
      failed = true;
      stream.destroy();
      reject(new JacocoXmlParseError(displayPath, line, column, detail));
    };

    // Ignore DOCTYPE declarations completely without fetching any external DTD.
    parser.on("doctype", () => {});

    parser.on("error", (err: Error) => {
      failParse(err.message, parser.line, parser.column);
    });

    parser.on("opentag", (tag: SaxesTagPlain) => {
      if (failed) return;

      if (!sawRoot) {
        sawRoot = true;
        if (tag.name !== "report") {
          failParse(`expected root element <report>, found <${tag.name}>`);
          return;
        }
      }

      if (tag.name === "sourcefile") {
        inSourceFile = true;
        return;
      }
      if (inSourceFile || tag.name === "line") {
        return;
      }

      if (tag.name === "class") {
        const className = getAttr(tag, "name");
        if (className === undefined || className.length === 0) {
          failParse("<class> element is missing required name attribute");
          return;
        }
        const sourceFilename = getAttr(tag, "sourcefilename");
        currentClass = {
          name: className,
          sourceFilename: sourceFilename !== undefined && sourceFilename.length > 0 ? sourceFilename : undefined,
          lineCounter: undefined,
          methods: [],
        };
        currentMethod = null;
        return;
      }

      if (tag.name === "method" && currentClass !== null) {
        const methodName = getAttr(tag, "name");
        const desc = getAttr(tag, "desc");
        if (methodName === undefined || methodName.length === 0 || desc === undefined || desc.length === 0) {
          failParse(`<method> in class "${currentClass.name}" is missing name or desc attribute`);
          return;
        }
        const line = parseNonNegInt(getAttr(tag, "line"));
        currentMethod = {
          name: methodName,
          descriptor: desc,
          line,
          lineCounter: undefined,
        };
        return;
      }

      if (tag.name === "counter" && currentClass !== null) {
        if (getAttr(tag, "type") !== "LINE") return;
        const missed = parseNonNegInt(getAttr(tag, "missed"));
        const covered = parseNonNegInt(getAttr(tag, "covered"));
        if (missed === undefined || covered === undefined) {
          failParse(`<counter type="LINE"> in class "${currentClass.name}" has invalid missed/covered`);
          return;
        }
        const counter: ParsedLineCounter = { missed, covered };
        if (currentMethod !== null) {
          currentMethod.lineCounter = counter;
        } else {
          currentClass.lineCounter = counter;
        }
      }
    });

    parser.on("closetag", (tag: SaxesTagPlain) => {
      if (failed) return;

      if (tag.name === "sourcefile") {
        inSourceFile = false;
        return;
      }
      if (inSourceFile || tag.name === "line") {
        return;
      }

      if (tag.name === "method" && currentClass !== null && currentMethod !== null) {
        currentClass.methods.push(currentMethod);
        currentMethod = null;
        return;
      }

      if (tag.name === "class" && currentClass !== null) {
        classes.push(currentClass);
        currentClass = null;
        currentMethod = null;
      }
    });

    stream.on("data", (chunk: string | Buffer) => {
      if (failed) return;
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      parser.write(text);
    });

    stream.on("error", (err: Error) => {
      failParse(err.message, parser.line, parser.column);
    });

    stream.on("end", () => {
      if (failed) return;
      try {
        parser.close();
      } catch (err: unknown) {
        failParse(err instanceof Error ? err.message : String(err), parser.line, parser.column);
        return;
      }
      if (!failed) {
        if (!sawRoot) {
          failParse("XML document is empty");
          return;
        }
        resolve({ classes });
      }
    });
  });
}

function splitJvmName(jvmName: string): {
  jvmPackage: string;
  simpleName: string;
  isNested: boolean;
  topLevelSimpleName: string;
  topLevelJvmName: string | null;
} {
  const lastSlash = jvmName.lastIndexOf("/");
  const jvmPackage = lastSlash === -1 ? "" : jvmName.slice(0, lastSlash);
  const simpleName = lastSlash === -1 ? jvmName : jvmName.slice(lastSlash + 1);
  const dollarIdx = simpleName.indexOf("$");

  if (dollarIdx === -1) {
    return {
      jvmPackage,
      simpleName,
      isNested: false,
      topLevelSimpleName: simpleName,
      topLevelJvmName: jvmName,
    };
  }

  if (dollarIdx === 0) {
    return {
      jvmPackage,
      simpleName,
      isNested: true,
      topLevelSimpleName: "",
      topLevelJvmName: null,
    };
  }

  const topLevelSimpleName = simpleName.slice(0, dollarIdx);
  const topLevelJvmName =
    jvmPackage.length > 0 ? `${jvmPackage}/${topLevelSimpleName}` : topLevelSimpleName;
  return {
    jvmPackage,
    simpleName,
    isNested: true,
    topLevelSimpleName,
    topLevelJvmName,
  };
}

function buildCoverage(counter: ParsedLineCounter | undefined): Coverage {
  if (counter === undefined) {
    return { status: "unmeasured", reason: "no_executable_code" };
  }
  const linesTotal = counter.covered + counter.missed;
  if (linesTotal <= 0) {
    return { status: "unmeasured", reason: "no_executable_code" };
  }
  return {
    status: "measured",
    linesCovered: counter.covered,
    linesTotal,
    ratio: counter.covered / linesTotal,
  };
}

function classifyMethod(
  owner: string,
  topLevelJvmName: string,
  method: ParsedMethod,
): UnitMethod {
  const coverage = buildCoverage(method.lineCounter);
  let notStubbableReason: NotStubbableReason | undefined;

  if (owner !== topLevelJvmName) {
    notStubbableReason = "declared in nested class";
  } else if (method.name === "<init>") {
    notStubbableReason = "constructor";
  } else if (method.name === "<clinit>") {
    notStubbableReason = "static initializer";
  } else if (method.name.startsWith("lambda$") || method.name.startsWith("access$")) {
    notStubbableReason = "lambda or synthetic";
  } else if (coverage.status !== "measured") {
    notStubbableReason = "no line data";
  } else if (coverage.linesCovered === coverage.linesTotal) {
    notStubbableReason = "fully covered";
  } else if (coverage.linesCovered > 0) {
    notStubbableReason = "partially covered";
  }

  const result: UnitMethod = {
    owner,
    name: method.name,
    descriptor: method.descriptor,
    coverage,
    stubbable: notStubbableReason === undefined,
  };
  if (method.line !== undefined) {
    result.line = method.line;
  }
  if (notStubbableReason !== undefined) {
    result.notStubbableReason = notStubbableReason;
  }
  return result;
}

function isTestSourcePath(moduleRelPosix: string): boolean {
  if (TEST_SOURCE_ROOTS.has(moduleRelPosix)) return true;
  for (const root of TEST_SOURCE_ROOTS) {
    if (moduleRelPosix.endsWith(`/${root}`)) return true;
  }
  return false;
}

function isRegularFile(absPath: string): boolean {
  try {
    return statSync(absPath).isFile();
  } catch {
    return false;
  }
}

class ModuleSourceResolver {
  private readonly cloneRoot: string;
  private readonly moduleFileCache = new Map<string, string[]>();

  constructor(cloneRoot: string) {
    this.cloneRoot = cloneRoot;
  }

  private getModuleFiles(moduleRel: string): string[] {
    const cached = this.moduleFileCache.get(moduleRel);
    if (cached !== undefined) return cached;

    const moduleAbs = moduleRel === "." ? this.cloneRoot : join(this.cloneRoot, moduleRel);
    const files: string[] = [];
    let visited = 0;

    const walk = (absDir: string, relPrefix: string, depth: number): void => {
      if (depth > MAX_SOURCE_WALK_DEPTH || visited >= MAX_SOURCE_WALK_ENTRIES) return;

      let entries;
      try {
        entries = readdirSync(absDir, { withFileTypes: true });
      } catch {
        return;
      }

      for (const entry of entries) {
        if (visited >= MAX_SOURCE_WALK_ENTRIES) return;
        visited++;

        if (entry.isSymbolicLink()) continue;

        const relPosix = relPrefix.length > 0 ? `${relPrefix}/${entry.name}` : entry.name;
        const absPath = join(absDir, entry.name);

        if (entry.isDirectory()) {
          if (SKIP_DIR_NAMES.has(entry.name) || isTestSourcePath(relPosix)) {
            continue;
          }
          walk(absPath, relPosix, depth + 1);
          continue;
        }

        if (entry.isFile()) {
          files.push(relPosix);
        }
      }
    };

    if (existsSync(moduleAbs)) {
      walk(moduleAbs, "", 0);
    }

    files.sort((a, b) => a.localeCompare(b));
    this.moduleFileCache.set(moduleRel, files);
    return files;
  }

  resolveSource(
    moduleRel: string,
    jvmPackage: string,
    sourceFilename: string,
  ): { resolved?: string; excludedReason?: string } {
    const cleanFilename = sourceFilename.replace(/\\/g, "/");
    const relTarget = jvmPackage.length > 0 ? `${jvmPackage}/${cleanFilename}` : cleanFilename;
    const standardModuleRel = `src/main/java/${relTarget}`;
    const standardRepoRel =
      moduleRel === "." ? standardModuleRel : `${moduleRel}/${standardModuleRel}`;

    if (isRegularFile(join(this.cloneRoot, standardRepoRel))) {
      return { resolved: standardRepoRel };
    }

    const suffix = `/${relTarget}`;
    const moduleFiles = this.getModuleFiles(moduleRel);
    const matches: string[] = [];
    for (const file of moduleFiles) {
      if (file === relTarget || file.endsWith(suffix)) {
        matches.push(moduleRel === "." ? file : `${moduleRel}/${file}`);
      }
    }

    if (matches.length === 1) {
      return { resolved: matches[0]! };
    }
    if (matches.length === 0) {
      return { excludedReason: "source file not found" };
    }
    return { excludedReason: `ambiguous source file: ${matches.join(", ")}` };
  }
}

function reasonCategory(reason: string): string {
  const colonIdx = reason.indexOf(":");
  return colonIdx === -1 ? reason : reason.slice(0, colonIdx);
}

function summarizeExclusions(excluded: readonly ExcludedClass[]): string[] {
  const counts = new Map<string, number>();
  for (const item of excluded) {
    const key = reasonCategory(item.reason);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([reason, count]) => `Excluded ${count} class element(s): ${reason}`);
}

const NON_TYPE_JAVA_FILES = new Set(["package-info.java", "module-info.java"]);

export interface ParsedJavaSource {
  packageName: string | null;
  topLevelTypes: string[];
}

/**
 * Strips comments, strings, text blocks, and char literals and keeps only
 * top-level (braceDepth === 0, parenDepth === 0) tokens separated by ';'.
 */
function stripJavaToTopLevel(source: string): string {
  const text = source.startsWith("\uFEFF") ? source.slice(1) : source;
  const out: string[] = [];
  let braceDepth = 0;
  let parenDepth = 0;
  let i = 0;
  const len = text.length;

  while (i < len) {
    const ch = text[i]!;
    const next = i + 1 < len ? text[i + 1] : "";

    if (ch === "/" && next === "/") {
      if (braceDepth === 0 && parenDepth === 0) out.push(" ");
      i += 2;
      while (i < len && text[i] !== "\n") i++;
      continue;
    }

    if (ch === "/" && next === "*") {
      if (braceDepth === 0 && parenDepth === 0) out.push(" ");
      i += 2;
      while (i < len && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i = Math.min(len, i + 2);
      continue;
    }

    if (ch === '"' && next === '"' && text[i + 2] === '"') {
      if (braceDepth === 0 && parenDepth === 0) out.push(" ");
      i += 3;
      while (i < len) {
        if (text[i] === "\\") {
          i += 2;
          continue;
        }
        if (text[i] === '"' && text[i + 1] === '"' && text[i + 2] === '"') {
          i += 3;
          break;
        }
        i++;
      }
      continue;
    }

    if (ch === '"') {
      if (braceDepth === 0 && parenDepth === 0) out.push(" ");
      i++;
      while (i < len) {
        if (text[i] === "\\") {
          i += 2;
          continue;
        }
        if (text[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    if (ch === "'") {
      if (braceDepth === 0 && parenDepth === 0) out.push(" ");
      i++;
      while (i < len) {
        if (text[i] === "\\") {
          i += 2;
          continue;
        }
        if (text[i] === "'") {
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    if (ch === "(") {
      if (braceDepth === 0 && parenDepth === 0) out.push(" ");
      parenDepth++;
      i++;
      continue;
    }

    if (ch === ")") {
      if (parenDepth > 0) parenDepth--;
      if (braceDepth === 0 && parenDepth === 0) out.push(" ");
      i++;
      continue;
    }

    if (ch === "{") {
      if (braceDepth === 0 && parenDepth === 0) out.push(";");
      braceDepth++;
      i++;
      continue;
    }

    if (ch === "}") {
      if (braceDepth > 0) braceDepth--;
      if (braceDepth === 0 && parenDepth === 0) out.push(";");
      i++;
      continue;
    }

    if (braceDepth === 0 && parenDepth === 0) {
      out.push(ch);
    }
    i++;
  }

  return out.join("");
}

/**
 * Extracts packageName (null for default package) and declared top-level type
 * names (class, interface, enum, record, @interface) from a Java source file.
 * Nested/inner/anonymous types are ignored; names are never derived from filenames.
 */
export function parseJavaTopLevelTypes(source: string): ParsedJavaSource {
  const topLevel = stripJavaToTopLevel(source);
  let packageName: string | null = null;
  const topLevelTypes: string[] = [];

  for (const rawStmt of topLevel.split(";")) {
    const stmt = rawStmt.trim();
    if (stmt.length === 0) continue;

    if (packageName === null) {
      const pkgMatch =
        /(?:^|\s)package\s+([A-Za-z_$][A-Za-z0-9_$]*(?:\s*\.\s*[A-Za-z_$][A-Za-z0-9_$]*)*)$/.exec(
          stmt,
        );
      if (pkgMatch !== null) {
        packageName = pkgMatch[1]!.replace(/\s+/g, "");
        continue;
      }
    }

    if (/^import\s/.test(stmt)) {
      continue;
    }

    const typeMatch =
      /(?:@\s*interface|(?<![.@])\b(?:class|interface|enum|record))\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(
        stmt,
      );
    if (typeMatch !== null) {
      topLevelTypes.push(typeMatch[1]!);
    }
  }

  return { packageName, topLevelTypes };
}

function scanJavaSourceFallback(
  cloneRoot: string,
  coverageReasons: readonly string[],
): UnitExtractorOutput {
  const unknownReason =
    coverageReasons.length > 0 ? coverageReasons.join("; ") : "coverage unavailable";

  const prodJavaFiles: string[] = [];
  let testJavaFilesExcluded = 0;
  let visited = 0;
  let hitWalkLimit = false;

  const countTestJava = (absDir: string, depth: number): void => {
    if (depth > MAX_SOURCE_WALK_DEPTH || visited >= MAX_SOURCE_WALK_ENTRIES) {
      if (visited >= MAX_SOURCE_WALK_ENTRIES) hitWalkLimit = true;
      return;
    }
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (visited >= MAX_SOURCE_WALK_ENTRIES) {
        hitWalkLimit = true;
        return;
      }
      visited++;
      if (entry.isSymbolicLink()) continue;
      const absPath = join(absDir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIR_NAMES.has(entry.name)) continue;
        countTestJava(absPath, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith(".java")) {
        testJavaFilesExcluded++;
      }
    }
  };

  const walk = (absDir: string, relPrefix: string, depth: number): void => {
    if (depth > MAX_SOURCE_WALK_DEPTH || visited >= MAX_SOURCE_WALK_ENTRIES) {
      if (visited >= MAX_SOURCE_WALK_ENTRIES) hitWalkLimit = true;
      return;
    }
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (visited >= MAX_SOURCE_WALK_ENTRIES) {
        hitWalkLimit = true;
        return;
      }
      visited++;
      if (entry.isSymbolicLink()) continue;

      const relPosix = relPrefix.length > 0 ? `${relPrefix}/${entry.name}` : entry.name;
      const absPath = join(absDir, entry.name);

      if (entry.isDirectory()) {
        if (SKIP_DIR_NAMES.has(entry.name)) continue;
        if (isTestSourcePath(relPosix)) {
          countTestJava(absPath, depth + 1);
          continue;
        }
        walk(absPath, relPosix, depth + 1);
        continue;
      }

      if (entry.isFile() && entry.name.endsWith(".java") && !NON_TYPE_JAVA_FILES.has(entry.name)) {
        prodJavaFiles.push(relPosix);
      }
    }
  };

  walk(cloneRoot, "", 0);
  prodJavaFiles.sort((a, b) => a.localeCompare(b));

  const units: TestableUnit[] = [];
  const excluded: ExcludedClass[] = [];
  const seenUnitIds = new Set<string>();

  for (const relPosix of prodJavaFiles) {
    let source: string;
    try {
      source = readFileSync(join(cloneRoot, relPosix), "utf8");
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      excluded.push({ className: relPosix, reason: `unreadable source file: ${msg}` });
      continue;
    }

    const { packageName, topLevelTypes } = parseJavaTopLevelTypes(source);
    if (topLevelTypes.length === 0) {
      excluded.push({ className: relPosix, reason: "no top-level type declaration found" });
      continue;
    }

    for (const simpleName of topLevelTypes) {
      const qualifiedName = packageName === null ? simpleName : `${packageName}.${simpleName}`;
      const id = makeUnitId("java", relPosix, qualifiedName);
      if (seenUnitIds.has(id)) {
        excluded.push({
          className: qualifiedName,
          reason: `duplicate top-level type in "${relPosix}"`,
        });
        continue;
      }
      seenUnitIds.add(id);

      units.push({
        id,
        language: "java",
        kind: "class",
        qualifiedName,
        sourceFile: relPosix,
        packageName,
        coverage: { status: "unknown", reason: unknownReason },
        nestedClasses: [],
        methods: [],
        stubEligible: false,
        stubEligibleReason: "Coverage unknown (source-scan fallback)",
      });
    }
  }

  units.sort((a, b) => a.id.localeCompare(b.id));
  excluded.sort((a, b) => a.className.localeCompare(b.className));

  const data: UnitsData = {
    units,
    excluded,
    stats: {
      classElements: units.length + excluded.length,
      units: units.length,
      folded: 0,
      excluded: excluded.length,
    },
  };

  const reasons: string[] = [
    `Coverage unavailable (${unknownReason}); fell back to source scan (${units.length} unit(s) with unknown coverage)`,
  ];
  if (testJavaFilesExcluded > 0) {
    reasons.push(`Excluded ${testJavaFilesExcluded} test source file(s)`);
  }
  if (hitWalkLimit) {
    reasons.push(`Source scan hit entry limit (${MAX_SOURCE_WALK_ENTRIES}); results may be incomplete`);
  }
  if (excluded.length > 0) {
    reasons.push(...summarizeExclusions(excluded));
  }

  return { status: "degraded", reasons, data };
}

export function createJavaUnitExtractor(): UnitExtractor {
  return {
    language: "java",
    async extract(input: UnitExtractorInput): Promise<UnitExtractorOutput> {
      const { intake, coverageRaw, coverageReasons } = input;
      const cloneRoot = intake.repo.localPath;

      if (coverageRaw.mode === "unavailable") {
        return scanJavaSourceFallback(cloneRoot, coverageReasons ?? []);
      }

      const resolver = new ModuleSourceResolver(cloneRoot);

      const units: TestableUnit[] = [];
      const excluded: ExcludedClass[] = [];
      const seenUnitIds = new Set<string>();
      let classElements = 0;

      for (const report of coverageRaw.reports) {
        const absReportPath = join(cloneRoot, report.path);
        if (!existsSync(absReportPath)) {
          return {
            status: "failed",
            reasons: [`JaCoCo report file not found at "${report.path}"`],
          };
        }

        let parsed: ParsedJacocoReport;
        try {
          parsed = await parseJacocoXmlFile(absReportPath, report.path);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          return { status: "failed", reasons: [msg] };
        }

        classElements += parsed.classes.length;

        const topLevelByJvmName = new Map<string, ParsedClass>();
        const nestedByTopLevel = new Map<string, ParsedClass[]>();

        for (const cls of parsed.classes) {
          const parts = splitJvmName(cls.name);
          if (!parts.isNested) {
            if (topLevelByJvmName.has(cls.name)) {
              excluded.push({
                className: cls.name,
                reason: `duplicate top-level class in report "${report.path}"`,
              });
            } else {
              topLevelByJvmName.set(cls.name, cls);
            }
          } else if (parts.topLevelJvmName === null) {
            excluded.push({
              className: cls.name,
              reason: "orphan nested class: missing top-level class name before '$'",
            });
          } else {
            const list = nestedByTopLevel.get(parts.topLevelJvmName);
            if (list) {
              list.push(cls);
            } else {
              nestedByTopLevel.set(parts.topLevelJvmName, [cls]);
            }
          }
        }

        // Fold nested classes whose top-level class is missing into excluded as orphans.
        for (const [topJvmName, nestedList] of nestedByTopLevel.entries()) {
          if (!topLevelByJvmName.has(topJvmName)) {
            for (const nested of nestedList) {
              excluded.push({
                className: nested.name,
                reason: `orphan nested class: top-level class "${topJvmName}" missing from report`,
              });
            }
          }
        }

        // Build units for each top-level class and fold its nested classes.
        for (const [topJvmName, topClass] of topLevelByJvmName.entries()) {
          const nestedList = nestedByTopLevel.get(topJvmName) ?? [];
          const parts = splitJvmName(topJvmName);

          if (topClass.sourceFilename === undefined) {
            const reason = "missing sourcefilename attribute";
            excluded.push({ className: topJvmName, reason });
            for (const nested of nestedList) {
              excluded.push({ className: nested.name, reason: `top-level class excluded: ${reason}` });
            }
            continue;
          }

          const resolvedSource = resolver.resolveSource(
            report.module,
            parts.jvmPackage,
            topClass.sourceFilename,
          );
          if (resolvedSource.resolved === undefined) {
            const reason = resolvedSource.excludedReason ?? "source file not found";
            excluded.push({ className: topJvmName, reason });
            for (const nested of nestedList) {
              excluded.push({ className: nested.name, reason: `top-level class excluded: ${reason}` });
            }
            continue;
          }

          const packageName =
            parts.jvmPackage.length === 0 ? null : parts.jvmPackage.replace(/\//g, ".");
          const qualifiedName =
            packageName === null ? parts.topLevelSimpleName : `${packageName}.${parts.topLevelSimpleName}`;
          const id = makeUnitId("java", resolvedSource.resolved, qualifiedName);

          if (seenUnitIds.has(id)) {
            const reason = `duplicate unit id "${id}" across reports`;
            excluded.push({ className: topJvmName, reason });
            for (const nested of nestedList) {
              excluded.push({ className: nested.name, reason: `top-level class excluded: ${reason}` });
            }
            continue;
          }
          seenUnitIds.add(id);

          // Aggregate class-level LINE counters across top-level + folded nested classes.
          let hasLineCounter = false;
          let totalCovered = 0;
          let totalMissed = 0;

          if (topClass.lineCounter !== undefined) {
            hasLineCounter = true;
            totalCovered += topClass.lineCounter.covered;
            totalMissed += topClass.lineCounter.missed;
          }

          const methods: UnitMethod[] = [];
          for (const m of topClass.methods) {
            methods.push(classifyMethod(topJvmName, topJvmName, m));
          }

          const nestedClasses: string[] = [];
          const sortedNested = [...nestedList].sort((a, b) => a.name.localeCompare(b.name));
          for (const nested of sortedNested) {
            nestedClasses.push(nested.name);
            if (nested.lineCounter !== undefined) {
              hasLineCounter = true;
              totalCovered += nested.lineCounter.covered;
              totalMissed += nested.lineCounter.missed;
            }
            for (const m of nested.methods) {
              methods.push(classifyMethod(nested.name, topJvmName, m));
            }
          }

          const coverage: Coverage = hasLineCounter
            ? buildCoverage({ covered: totalCovered, missed: totalMissed })
            : { status: "unmeasured", reason: "no_executable_code" };

          const stubbableCount = methods.filter((m) => m.stubbable).length;
          const stubEligible = coverage.status === "measured" && stubbableCount > 0;
          let stubEligibleReason: string;
          if (stubEligible) {
            stubEligibleReason =
              stubbableCount === 1
                ? "1 stubbable uncovered method"
                : `${stubbableCount} stubbable uncovered methods`;
          } else if (coverage.status === "unmeasured") {
            stubEligibleReason = "No executable code (unmeasured)";
          } else if (methods.length === 0) {
            stubEligibleReason = "No methods found in class";
          } else {
            stubEligibleReason = "No stubbable uncovered methods in top-level class";
          }

          units.push({
            id,
            language: "java",
            kind: "class",
            qualifiedName,
            sourceFile: resolvedSource.resolved,
            packageName,
            coverage,
            nestedClasses,
            methods,
            stubEligible,
            stubEligibleReason,
          });
        }
      }

      units.sort((a, b) => a.id.localeCompare(b.id));
      excluded.sort((a, b) => a.className.localeCompare(b.className));

      const folded = units.reduce((sum, u) => sum + u.nestedClasses.length, 0);
      const data: UnitsData = {
        units,
        excluded,
        stats: {
          classElements,
          units: units.length,
          folded,
          excluded: excluded.length,
        },
      };

      const reasons: string[] = [];
      if (classElements === 0) {
        reasons.push("JaCoCo report(s) contained zero classes");
      }
      if (excluded.length > 0) {
        reasons.push(...summarizeExclusions(excluded));
      }

      const status = units.length > 0 && excluded.length === 0 ? "ok" : "degraded";
      return { status, reasons, data };
    },
  };
}
