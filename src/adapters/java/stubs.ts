import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  normalizeRepoRelativePath,
  type TestableUnit,
  type UnitMethod,
} from "../../artifacts/schemas.ts";
import { STUB_STYLE_SCAN_MAX_FILES } from "../../config/limits.ts";
import type { RenderedStub, StubAdapter, StubEnvironment } from "../types.ts";

const SKIP_DIRS = new Set([".git", "target", "build", "node_modules"]);
const MAX_WALK_DEPTH = 25;
const TEST_SOURCE_SET_RE = /(?:^|\/)src\/(?:test|integrationTest|it|testFixtures)\//;

const JUPITER_IMPORT_RE = /^\s*import\s+(?:static\s+)?org\.junit\.jupiter\./m;
const JUNIT4_IMPORT_RE = /^\s*import\s+(?:static\s+)?org\.junit\.(?!jupiter\.)/m;
const TESTNG_IMPORT_RE = /^\s*import\s+(?:static\s+)?org\.testng\./m;

const JAVA_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

const JAVA_KEYWORDS = new Set([
  "abstract",
  "assert",
  "boolean",
  "break",
  "byte",
  "case",
  "catch",
  "char",
  "class",
  "const",
  "continue",
  "default",
  "do",
  "double",
  "else",
  "enum",
  "extends",
  "false",
  "final",
  "finally",
  "float",
  "for",
  "goto",
  "if",
  "implements",
  "import",
  "instanceof",
  "int",
  "interface",
  "long",
  "native",
  "new",
  "null",
  "package",
  "private",
  "protected",
  "public",
  "return",
  "short",
  "static",
  "strictfp",
  "super",
  "switch",
  "synchronized",
  "this",
  "throw",
  "throws",
  "transient",
  "true",
  "try",
  "void",
  "volatile",
  "while",
  "_",
]);

const PRIMITIVE_TYPES: Readonly<Record<string, string>> = {
  B: "byte",
  C: "char",
  D: "double",
  F: "float",
  I: "int",
  J: "long",
  S: "short",
  Z: "boolean",
  V: "void",
};

export interface DecodedJvmDescriptor {
  readonly params: string[];
  readonly returnType: string;
}

function parseJvmTypeAt(descriptor: string, startIndex: number): { type: string; nextIndex: number } {
  let dims = 0;
  let idx = startIndex;

  while (idx < descriptor.length && descriptor[idx] === "[") {
    dims++;
    idx++;
  }

  if (idx >= descriptor.length) {
    throw new Error(`Malformed JVM descriptor "${descriptor}": unexpected end of type`);
  }

  const ch = descriptor[idx]!;
  let baseType: string;
  let nextIndex: number;

  if (ch === "L") {
    const semi = descriptor.indexOf(";", idx + 1);
    if (semi === -1 || semi === idx + 1) {
      throw new Error(`Malformed JVM descriptor "${descriptor}": unterminated object type`);
    }
    const internalName = descriptor.slice(idx + 1, semi);
    const slashIdx = internalName.lastIndexOf("/");
    const simplePart = slashIdx === -1 ? internalName : internalName.slice(slashIdx + 1);
    baseType = simplePart.replace(/\$/g, ".");
    nextIndex = semi + 1;
  } else {
    const prim = PRIMITIVE_TYPES[ch];
    if (prim === undefined) {
      throw new Error(`Malformed JVM descriptor "${descriptor}": unknown type code "${ch}"`);
    }
    if (ch === "V" && dims > 0) {
      throw new Error(`Malformed JVM descriptor "${descriptor}": void array is invalid`);
    }
    baseType = prim;
    nextIndex = idx + 1;
  }

  return {
    type: dims > 0 ? `${baseType}${"[]".repeat(dims)}` : baseType,
    nextIndex,
  };
}

