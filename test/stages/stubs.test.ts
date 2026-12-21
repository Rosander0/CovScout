import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { describe, it } from "node:test";
import {
  createJavaStubAdapter,
  decodeJvmDescriptor,
  detectJavaStubEnvironment,
  extractLicenseHeader,
  isValidJavaIdentifier,
  renderJavaStub,
} from "../../src/adapters/java/stubs.ts";
import {
  StubsDataSchema,
  type StubAdapter,
  type StubEnvironment,
  type StubsData,
} from "../../src/adapters/types.ts";
import {
  makeUnitId,
  type TestableUnit,
  type UnitMethod,
  type UnitsData,
} from "../../src/artifacts/schemas.ts";
import { defaultArtifactRegistry, readArtifact, writeArtifact } from "../../src/artifacts/store.ts";
import { MAX_STUB_METHODS_PER_CLASS } from "../../src/config/limits.ts";
import type { IntakeData } from "../../src/stages/intake.ts";
import type { RankData, SelectedUnit } from "../../src/stages/rank.ts";
import { createStageContext, StageAccessError } from "../../src/stages/registry.ts";
import { runStubsStage } from "../../src/stages/stubs.ts";

function rmTree(path: string): void {
  rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

function makeMethod(
  owner: string,
  name: string,
  descriptor: string,
  missedLines = 5,
  line = 10,
  stubbable = true,
): UnitMethod {
  if (!stubbable) {
    return {
      owner,
      name,
      descriptor,
      line,
      coverage: { status: "measured", linesCovered: missedLines, linesTotal: missedLines, ratio: 1 },
      stubbable: false,
      notStubbableReason: "fully covered",
    };
  }
  return {
    owner,
    name,
    descriptor,
    line,
    coverage: { status: "measured", linesCovered: 0, linesTotal: missedLines, ratio: 0 },
    stubbable: true,
  };
}

function makeUnit(params: {
  sourceFile: string;
  qualifiedName: string;
  packageName: string | null;
  methods: UnitMethod[];
}): TestableUnit {
  const stubbableCount = params.methods.filter((m) => m.stubbable).length;
  const totalLines = params.methods.reduce(
    (sum, m) => sum + (m.coverage.status === "measured" ? m.coverage.linesTotal : 0),
    0,
  );
  const coveredLines = params.methods.reduce(
    (sum, m) => sum + (m.coverage.status === "measured" ? m.coverage.linesCovered : 0),
    0,
  );
  return {
    id: makeUnitId("java", params.sourceFile, params.qualifiedName),
    language: "java",
    kind: "class",
    qualifiedName: params.qualifiedName,
    sourceFile: params.sourceFile,
    packageName: params.packageName,
    coverage:
      totalLines > 0
        ? { status: "measured", linesCovered: coveredLines, linesTotal: totalLines, ratio: coveredLines / totalLines }
        : { status: "unmeasured", reason: "no_executable_code" },
    nestedClasses: [],
    methods: params.methods,
    stubEligible: stubbableCount > 0,
    stubEligibleReason:
      stubbableCount > 0 ? `${stubbableCount} stubbable method(s)` : "no stubbable methods",
  };
}

function writeTestRepoFile(cloneDir: string, relPath: string, content: string): void {
  const abs = join(cloneDir, relPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, "utf8");
}

function setupStageFixtures(params: {
  workdir: string;
  cloneDir: string;
  units: TestableUnit[];
  selected: SelectedUnit[];
  jupiterTestFile?: boolean;
  testFileIndent?: string;
  testFileSuffix?: "Test" | "Tests" | "IT";
}): void {
  mkdirSync(params.cloneDir, { recursive: true });
  if (params.jupiterTestFile ?? true) {
    const ind = params.testFileIndent ?? "    ";
    const suf = params.testFileSuffix ?? "Test";
    writeTestRepoFile(
      params.cloneDir,
      `src/test/java/com/example/Existing${suf}.java`,
      [
        "package com.example;",
        "import org.junit.jupiter.api.Test;",
        `class Existing${suf} {`,
        `${ind}@Test`,
        `${ind}void works() {}`,
        "}",
        "",
      ].join("\n"),
    );
  }

  writeArtifact<IntakeData>(params.workdir, "intake", {
    schemaVersion: 1,
    stage: "intake",
    status: "ok",
    reasons: [],
    data: {
      repo: {
        input: params.cloneDir,
        source: "path",
        localPath: params.cloneDir,
        headCommit: "abc123",
        commitCount: 3,
      },
      options: { top: 5, buildTimeoutMinutes: 15, history: false },
      language: "java",
      buildSystem: { kind: "maven", tool: "system", command: "mvn.cmd" },
    },
  });

  writeArtifact<UnitsData>(params.workdir, "units", {
    schemaVersion: 1,
    stage: "units",
    status: "ok",
    reasons: [],
    data: {
      units: params.units,
      excluded: [],
      stats: {
        classElements: params.units.length,
        units: params.units.length,
        folded: 0,
        excluded: 0,
      },
    },
  });

  writeArtifact<RankData>(params.workdir, "rank", {
    schemaVersion: 1,
    stage: "rank",
    status: "ok",
    reasons: [],
    data: {
      top: 5,
      selected: params.selected,
      ranking: params.selected.map((s) => ({
        id: s.id,
        rank: s.rank,
        score: s.score,
        coverageRatio: 0,
        commitCount: 3,
      })),
      skipped: [],
      unscored: [],
      notes: [],
      stats: {
        units: params.units.length,
        candidates: params.selected.length,
        zeroScore: Math.max(0, params.units.length - params.selected.length),
        unscored: 0,
        selected: params.selected.length,
        skipped: 0,
      },
    },
  });
}

describe("JVM descriptor decoding", () => {
  it("decodes primitives, objects, nested classes, arrays, multi-dimensional arrays, and void", () => {
    assert.deepEqual(decodeJvmDescriptor("()V"), { params: [], returnType: "void" });
    assert.deepEqual(decodeJvmDescriptor("(BCDFIJSZ)Z"), {
      params: ["byte", "char", "double", "float", "int", "long", "short", "boolean"],
      returnType: "boolean",
    });
    assert.deepEqual(decodeJvmDescriptor("(Ljava/lang/String;Lcom/example/Outer$Inner;)Lcom/example/Result;"), {
      params: ["String", "Outer.Inner"],
      returnType: "Result",
    });
    assert.deepEqual(decodeJvmDescriptor("([I[Ljava/lang/String;[[D[[[Lcom/x/A$B$C;)[[B"), {
      params: ["int[]", "String[]", "double[][]", "A.B.C[][][]"],
      returnType: "byte[][]",
    });
    assert.throws(() => decodeJvmDescriptor("invalid"), /Malformed JVM descriptor/);
    assert.throws(() => decodeJvmDescriptor("(V)V"), /void parameter/);
    assert.throws(() => decodeJvmDescriptor("()[V"), /void array/);
  });
});

describe("Java stub rendering and determinism", () => {
  it("renders default package, named package, overloads, tabs/2-space/4-space indent, suffix Tests, deterministic LF output", () => {
    const envBase: StubEnvironment = {
      indent: "  ",
      suffix: "Tests",
      licenseHeader: null,
      junit: { jupiterFiles: 1, junit4Files: 0, testngFiles: 0, testFilesScanned: 1 },
    };

    const calcUnit = makeUnit({
      sourceFile: "src/main/java/com/example/Calculator.java",
      qualifiedName: "com.example.Calculator",
      packageName: "com.example",
      methods: [
        makeMethod("com/example/Calculator", "compute", "(I)I", 8, 20),
        makeMethod("com/example/Calculator", "compute", "(Ljava/lang/String;[I)V", 5, 30),
      ],
    });

    const rendered1 = renderJavaStub(calcUnit, calcUnit.methods, envBase);
    const rendered2 = renderJavaStub(calcUnit, calcUnit.methods, envBase);
    assert.equal(rendered1.content, rendered2.content, "rendering twice must be byte-identical");
    assert.equal(rendered1.content.includes("\r"), false, "output must use LF only");
    assert.equal(
      rendered1.content,
      readFileSync(
        resolve("test", "fixtures", "stubs", "golden-expected-CalculatorCovscoutTests.java"),
        "utf8",
      ).replace(/\r\n/g, "\n"),
    );

    const markerMatches = rendered1.content.match(/\/\/ TODO\(covscout\): verify expected behavior/g) ?? [];
    assert.equal(markerMatches.length, 2, "marker must appear once per test method");

    // Default package (no package statement)
    const defaultPkgUnit = makeUnit({
      sourceFile: "src/main/java/DefaultPkg.java",
      qualifiedName: "DefaultPkg",
      packageName: null,
      methods: [makeMethod("DefaultPkg", "run", "()Z", 3, 5)],
    });
    const defRendered = renderJavaStub(defaultPkgUnit, defaultPkgUnit.methods, envBase);
    assert.equal(defRendered.content.startsWith("import org.junit.jupiter.api.Disabled;\n"), true);
    assert.equal(defRendered.content.includes("package "), false);
    assert.equal(
      defRendered.content,
      readFileSync(
        resolve("test", "fixtures", "stubs", "golden-expected-DefaultPkgCovscoutTests.java"),
        "utf8",
      ).replace(/\r\n/g, "\n"),
    );

    // Indentation with tabs and 4 spaces
    const tabRendered = renderJavaStub(defaultPkgUnit, defaultPkgUnit.methods, {
      ...envBase,
      indent: "\t",
      suffix: "Test",
    });
    assert.ok(tabRendered.content.includes("\n\t@Test\n\t@Disabled"));
    assert.ok(tabRendered.content.includes("\n\t\t// TODO(covscout): verify expected behavior\n"));

    const fourSpaceRendered = renderJavaStub(defaultPkgUnit, defaultPkgUnit.methods, {
      ...envBase,
      indent: "    ",
      suffix: "Test",
    });
    assert.ok(fourSpaceRendered.content.includes("\n    @Test\n    @Disabled"));
    assert.ok(fourSpaceRendered.content.includes("\n        // TODO(covscout): verify expected behavior\n"));
  });
});

describe("Java style and JUnit 5 detection", () => {
  it("detects tabs, 2 spaces, 4 spaces, suffixes Test/Tests/IT, junit counts, skips build dirs, respects scan cap", () => {
    // Tabs + Tests + Jupiter/JUnit4/TestNG + skipped dirs
    const repo1 = mkdtempSync(join(tmpdir(), "covscout-style-tabs-"));
    try {
      writeTestRepoFile(
        repo1,
        "src/test/java/org/x/AlphaTests.java",
        "import org.junit.jupiter.api.Test;\nclass AlphaTests {\n\t@Test\n\tvoid a() {}\n}\n",
      );
      writeTestRepoFile(
        repo1,
        "src/test/java/org/x/BetaTests.java",
        "import org.junit.Test;\nclass BetaTests {\n\t@Test\n\tvoid b() {}\n}\n",
      );
      writeTestRepoFile(
        repo1,
        "src/integrationTest/java/org/x/GammaIT.java",
        "import org.testng.annotations.Test;\nclass GammaIT {\n\t@Test\n\tvoid c() {}\n}\n",
      );
      // Must be skipped:
      writeTestRepoFile(repo1, "target/src/test/java/IgnoredTest.java", "import org.junit.jupiter.api.Test;\n");
      writeTestRepoFile(repo1, "build/src/test/java/Ignored2Test.java", "import org.junit.jupiter.api.Test;\n");
      writeTestRepoFile(repo1, ".git/src/test/java/Ignored3Test.java", "import org.junit.jupiter.api.Test;\n");
      writeTestRepoFile(repo1, "node_modules/src/test/java/Ignored4Test.java", "import org.junit.jupiter.api.Test;\n");

      const env = detectJavaStubEnvironment(repo1);
      assert.equal(env.indent, "\t");
      assert.equal(env.suffix, "Tests");
      assert.deepEqual(env.junit, {
        jupiterFiles: 1,
        junit4Files: 1,
        testngFiles: 1,
        testFilesScanned: 3,
      });

      // Scan cap respected (limit 2)
      const capped = detectJavaStubEnvironment(repo1, 2);
      assert.equal(capped.junit.testFilesScanned, 2);
    } finally {
      rmTree(repo1);
    }

    // 2 spaces + IT suffix
    const repo2 = mkdtempSync(join(tmpdir(), "covscout-style-2sp-"));
    try {
      writeTestRepoFile(
        repo2,
        "src/test/java/org/x/OneIT.java",
        "import org.junit.jupiter.api.Test;\nclass OneIT {\n  @Test\n  void a() {\n    int x = 1;\n  }\n}\n",
      );
      const env = detectJavaStubEnvironment(repo2);
      assert.equal(env.indent, "  ");
      assert.equal(env.suffix, "IT");
    } finally {
      rmTree(repo2);
    }

    // 4 spaces + Test suffix
    const repo3 = mkdtempSync(join(tmpdir(), "covscout-style-4sp-"));
    try {
      writeTestRepoFile(
        repo3,
        "src/test/java/org/x/OneTest.java",
        "import org.junit.jupiter.api.Test;\nclass OneTest {\n    @Test\n    void a() {}\n}\n",
      );
      const env = detectJavaStubEnvironment(repo3);
      assert.equal(env.indent, "    ");
      assert.equal(env.suffix, "Test");
    } finally {
      rmTree(repo3);
    }
  });
});

describe("stubs stage — regressions #6, #7, #8, #9, #13, #24, #25, cap, ownership, layout, status, seam, golden", () => {
  it("regression #24: sanitizes tricky method names/comments and skips units with invalid class or package identifiers", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "covscout-reg24-"));
    const cloneDir = join(workdir, "repo");
    try {
      const goodUnitWithTrickyMethods = makeUnit({
        sourceFile: "src/main/java/com/example/Safe.java",
        qualifiedName: "com.example.Safe",
        packageName: "com.example",
        methods: [
          makeMethod("com/example/Safe", 'weird*/"café\nname', "()V", 5, 10),
          makeMethod("com/example/Safe", "default", "()I", 4, 15),
        ],
      });
      const badClassUnit = makeUnit({
        sourceFile: "src/main/java/com/example/BadClass.java",
        qualifiedName: 'com.example.Bad*/"Name',
        packageName: "com.example",
        methods: [makeMethod("com/example/Bad", "ok", "()V", 5, 10)],
      });
      const badPkgUnit = makeUnit({
        sourceFile: "src/main/java/com/example/BadPkg.java",
        qualifiedName: "com.example.BadPkg",
        packageName: "com.default.bad*/pkg",
        methods: [makeMethod("com/example/BadPkg", "ok", "()V", 5, 10)],
      });

      setupStageFixtures({
        workdir,
        cloneDir,
        units: [goodUnitWithTrickyMethods, badClassUnit, badPkgUnit],
        selected: [
          { id: goodUnitWithTrickyMethods.id, rank: 1, score: 3, kind: "eligible" },
          { id: badClassUnit.id, rank: 2, score: 2, kind: "eligible" },
          { id: badPkgUnit.id, rank: 3, score: 1, kind: "eligible" },
        ],
      });

      const ctx = createStageContext("stubs", workdir, defaultArtifactRegistry);
      const res = await runStubsStage(ctx);
      assert.equal(res.status, "degraded");

      const env = readArtifact<StubsData>(workdir, "stubs");
      assert.equal(env.status, "degraded");
      assert.equal(env.data.written.length, 1);
      assert.equal(env.data.skipped.length, 2);

      const written = env.data.written[0]!;
      assert.equal(isValidJavaIdentifier(written.className), true);
      for (const mName of written.testMethods) {
        assert.equal(isValidJavaIdentifier(mName), true, `invalid test method identifier: ${mName}`);
      }

      const content = readFileSync(join(workdir, written.path), "utf8");
      // Exactly one Javadoc open/close pair and no premature comment close.
      assert.equal((content.match(/\*\//g) ?? []).length, 1);
      assert.equal(content.includes('*/"'), false);
    } finally {
      rmTree(workdir);
    }
  });

  it("regression #6: uses unit.packageName even when sourceFile path implies a different package", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "covscout-reg6-"));
    const cloneDir = join(workdir, "repo");
    try {
      const unit = makeUnit({
        sourceFile: "src/main/java/wrong/dir/Actual.java",
        qualifiedName: "real.pkg.Actual",
        packageName: "real.pkg",
        methods: [makeMethod("real/pkg/Actual", "work", "()V", 4, 12)],
      });
      setupStageFixtures({
        workdir,
        cloneDir,
        units: [unit],
        selected: [{ id: unit.id, rank: 1, score: 2, kind: "eligible" }],
      });

      const ctx = createStageContext("stubs", workdir, defaultArtifactRegistry);
      const res = await runStubsStage(ctx);
      assert.equal(res.status, "ok");

      const env = readArtifact<StubsData>(workdir, "stubs");
      assert.equal(env.status, "ok");
      const content = readFileSync(join(workdir, env.data.written[0]!.path), "utf8");
      assert.ok(content.startsWith("package real.pkg;\n"), `expected package real.pkg, got:\n${content}`);
      assert.equal(content.includes("package wrong.dir;"), false);
    } finally {
      rmTree(workdir);
    }
  });

  it("regression #7: case-insensitive stub path collisions get deterministic numeric suffixes in rank order", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "covscout-reg7-"));
    const cloneDir = join(workdir, "repo");
    try {
      const unitUpper = makeUnit({
        sourceFile: "src/main/java/org/x/Alpha.java",
        qualifiedName: "org.x.Alpha",
        packageName: "org.x",
        methods: [makeMethod("org/x/Alpha", "a", "()V", 5, 10)],
      });
      const unitLower = makeUnit({
        sourceFile: "src/main/java/org/x/alpha.java",
        qualifiedName: "org.x.alpha",
        packageName: "org.x",
        methods: [makeMethod("org/x/alpha", "b", "()V", 4, 10)],
      });
      setupStageFixtures({
        workdir,
        cloneDir,
        units: [unitUpper, unitLower],
        selected: [
          { id: unitUpper.id, rank: 1, score: 3, kind: "eligible" },
          { id: unitLower.id, rank: 2, score: 2, kind: "eligible" },
        ],
      });

      const ctx = createStageContext("stubs", workdir, defaultArtifactRegistry);
      const res = await runStubsStage(ctx);
      assert.equal(res.status, "ok");

      const env = readArtifact<StubsData>(workdir, "stubs");
      assert.equal(env.status, "ok");
      assert.equal(env.data.written.length, 2);
      assert.equal(env.data.written[0]!.className, "AlphaCovscoutTest");
      assert.equal(env.data.written[1]!.className, "alphaCovscout2Test");
      assert.notEqual(
        env.data.written[0]!.path.toLowerCase(),
        env.data.written[1]!.path.toLowerCase(),
      );
      assert.equal(existsSync(join(workdir, env.data.written[0]!.path)), true);
      assert.equal(existsSync(join(workdir, env.data.written[1]!.path)), true);
    } finally {
      rmTree(workdir);
    }
  });

  it("regression #8: per-unit write failure skips that unit, degrades stage, excludes from filesWritten, and writes others", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "covscout-reg8-"));
    const cloneDir = join(workdir, "repo");
    try {
      const u1 = makeUnit({
        sourceFile: "src/main/java/org/x/First.java",
        qualifiedName: "org.x.First",
        packageName: "org.x",
        methods: [makeMethod("org/x/First", "m1", "()V", 5, 10)],
      });
      const u2 = makeUnit({
        sourceFile: "src/main/java/org/x/Second.java",
        qualifiedName: "org.x.Second",
        packageName: "org.x",
        methods: [makeMethod("org/x/Second", "m2", "()V", 5, 10)],
      });
      setupStageFixtures({
        workdir,
        cloneDir,
        units: [u1, u2],
        selected: [
          { id: u1.id, rank: 1, score: 3, kind: "eligible" },
          { id: u2.id, rank: 2, score: 2, kind: "eligible" },
        ],
      });

      const ctx = createStageContext("stubs", workdir, defaultArtifactRegistry);
      const res = await runStubsStage(ctx, {
        writeFileAtomic: (absPath, content) => {
          if (absPath.includes("FirstCovscoutTest")) {
            throw new Error("simulated disk full");
          }
          mkdirSync(dirname(absPath), { recursive: true });
          writeFileSync(absPath, content, "utf8");
        },
      });

      assert.equal(res.status, "degraded");
      const env = readArtifact<StubsData>(workdir, "stubs");
      assert.equal(env.status, "degraded");
      assert.equal(env.data.stats.selectedEligible, 2);
      assert.equal(env.data.stats.filesWritten, 1);
      assert.equal(env.data.stats.methodsWritten, 1);
      assert.equal(env.data.written.length, 1);
      assert.equal(env.data.written[0]!.unitId, u2.id);
      assert.equal(env.data.skipped.length, 1);
      assert.equal(env.data.skipped[0]!.unitId, u1.id);
      assert.match(env.data.skipped[0]!.reason, /simulated disk full/);
    } finally {
      rmTree(workdir);
    }
  });

  it("regression #9 and #13: skips eligible unit with zero stubbable methods, ignores fallback selections, never duplicates units", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "covscout-reg9-13-"));
    const cloneDir = join(workdir, "repo");
    try {
      const noStubbable = makeUnit({
        sourceFile: "src/main/java/org/x/Empty.java",
        qualifiedName: "org.x.Empty",
        packageName: "org.x",
        methods: [makeMethod("org/x/Empty", "covered", "()V", 5, 10, false)],
      });
      const fallbackUnit = makeUnit({
        sourceFile: "src/main/java/org/x/Fallback.java",
        qualifiedName: "org.x.Fallback",
        packageName: "org.x",
        methods: [makeMethod("org/x/Fallback", "m", "()V", 5, 10, false)],
      });
      const goodUnit = makeUnit({
        sourceFile: "src/main/java/org/x/Good.java",
        qualifiedName: "org.x.Good",
        packageName: "org.x",
        methods: [makeMethod("org/x/Good", "go", "()V", 5, 10, true)],
      });

      setupStageFixtures({
        workdir,
        cloneDir,
        units: [noStubbable, fallbackUnit, goodUnit],
        selected: [
          { id: noStubbable.id, rank: 1, score: 3, kind: "eligible" },
          { id: goodUnit.id, rank: 2, score: 2, kind: "eligible" },
          { id: fallbackUnit.id, rank: 3, score: 1, kind: "fallback" },
        ],
      });

      const ctx = createStageContext("stubs", workdir, defaultArtifactRegistry);
      const res = await runStubsStage(ctx);
      assert.equal(res.status, "degraded");

      const env = readArtifact<StubsData>(workdir, "stubs");
      assert.equal(env.status, "degraded");
      assert.equal(env.data.stats.selectedEligible, 2);
      assert.equal(env.data.written.length, 1);
      assert.equal(env.data.written[0]!.unitId, goodUnit.id);
      assert.equal(env.data.skipped.length, 1);
      assert.equal(env.data.skipped[0]!.unitId, noStubbable.id);
      assert.match(env.data.skipped[0]!.reason, /no stubbable methods/i);
      assert.equal(existsSync(join(workdir, "stubs", "src", "test", "java", "org", "x", "EmptyCovscoutTest.java")), false);
      assert.equal(existsSync(join(workdir, "stubs", "src", "test", "java", "org", "x", "FallbackCovscoutTest.java")), false);
    } finally {
      rmTree(workdir);
    }
  });

  it("regression #25: prevents writing outside <workdir>/stubs/ via .., absolute paths, or odd separators", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "covscout-reg25-"));
    const cloneDir = join(workdir, "repo");
    try {
      const u1 = makeUnit({
        sourceFile: "src/main/java/org/x/One.java",
        qualifiedName: "org.x.One",
        packageName: "org.x",
        methods: [makeMethod("org/x/One", "m", "()V", 5, 10)],
      });
      const u2 = makeUnit({
        sourceFile: "src/main/java/org/x/Two.java",
        qualifiedName: "org.x.Two",
        packageName: "org.x",
        methods: [makeMethod("org/x/Two", "m", "()V", 5, 10)],
      });
      setupStageFixtures({
        workdir,
        cloneDir,
        units: [u1, u2],
        selected: [
          { id: u1.id, rank: 1, score: 3, kind: "eligible" },
          { id: u2.id, rank: 2, score: 2, kind: "eligible" },
        ],
      });

      const evilAdapter: StubAdapter = {
        language: "java",
        detectEnvironment: () => ({
          indent: "    ",
          suffix: "Test",
          licenseHeader: null,
          junit: { jupiterFiles: 1, junit4Files: 0, testngFiles: 0, testFilesScanned: 1 },
        }),
        renderStub: (unit) => ({
          relPath: unit.id === u1.id ? "../../escape.java" : "/abs/escape.java",
          className: "EscapeTest",
          content: "class EscapeTest {}\n",
          testMethodNames: ["m"],
        }),
      };

      const writtenPaths: string[] = [];
      const ctx = createStageContext("stubs", workdir, defaultArtifactRegistry);
      const res = await runStubsStage(ctx, {
        selectAdapter: () => evilAdapter,
        writeFileAtomic: (absPath, content) => {
          writtenPaths.push(absPath);
          mkdirSync(dirname(absPath), { recursive: true });
          writeFileSync(absPath, content, "utf8");
        },
      });

      assert.equal(res.status, "degraded");
      assert.deepEqual(writtenPaths, [], "no file outside stubs/ may ever be written");
      const env = readArtifact<StubsData>(workdir, "stubs");
      assert.equal(env.status, "degraded");
      assert.equal(env.data.written.length, 0);
      assert.equal(env.data.skipped.length, 2);
      assert.equal(existsSync(resolve(workdir, "..", "escape.java")), false);
    } finally {
      rmTree(workdir);
    }
  });

  it("enforces MAX_STUB_METHODS_PER_CLASS (10) ordered by most missed lines then name with status ok", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "covscout-cap-"));
    const cloneDir = join(workdir, "repo");
    try {
      const methods: UnitMethod[] = [];
      // 15 methods with varying missed lines and tie-breaking names
      for (let i = 1; i <= 15; i++) {
        const name = `m${String(i).padStart(2, "0")}`;
        const missed = i <= 5 ? 20 : i <= 10 ? 10 : 2;
        methods.push(makeMethod("org/x/Big", name, "()V", missed, i * 10));
      }
      // Reverse input order to prove sorting
      methods.reverse();

      const unit = makeUnit({
        sourceFile: "src/main/java/org/x/Big.java",
        qualifiedName: "org.x.Big",
        packageName: "org.x",
        methods,
      });
      setupStageFixtures({
        workdir,
        cloneDir,
        units: [unit],
        selected: [{ id: unit.id, rank: 1, score: 5, kind: "eligible" }],
      });

      const ctx = createStageContext("stubs", workdir, defaultArtifactRegistry);
      const res = await runStubsStage(ctx);
      assert.equal(res.status, "ok");

      const env = readArtifact<StubsData>(workdir, "stubs");
      assert.equal(env.status, "ok");
      assert.equal(env.data.stats.methodsWritten, MAX_STUB_METHODS_PER_CLASS);
      assert.equal(env.data.stats.omittedMethods, 5);
      assert.equal(env.data.written[0]!.omittedMethods, 5);
      assert.deepEqual(env.data.written[0]!.testMethods, [
        "m01",
        "m02",
        "m03",
        "m04",
        "m05",
        "m06",
        "m07",
        "m08",
        "m09",
        "m10",
      ]);
    } finally {
      rmTree(workdir);
    }
  });

  it("ownership: rerun deletes only owned files and rewrites; foreign file in stubs/ fails and touches nothing", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "covscout-own-"));
    const cloneDir = join(workdir, "repo");
    try {
      const u1 = makeUnit({
        sourceFile: "src/main/java/org/x/First.java",
        qualifiedName: "org.x.First",
        packageName: "org.x",
        methods: [makeMethod("org/x/First", "m1", "()V", 5, 10)],
      });
      const u2 = makeUnit({
        sourceFile: "src/main/java/org/x/Second.java",
        qualifiedName: "org.x.Second",
        packageName: "org.x",
        methods: [makeMethod("org/x/Second", "m2", "()V", 5, 10)],
      });

      // Run 1: writes First
      setupStageFixtures({
        workdir,
        cloneDir,
        units: [u1, u2],
        selected: [{ id: u1.id, rank: 1, score: 3, kind: "eligible" }],
      });
      const ctx1 = createStageContext("stubs", workdir, defaultArtifactRegistry);
      assert.equal((await runStubsStage(ctx1)).status, "ok");
      const firstPath = join(workdir, "stubs", "src", "test", "java", "org", "x", "FirstCovscoutTest.java");
      assert.equal(existsSync(firstPath), true);

      // Run 2: now selects Second -> First (owned by previous stubs.json) is deleted, Second is written
      setupStageFixtures({
        workdir,
        cloneDir,
        units: [u1, u2],
        selected: [{ id: u2.id, rank: 1, score: 3, kind: "eligible" }],
      });
      const ctx2 = createStageContext("stubs", workdir, defaultArtifactRegistry);
      assert.equal((await runStubsStage(ctx2)).status, "ok");
      const secondPath = join(workdir, "stubs", "src", "test", "java", "org", "x", "SecondCovscoutTest.java");
      assert.equal(existsSync(firstPath), false, "previously owned stub must be deleted on rerun");
      assert.equal(existsSync(secondPath), true);

      // Run 3: add a foreign file -> stage fails and touches nothing in stubs/
      const foreignPath = join(workdir, "stubs", "foreign-handwritten.txt");
      writeFileSync(foreignPath, "keep me", "utf8");
      const secondBefore = readFileSync(secondPath, "utf8");

      const ctx3 = createStageContext("stubs", workdir, defaultArtifactRegistry);
      const res3 = await runStubsStage(ctx3);
      assert.equal(res3.status, "failed");
      assert.ok(res3.reasons.some((r) => /not owned/i.test(r)));
      assert.equal(readFileSync(foreignPath, "utf8"), "keep me");
      assert.equal(readFileSync(secondPath, "utf8"), secondBefore);
    } finally {
      rmTree(workdir);
    }
  });

  it("maps standard, multi-module, and unmapped layouts; handles JUnit5/no-test/no-eligible/missing-input status rules", async () => {
    // 1. Multi-module + unmapped -> degraded due to unmapped
    {
      const workdir = mkdtempSync(join(tmpdir(), "covscout-layout-"));
      const cloneDir = join(workdir, "repo");
      try {
        const modUnit = makeUnit({
          sourceFile: "mod-a/src/main/java/org/x/ModA.java",
          qualifiedName: "org.x.ModA",
          packageName: "org.x",
          methods: [makeMethod("org/x/ModA", "run", "()V", 5, 10)],
        });
        const unmappedUnit = makeUnit({
          sourceFile: "custom/org/y/Custom.java",
          qualifiedName: "org.y.Custom",
          packageName: "org.y",
          methods: [makeMethod("org/y/Custom", "go", "()V", 5, 10)],
        });
        setupStageFixtures({
          workdir,
          cloneDir,
          units: [modUnit, unmappedUnit],
          selected: [
            { id: modUnit.id, rank: 1, score: 3, kind: "eligible" },
            { id: unmappedUnit.id, rank: 2, score: 2, kind: "eligible" },
          ],
        });

        const ctx = createStageContext("stubs", workdir, defaultArtifactRegistry);
        const res = await runStubsStage(ctx);
        assert.equal(res.status, "degraded");
        assert.ok(res.reasons.some((r) => /unmapped/i.test(r)));

        const env = readArtifact<StubsData>(workdir, "stubs");
        assert.equal(env.status, "degraded");
        assert.equal(env.data.written[0]!.path, "stubs/mod-a/src/test/java/org/x/ModACovscoutTest.java");
        assert.equal(env.data.written[1]!.path, "stubs/unmapped/org/y/CustomCovscoutTest.java");
        // Verify resolved path is inside <workdir>/stubs
        for (const w of env.data.written) {
          const rel = relative(resolve(workdir, "stubs"), resolve(workdir, w.path));
          assert.equal(rel.startsWith(".."), false);
        }
      } finally {
        rmTree(workdir);
      }
    }

    // 2. Tests exist without Jupiter -> degraded; no test files at all -> ok with zero counts
    {
      const workdirJunit4 = mkdtempSync(join(tmpdir(), "covscout-junit4-"));
      const cloneJunit4 = join(workdirJunit4, "repo");
      const workdirNoTests = mkdtempSync(join(tmpdir(), "covscout-notests-"));
      const cloneNoTests = join(workdirNoTests, "repo");
      try {
        const unit = makeUnit({
          sourceFile: "src/main/java/org/x/Foo.java",
          qualifiedName: "org.x.Foo",
          packageName: "org.x",
          methods: [makeMethod("org/x/Foo", "m", "()V", 5, 10)],
        });

        setupStageFixtures({
          workdir: workdirJunit4,
          cloneDir: cloneJunit4,
          units: [unit],
          selected: [{ id: unit.id, rank: 1, score: 2, kind: "eligible" }],
          jupiterTestFile: false,
        });
        writeTestRepoFile(
          cloneJunit4,
          "src/test/java/org/x/OldTest.java",
          "import org.junit.Test;\nclass OldTest { @Test public void t() {} }\n",
        );
        const resJ4 = await runStubsStage(createStageContext("stubs", workdirJunit4, defaultArtifactRegistry));
        assert.equal(resJ4.status, "degraded");
        assert.ok(resJ4.reasons.some((r) => /JUnit 5/i.test(r)));

        setupStageFixtures({
          workdir: workdirNoTests,
          cloneDir: cloneNoTests,
          units: [unit],
          selected: [{ id: unit.id, rank: 1, score: 2, kind: "eligible" }],
          jupiterTestFile: false,
        });
        const resNone = await runStubsStage(createStageContext("stubs", workdirNoTests, defaultArtifactRegistry));
        assert.equal(resNone.status, "ok");
        const envNone = readArtifact<StubsData>(workdirNoTests, "stubs");
        assert.equal(envNone.status, "ok");
        assert.deepEqual(envNone.data.environment.junit, {
          jupiterFiles: 0,
          junit4Files: 0,
          testngFiles: 0,
          testFilesScanned: 0,
        });
      } finally {
        rmTree(workdirJunit4);
        rmTree(workdirNoTests);
      }
    }

    // 3. No eligible unit selected -> degraded with zero files; missing inputs -> failed
    {
      const workdirEmpty = mkdtempSync(join(tmpdir(), "covscout-noelig-"));
      const cloneEmpty = join(workdirEmpty, "repo");
      const workdirMissing = mkdtempSync(join(tmpdir(), "covscout-missing-"));
      try {
        setupStageFixtures({
          workdir: workdirEmpty,
          cloneDir: cloneEmpty,
          units: [],
          selected: [],
        });
        const resEmpty = await runStubsStage(createStageContext("stubs", workdirEmpty, defaultArtifactRegistry));
        assert.equal(resEmpty.status, "degraded");
        const envEmpty = readArtifact<StubsData>(workdirEmpty, "stubs");
        assert.equal(envEmpty.status, "degraded");
        assert.equal(envEmpty.data.stats.filesWritten, 0);

        const resMissing = await runStubsStage(createStageContext("stubs", workdirMissing, defaultArtifactRegistry));
        assert.equal(resMissing.status, "failed");
      } finally {
        rmTree(workdirEmpty);
        rmTree(workdirMissing);
      }
    }
  });

  it("enforces access control, schema invariants, static seam check, fake adapter seam, and golden fixture match", async () => {
    // Static seam check: src/stages/stubs.ts must not import from src/adapters/java/
    const stageSrc = readFileSync(resolve("src", "stages", "stubs.ts"), "utf8");
    assert.equal(/adapters\/java/.test(stageSrc), false);

    // Access control: stubs may read only intake, units, rank
    const wdAcl = mkdtempSync(join(tmpdir(), "covscout-stubs-acl-"));
    try {
      const ctx = createStageContext("stubs", wdAcl, defaultArtifactRegistry);
      for (const forbidden of ["coverage-raw", "churn", "stubs"] as const) {
        assert.throws(() => ctx.read(forbidden), StageAccessError);
      }
    } finally {
      rmTree(wdAcl);
    }

    // Schema refinement checks (case-insensitive duplicate path, non-stubs/ prefix, stats mismatch)
    const id1 = makeUnitId("java", "src/main/java/A.java", "A");
    const id2 = makeUnitId("java", "src/main/java/B.java", "B");
    assert.equal(
      StubsDataSchema.safeParse({
        stubsDir: "stubs",
        environment: {
          indent: "    ",
          suffix: "Test",
          licenseHeader: null,
          junit: { jupiterFiles: 0, junit4Files: 0, testngFiles: 0, testFilesScanned: 0 },
        },
        written: [
          {
            unitId: id1,
            path: "stubs/A.java",
            className: "A",
            testMethods: ["m"],
            targetMethods: [{ owner: "A", name: "m", descriptor: "()V" }],
            omittedMethods: 0,
          },
          {
            unitId: id2,
            path: "stubs/a.java",
            className: "a",
            testMethods: ["m"],
            targetMethods: [{ owner: "B", name: "m", descriptor: "()V" }],
            omittedMethods: 0,
          },
        ],
        skipped: [],
        stats: { selectedEligible: 2, filesWritten: 2, methodsWritten: 2, omittedMethods: 0 },
      }).success,
      false,
    );

    // Fake adapter seam proof
    const wdSeam = mkdtempSync(join(tmpdir(), "covscout-stubs-seam-"));
    const cloneSeam = join(wdSeam, "repo");
    try {
      const unit = makeUnit({
        sourceFile: "src/main/java/org/x/Seam.java",
        qualifiedName: "org.x.Seam",
        packageName: "org.x",
        methods: [makeMethod("org/x/Seam", "ping", "()V", 3, 7)],
      });
      setupStageFixtures({
        workdir: wdSeam,
        cloneDir: cloneSeam,
        units: [unit],
        selected: [{ id: unit.id, rank: 1, score: 1, kind: "eligible" }],
      });
      const fakeAdapter: StubAdapter = {
        language: "java",
        detectEnvironment: () => ({
          indent: "  ",
          suffix: "Spec",
          licenseHeader: null,
          junit: { jupiterFiles: 1, junit4Files: 0, testngFiles: 0, testFilesScanned: 1 },
        }),
        renderStub: () => ({
          relPath: "fake/SeamSpec.java",
          className: "SeamSpec",
          content: "// fake stub\n",
          testMethodNames: ["ping"],
        }),
      };
      const res = await runStubsStage(createStageContext("stubs", wdSeam, defaultArtifactRegistry), {
        selectAdapter: () => fakeAdapter,
      });
      assert.equal(res.status, "ok");
      assert.equal(readFileSync(join(wdSeam, "stubs", "fake", "SeamSpec.java"), "utf8"), "// fake stub\n");
    } finally {
      rmTree(wdSeam);
    }

    // Golden file test: fixture artifacts -> expected stubs.json and expected stub files
    const wdGolden = mkdtempSync(join(tmpdir(), "covscout-stubs-golden-"));
    const cloneGolden = join(wdGolden, "repo");
    try {
      const calcUnit = makeUnit({
        sourceFile: "src/main/java/com/example/Calculator.java",
        qualifiedName: "com.example.Calculator",
        packageName: "com.example",
        methods: [
          makeMethod("com/example/Calculator", "compute", "(I)I", 8, 20),
          makeMethod("com/example/Calculator", "compute", "(Ljava/lang/String;[I)V", 5, 30),
        ],
      });
      const defUnit = makeUnit({
        sourceFile: "src/main/java/DefaultPkg.java",
        qualifiedName: "DefaultPkg",
        packageName: null,
        methods: [makeMethod("DefaultPkg", "run", "()Z", 3, 5)],
      });
      setupStageFixtures({
        workdir: wdGolden,
        cloneDir: cloneGolden,
        units: [calcUnit, defUnit],
        selected: [
          { id: calcUnit.id, rank: 1, score: 4, kind: "eligible" },
          { id: defUnit.id, rank: 2, score: 2, kind: "eligible" },
        ],
        testFileIndent: "  ",
        testFileSuffix: "Tests",
      });

      const res = await runStubsStage(createStageContext("stubs", wdGolden, defaultArtifactRegistry), {
        selectAdapter: () => createJavaStubAdapter(),
      });
      assert.equal(res.status, "ok");

      const actualArtifact = readArtifact<StubsData>(wdGolden, "stubs");
      const expectedArtifact = JSON.parse(
        readFileSync(resolve("test", "fixtures", "stubs", "golden-expected-stubs.json"), "utf8"),
      ) as unknown;
      assert.deepEqual(actualArtifact, expectedArtifact);

      assert.equal(
        readFileSync(join(wdGolden, "stubs/src/test/java/com/example/CalculatorCovscoutTests.java"), "utf8"),
        readFileSync(
          resolve("test", "fixtures", "stubs", "golden-expected-CalculatorCovscoutTests.java"),
          "utf8",
        ).replace(/\r\n/g, "\n"),
      );
      assert.equal(
        readFileSync(join(wdGolden, "stubs/src/test/java/DefaultPkgCovscoutTests.java"), "utf8"),
        readFileSync(
          resolve("test", "fixtures", "stubs", "golden-expected-DefaultPkgCovscoutTests.java"),
          "utf8",
        ).replace(/\r\n/g, "\n"),
      );
    } finally {
      rmTree(wdGolden);
    }
  });
});