export function decodeJvmDescriptor(descriptor: string): DecodedJvmDescriptor {
  if (!descriptor.startsWith("(")) {
    throw new Error(`Malformed JVM descriptor "${descriptor}": must start with "("`);
  }
  const closeIdx = descriptor.indexOf(")");
  if (closeIdx === -1) {
    throw new Error(`Malformed JVM descriptor "${descriptor}": missing ")"`);
  }

  const params: string[] = [];
  let idx = 1;
  while (idx < closeIdx) {
    const parsed = parseJvmTypeAt(descriptor, idx);
    if (parsed.type === "void") {
      throw new Error(`Malformed JVM descriptor "${descriptor}": void parameter is invalid`);
    }
    params.push(parsed.type);
    idx = parsed.nextIndex;
  }

  if (idx !== closeIdx) {
    throw new Error(`Malformed JVM descriptor "${descriptor}": parameter list overrun`);
  }

  const ret = parseJvmTypeAt(descriptor, closeIdx + 1);
  if (ret.nextIndex !== descriptor.length) {
    throw new Error(`Malformed JVM descriptor "${descriptor}": trailing characters after return type`);
  }

  return { params, returnType: ret.type };
}

export function isValidJavaIdentifier(name: string): boolean {
  return JAVA_IDENT_RE.test(name) && !JAVA_KEYWORDS.has(name);
}

export function isValidJavaPackageName(pkg: string): boolean {
  if (pkg.length === 0) return false;
  return pkg.split(".").every(isValidJavaIdentifier);
}

export function sanitizeCommentText(text: string): string {
  let out = text.replace(/[\r\n]+/g, " ");
  while (out.includes("*/")) {
    out = out.replace("*/", "* /");
  }
  return out;
}

export function sanitizeJavaMethodIdentifier(raw: string): string {
  let cleaned = raw.replace(/[^A-Za-z0-9_$]/g, "_");
  if (cleaned.length === 0 || /^[0-9]/.test(cleaned)) {
    cleaned = `_${cleaned}`;
  }
  if (!isValidJavaIdentifier(cleaned)) {
    cleaned = `stub_${cleaned}`;
  }
  return cleaned;
}

function typeToMethodSuffixToken(javaType: string): string {
  const withArrays = javaType.replace(/\[\]/g, "Array");
  const withDots = withArrays.replace(/\./g, "_");
  return withDots.replace(/[^A-Za-z0-9_$]/g, "_");
}

function detectFileIndent(content: string): string | null {
  let tabLines = 0;
  let minSpaces = Infinity;
  let spaceLines = 0;

  for (const line of content.split(/\r?\n/)) {
    if (line.trim().length === 0) continue;
    const trimmed = line.trimStart();
    if (trimmed.startsWith("*")) continue;

    if (line.startsWith("\t")) {
      tabLines++;
    } else if (line.startsWith(" ")) {
      let count = 0;
      while (count < line.length && line[count] === " ") {
        count++;
      }
      if (count > 0) {
        spaceLines++;
        if (count < minSpaces) {
          minSpaces = count;
        }
      }
    }
  }

  if (tabLines === 0 && spaceLines === 0) return null;
  if (tabLines >= spaceLines) return "\t";
  return " ".repeat(minSpaces);
}

function pickDominantIndent(votes: Map<string, number>): string {
  if (votes.size === 0) return "    ";
  const priority = (indent: string): number => {
    if (indent === "    ") return 0;
    if (indent === "  ") return 1;
    if (indent === "\t") return 2;
    return 3;
  };

  let bestIndent = "    ";
  let bestCount = -1;
  for (const [indent, count] of votes) {
    if (
      count > bestCount ||
      (count === bestCount &&
        (priority(indent) < priority(bestIndent) ||
          (priority(indent) === priority(bestIndent) && indent.localeCompare(bestIndent) < 0)))
    ) {
      bestIndent = indent;
      bestCount = count;
    }
  }
  return bestIndent;
}

function pickDominantSuffix(counts: { Test: number; Tests: number; IT: number }): string {
  const candidates: Array<{ name: "Test" | "Tests" | "IT"; count: number }> = [
    { name: "Test", count: counts.Test },
    { name: "Tests", count: counts.Tests },
    { name: "IT", count: counts.IT },
  ];
  let best = candidates[0]!;
  for (const c of candidates) {
    if (c.count > best.count) {
      best = c;
    }
  }
  return best.count > 0 ? best.name : "Test";
}

const LEADING_BLOCK_COMMENT_RE = /^\s*(\/\*(?!\*)[\s\S]*?\*\/)/;
const LICENSE_WORDS_RE = /licen[sc]e|copyright/i;
const MAX_LICENSE_HEADER_CHARS = 5000;