describe("Task 7.1: license header reuse", () => {
  const APACHE = "/*\n * Licensed to the Apache Software Foundation (ASF) under one or more\n * contributor license agreements.\n */";

  it("extracts only a leading non-Javadoc block comment that mentions a license or copyright", () => {
    assert.equal(extractLicenseHeader(`${APACHE}\npackage a;\n`), APACHE);
    assert.equal(extractLicenseHeader(`\uFEFF${APACHE.replace(/\n/g, "\r\n")}\r\npackage a;`), APACHE);
    assert.equal(extractLicenseHeader("/** Javadoc with license word */\npackage a;\n"), null);
    assert.equal(extractLicenseHeader("/* just a note */\npackage a;\n"), null);
    assert.equal(extractLicenseHeader(`package a;\n${APACHE}\n`), null);
  });

  it("detects the dominant header from test sources (null when none) and prepends it to a stub", () => {
    const repo = mkdtempSync(join(tmpdir(), "covscout-lic-"));
    const other = "/* Copyright (c) Someone Else */";
    try {
      const body = "package org.x;\nimport org.junit.jupiter.api.Test;\nclass T {}\n";
      writeTestRepoFile(repo, "src/test/java/org/x/ATest.java", `${APACHE}\n${body}`);
      writeTestRepoFile(repo, "src/test/java/org/x/BTest.java", `${APACHE}\n${body}`);
      writeTestRepoFile(repo, "src/test/java/org/x/CTest.java", `${other}\n${body}`);
      const env = detectJavaStubEnvironment(repo);
      assert.equal(env.licenseHeader, APACHE);

      const unit = makeUnit({
        sourceFile: "src/main/java/org/x/Foo.java",
        qualifiedName: "org.x.Foo",
        packageName: "org.x",
        methods: [makeMethod("org/x/Foo", "run", "()V", 3, 5)],
      });
      const out = renderJavaStub(unit, unit.methods, env).content;
      assert.ok(out.startsWith(`${APACHE}\n\npackage org.x;\n`));
      assert.ok(out.includes("// TODO(covscout): verify expected behavior"));
    } finally {
      rmTree(repo);
    }

    const bare = mkdtempSync(join(tmpdir(), "covscout-nolic-"));
    try {
      writeTestRepoFile(bare, "src/test/java/org/x/ATest.java", "package org.x;\nclass ATest {}\n");
      assert.equal(detectJavaStubEnvironment(bare).licenseHeader, null);
    } finally {
      rmTree(bare);
    }
  });
});