// The file's leading plain block comment (not Javadoc) if it looks like a license header, else null.
export function extractLicenseHeader(content: string): string | null {
  const m = LEADING_BLOCK_COMMENT_RE.exec(content.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n"));
  const header = m?.[1];
  if (header === undefined || header.length > MAX_LICENSE_HEADER_CHARS) return null;
  return LICENSE_WORDS_RE.test(header) ? header : null;
}

function pickDominantHeader(votes: Map<string, number>): string | null {
  let best: string | null = null;
  let bestCount = 0;
  for (const [header, count] of votes) {
    if (count > bestCount || (count === bestCount && best !== null && header.localeCompare(best) < 0)) {
      best = header;
      bestCount = count;
    }
  }
  return best;
}

export function detectJavaStubEnvironment(
  clonePath: string,
  maxFiles: number = STUB_STYLE_SCAN_MAX_FILES,
): StubEnvironment {
  let testFilesScanned = 0;
  let jupiterFiles = 0;
  let junit4Files = 0;
  let testngFiles = 0;
  const indentVotes = new Map<string, number>();
  const headerVotes = new Map<string, number>();
  const suffixCounts = { Test: 0, Tests: 0, IT: 0 };

  const walk = (absDir: string, relPrefix: string, depth: number): void => {
    if (depth > MAX_WALK_DEPTH || testFilesScanned >= maxFiles) return;

    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (testFilesScanned >= maxFiles) return;
      if (entry.isSymbolicLink()) continue;

      const relPath = relPrefix.length > 0 ? `${relPrefix}/${entry.name}` : entry.name;
      const absPath = join(absDir, entry.name);

      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(absPath, relPath, depth + 1);
        continue;
      }

      if (!entry.isFile() || !entry.name.endsWith(".java")) continue;
      if (!TEST_SOURCE_SET_RE.test(relPath)) continue;

      testFilesScanned++;
      const baseName = entry.name.slice(0, -".java".length);
      if (baseName.endsWith("Tests")) {
        suffixCounts.Tests++;
      } else if (baseName.endsWith("Test")) {
        suffixCounts.Test++;
      } else if (baseName.endsWith("IT")) {
        suffixCounts.IT++;
      }

      try {
        const content = readFileSync(absPath, "utf8");
        if (JUPITER_IMPORT_RE.test(content)) jupiterFiles++;
        if (JUNIT4_IMPORT_RE.test(content)) junit4Files++;
        if (TESTNG_IMPORT_RE.test(content)) testngFiles++;

        const header = extractLicenseHeader(content);
        if (header !== null) {
          headerVotes.set(header, (headerVotes.get(header) ?? 0) + 1);
        }

        const indent = detectFileIndent(content);
        if (indent !== null) {
          indentVotes.set(indent, (indentVotes.get(indent) ?? 0) + 1);
        }
      } catch {
        // Skip unreadable test files.
      }
    }
  };

  walk(clonePath, "", 0);

  return {
    indent: pickDominantIndent(indentVotes),
    suffix: pickDominantSuffix(suffixCounts),
    licenseHeader: pickDominantHeader(headerVotes),
    junit: {
      jupiterFiles,
      junit4Files,
      testngFiles,
      testFilesScanned,
    },
  };
}

function mapStubRelPath(sourceFile: string, packageName: string | null, className: string): string {
  const normalized = normalizeRepoRelativePath(sourceFile);
  const segments = normalized.split("/");
  const dirSegments = segments.slice(0, -1);

  for (let i = 0; i <= dirSegments.length - 3; i++) {
    if (
      dirSegments[i] === "src" &&
      dirSegments[i + 1] === "main" &&
      dirSegments[i + 2] === "java"
    ) {
      const mapped = [...dirSegments];
      mapped[i + 1] = "test";
      return `${mapped.join("/")}/${className}.java`;
    }
  }

  if (packageName !== null) {
    const pkgPath = packageName.split(".").join("/");
    return `unmapped/${pkgPath}/${className}.java`;
  }
  return `unmapped/${className}.java`;
}

export function renderJavaStub(
  unit: TestableUnit,
  methods: readonly UnitMethod[],
  environment: StubEnvironment,
  disambiguator?: number,
): RenderedStub {
  if (unit.packageName !== null && !isValidJavaPackageName(unit.packageName)) {
    throw new Error(`Invalid Java package name: "${unit.packageName}"`);
  }

  const lastDot = unit.qualifiedName.lastIndexOf(".");
  const simpleName = lastDot === -1 ? unit.qualifiedName : unit.qualifiedName.slice(lastDot + 1);
  if (!isValidJavaIdentifier(simpleName)) {
    throw new Error(`Invalid Java class identifier: "${simpleName}"`);
  }

  if (!isValidJavaIdentifier(environment.suffix)) {
    throw new Error(`Invalid test class suffix: "${environment.suffix}"`);
  }

  const className =
    disambiguator === undefined
      ? `${simpleName}Covscout${environment.suffix}`
      : `${simpleName}Covscout${disambiguator}${environment.suffix}`;

  if (!isValidJavaIdentifier(className)) {
    throw new Error(`Generated class name is not a valid Java identifier: "${className}"`);
  }

  const relPath = mapStubRelPath(unit.sourceFile, unit.packageName, className);

  // Count method names to detect overloads.
  const nameCounts = new Map<string, number>();
  for (const m of methods) {
    nameCounts.set(m.name, (nameCounts.get(m.name) ?? 0) + 1);
  }

  const indent = environment.indent;
  const indent2 = indent + indent;
  const usedMethodNames = new Set<string>();
  const testMethodNames: string[] = [];
  const methodBlocks: string[] = [];

  for (const method of methods) {
    const decoded = decodeJvmDescriptor(method.descriptor);
    const isOverloaded = (nameCounts.get(method.name) ?? 0) > 1;
    let baseMethodName = sanitizeJavaMethodIdentifier(method.name);

    if (isOverloaded) {
      const paramSuffix =
        decoded.params.length === 0
          ? "noArgs"
          : decoded.params.map(typeToMethodSuffixToken).join("_");
      baseMethodName = sanitizeJavaMethodIdentifier(`${baseMethodName}_${paramSuffix}`);
    }

    let finalMethodName = baseMethodName;
    let suffixIdx = 2;
    while (usedMethodNames.has(finalMethodName)) {
      finalMethodName = `${baseMethodName}_${suffixIdx}`;
      suffixIdx++;
    }
    usedMethodNames.add(finalMethodName);
    testMethodNames.push(finalMethodName);

    const targetSimple = sanitizeCommentText(simpleName);
    const targetMethod = sanitizeCommentText(method.name);
    const targetParams = sanitizeCommentText(decoded.params.join(", "));
    const targetReturn = sanitizeCommentText(decoded.returnType);
    const lineInfo =
      method.line !== undefined ? `declared at line ${method.line}` : "line unknown";

    methodBlocks.push(
      [
        `${indent}@Test`,
        `${indent}@Disabled("covscout stub: implement and verify")`,
        `${indent}void ${finalMethodName}() {`,
        `${indent2}// TODO(covscout): verify expected behavior`,
        `${indent2}// Target: ${targetSimple}#${targetMethod}(${targetParams}) -> ${targetReturn} (${lineInfo}, no covered lines)`,
        `${indent}}`,
      ].join("\n"),
    );
  }

  const lines: string[] = [];
  if (environment.licenseHeader !== null) {
    lines.push(environment.licenseHeader);
    lines.push("");
  }
  if (unit.packageName !== null) {
    lines.push(`package ${unit.packageName};`);
    lines.push("");
  }

  lines.push("import org.junit.jupiter.api.Disabled;");
  lines.push("import org.junit.jupiter.api.Test;");
  lines.push("");
  lines.push(
    `/** Generated by covscout. Stubs, not tests: implement and verify before use. Target: ${sanitizeCommentText(unit.qualifiedName)} */`,
  );
  lines.push(`class ${className} {`);
  lines.push("");
  lines.push(methodBlocks.join("\n\n"));
  lines.push("}");
  lines.push("");

  return {
    relPath,
    className,
    content: lines.join("\n"),
    testMethodNames,
  };
}

export function createJavaStubAdapter(maxScanFiles: number = STUB_STYLE_SCAN_MAX_FILES): StubAdapter {
  return {
    language: "java",
    detectEnvironment(clonePath: string): StubEnvironment {
      return detectJavaStubEnvironment(clonePath, maxScanFiles);
    },
    renderStub(
      unit: TestableUnit,
      methods: readonly UnitMethod[],
      environment: StubEnvironment,
      disambiguator?: number,
    ): RenderedStub {
      return renderJavaStub(unit, methods, environment, disambiguator);
    },
  };
}
