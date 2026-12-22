import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  COVERAGE_RETRY_MIN_REMAINING_MS,
  JACOCO_VERSION,
  TOOL_PROBE_TIMEOUT_MS,
} from "../../config/limits.ts";
import { runProcess, type ProcessRunner } from "../../process/run.ts";
import type {
  CoverageAdapter,
  CoverageAdapterInput,
  CoverageAdapterOutput,
  CoverageAttempt,
  CoverageAttemptOutcome,
  CoverageRawData,
  CoverageReportEntry,
  CoverageStrategy,
} from "../types.ts";

const SKIP_DIRS = new Set([".git", "node_modules"]);
const MAX_WALK_DEPTH = 20;
const MAX_WALK_ENTRIES = 50_000;
const XML_PROBE_BYTES = 4096;
const LOG_TAIL_LINES = 15;
const ERROR_EXCERPT_MAX_LINES = 15;
const FORK_DUMP_MAX_LINES = 20;
const FORK_DUMP_READ_MAX_BYTES = 64 * 1024;
const LOG_SCAN_MAX_BYTES = 2 * 1024 * 1024;

const GRADLE_EXEC_RE = /^(?:.*\/)?build\/jacoco\/[^/]+\.exec$/;
const GRADLE_XML_RE = /^(?:(.*)\/)?build\/reports\/jacoco\/(?:.*\/)?[^/]+\.xml$/;
const SUREFIRE_DUMP_RE = /^(?:.*\/)?target\/surefire-reports\/[^/]+\.(?:dump|dumpstream)$/;
const LOG_PREFIX_RE = /^\s*(?:\[(?:ERROR|INFO|WARN|WARNING|DEBUG|TRACE)\]\s*)?/;
const MAVEN_ERROR_LINE_RE = /^\s*\[ERROR\](.*)$/;
const GRADLE_WHAT_WENT_WRONG_RE = /^\s*\*\s*What went wrong:/i;
const GRADLE_SECTION_END_RE = /^\s*(?:\*\s*(?:Try|Get more help|Exception is)\b|BUILD FAILED\b)/i;
const JAVAAGENT_TOKEN_RE = /-javaagent:(?:"[^"]*"|[^\s"]+)/g;
const FORKED_VM_TERMINATED_RE = /forked\s+j?vm\s+terminat/i;

const UNSUPPORTED_CLASS_PATTERNS = [
  /Unsupported class file major version\s*\d*/i,
  /Error while instrumenting/i,
  /IllegalArgumentException:\s*Unsupported class file/i,
  /org\.jacoco\.[^:\n]*(?:Incompatible|Unsupported|instrument)/i,
];

export function buildMavenCoverageArgv(
  command: string,
  jacocoVersion: string = JACOCO_VERSION,
): string[] {
  return [
    command,
    "-B",
    "-Dmaven.test.failure.ignore=true",
    `org.jacoco:jacoco-maven-plugin:${jacocoVersion}:prepare-agent`,
    "test",
    `org.jacoco:jacoco-maven-plugin:${jacocoVersion}:report`,
  ];
}

export function buildMavenRepoAgentArgv(
  command: string,
  jacocoVersion: string = JACOCO_VERSION,
): string[] {
  return [
    command,
    "-B",
    "-Dmaven.test.failure.ignore=true",
    "test",
    `org.jacoco:jacoco-maven-plugin:${jacocoVersion}:report`,
  ];
}

export function isStackFrameLine(line: string): boolean {
  return line.replace(LOG_PREFIX_RE, "").startsWith("at ");
}

export function detectMavenAgentClash(logText: string): boolean {
  if (logText.includes("duplicate class definition for java.lang.$JaCoCo")) {
    return true;
  }

  for (const line of logText.split(/\r?\n/)) {
    const distinctAgents = new Set<string>();
    JAVAAGENT_TOKEN_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = JAVAAGENT_TOKEN_RE.exec(line)) !== null) {
      const token = match[0];
      if (/org\.jacoco\.agent/i.test(token)) {
        distinctAgents.add(token);
        if (distinctAgents.size >= 2) {
          return true;
        }
      }
    }
  }

  return false;
}

export function mentionsForkedVmTermination(logText: string): boolean {
  return FORKED_VM_TERMINATED_RE.test(logText);
}

export function extractErrorExcerpt(kind: "maven" | "gradle", logText: string): string[] {
  const lines = logText.replace(/\r\n/g, "\n").split("\n");
  const excerpt: string[] = [];

  if (kind === "maven") {
    for (const line of lines) {
      const m = MAVEN_ERROR_LINE_RE.exec(line);
      if (!m) continue;
      if (isStackFrameLine(line)) continue;
      if (m[1]!.trim().length === 0) continue;
      excerpt.push(line);
      if (excerpt.length >= ERROR_EXCERPT_MAX_LINES) break;
    }
    return excerpt;
  }

  let inSection = false;
  for (const line of lines) {
    if (!inSection) {
      if (GRADLE_WHAT_WENT_WRONG_RE.test(line)) {
        inSection = true;
      }
      continue;
    }
    if (GRADLE_SECTION_END_RE.test(line)) {
      break;
    }
    if (line.trim().length === 0) continue;
    if (isStackFrameLine(line)) continue;
    excerpt.push(line);
    if (excerpt.length >= ERROR_EXCERPT_MAX_LINES) break;
  }
  return excerpt;
}

export function extractLogTail(logText: string): string[] {
  const lines = logText.replace(/\r\n/g, "\n").split("\n");
  while (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  const nonFrames = lines.filter((line) => !isStackFrameLine(line));
  return nonFrames.slice(-LOG_TAIL_LINES);
}

export function buildGradleInitScript(jacocoVersion: string = JACOCO_VERSION): string {
  return [
    "allprojects {",
    "    plugins.withId('java') {",
    "        apply plugin: 'jacoco'",
    "        jacoco {",
    `            toolVersion = '${jacocoVersion}'`,
    "        }",
    "        tasks.withType(JacocoReport).configureEach {",
    "            reports {",
    "                if (xml.metaClass.hasProperty(xml, 'required')) {",
    "                    xml.required = true",
    "                } else {",
    "                    xml.enabled = true",
    "                }",
    "            }",
    "        }",
    "        tasks.withType(Test).configureEach {",
    "            ignoreFailures = true",
    "        }",
    "    }",
    "}",
    "",
  ].join("\n");
}

export function buildGradleCoverageArgv(command: string, initScriptPath: string): string[] {
  return [command, "--no-daemon", "--init-script", initScriptPath, "test", "jacocoTestReport"];
}

export function isValidJacocoXml(filePath: string): boolean {
  let fd: number | undefined;
  try {
    const buf = Buffer.alloc(XML_PROBE_BYTES);
    fd = openSync(filePath, "r");
    const bytesRead = readSync(fd, buf, 0, XML_PROBE_BYTES, 0);
    if (bytesRead <= 0) return false;

    let head = buf.subarray(0, bytesRead).toString("utf8");
    if (head.startsWith("\uFEFF")) {
      head = head.slice(1);
    }

    // Strip leading whitespace, XML declarations, DOCTYPEs, and XML comments.
    let prev = "";
    while (head !== prev) {
      prev = head;
      head = head
        .replace(/^\s+/, "")
        .replace(/^<\?[\s\S]*?\?>/, "")
        .replace(/^<!--[\s\S]*?-->/, "")
        .replace(/^<!DOCTYPE[^>]*>/i, "");
    }

    return /^<report(?=[\s>/])/.test(head);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
}

export interface DiscoveredOutputs {
  reports: CoverageReportEntry[];
  execFiles: string[];
  emptyExecFiles: string[];
  invalidReports: string[];
}

function isNonEmptyFile(filePath: string): boolean {
  try {
    return statSync(filePath).size > 0;
  } catch {
    return false;
  }
}

function matchMavenReportModule(posixRelPath: string): string | null {
  if (posixRelPath === "target/site/jacoco/jacoco.xml") return ".";
  const suffix = "/target/site/jacoco/jacoco.xml";
  if (posixRelPath.endsWith(suffix)) {
    return posixRelPath.slice(0, -suffix.length);
  }
  return null;
}

function matchMavenExec(posixRelPath: string): boolean {
  return posixRelPath === "target/jacoco.exec" || posixRelPath.endsWith("/target/jacoco.exec");
}

function matchGradleReportModule(posixRelPath: string): string | null {
  const m = GRADLE_XML_RE.exec(posixRelPath);
  if (!m) return null;
  return m[1] !== undefined && m[1].length > 0 ? m[1] : ".";
}

export function discoverCoverageOutputs(
  cloneRoot: string,
  kind: "maven" | "gradle",
): DiscoveredOutputs {
  const reports: CoverageReportEntry[] = [];
  const execFiles: string[] = [];
  const emptyExecFiles: string[] = [];
  const invalidReports: string[] = [];
  let visited = 0;

  const walk = (absDir: string, relPrefix: string, depth: number): void => {
    if (depth > MAX_WALK_DEPTH || visited >= MAX_WALK_ENTRIES) return;

    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (visited >= MAX_WALK_ENTRIES) return;
      visited++;

      if (entry.isSymbolicLink()) continue;

      const relPath = relPrefix.length > 0 ? `${relPrefix}/${entry.name}` : entry.name;
      const absPath = join(absDir, entry.name);

      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(absPath, relPath, depth + 1);
        continue;
      }

      if (!entry.isFile()) continue;

      if (kind === "maven") {
        if (matchMavenExec(relPath)) {
          if (isNonEmptyFile(absPath)) {
            execFiles.push(relPath);
          } else {
            emptyExecFiles.push(relPath);
          }
          continue;
        }
        const mod = matchMavenReportModule(relPath);
        if (mod !== null) {
          if (isNonEmptyFile(absPath) && isValidJacocoXml(absPath)) {
            reports.push({ format: "jacoco-xml", path: relPath, module: mod });
          } else {
            invalidReports.push(relPath);
          }
        }
      } else {
        if (GRADLE_EXEC_RE.test(relPath)) {
          if (isNonEmptyFile(absPath)) {
            execFiles.push(relPath);
          } else {
            emptyExecFiles.push(relPath);
          }
          continue;
        }
        const mod = matchGradleReportModule(relPath);
        if (mod !== null) {
          if (isNonEmptyFile(absPath) && isValidJacocoXml(absPath)) {
            reports.push({ format: "jacoco-xml", path: relPath, module: mod });
          } else {
            invalidReports.push(relPath);
          }
        }
      }
    }
  };

  walk(cloneRoot, "", 0);
  reports.sort((a, b) => a.path.localeCompare(b.path));
  execFiles.sort((a, b) => a.localeCompare(b));
  emptyExecFiles.sort((a, b) => a.localeCompare(b));
  invalidReports.sort((a, b) => a.localeCompare(b));

  return { reports, execFiles, emptyExecFiles, invalidReports };
}

export function findNewestForkDump(cloneRoot: string): string[] | null {
  let newestPath: string | null = null;
  let newestRel = "";
  let newestMtime = -1;
  let visited = 0;

  const walk = (absDir: string, relPrefix: string, depth: number): void => {
    if (depth > MAX_WALK_DEPTH || visited >= MAX_WALK_ENTRIES) return;

    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (visited >= MAX_WALK_ENTRIES) return;
      visited++;

      if (entry.isSymbolicLink()) continue;

      const relPath = relPrefix.length > 0 ? `${relPrefix}/${entry.name}` : entry.name;
      const absPath = join(absDir, entry.name);

      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(absPath, relPath, depth + 1);
        continue;
      }

      if (!entry.isFile()) continue;
      if (!SUREFIRE_DUMP_RE.test(relPath)) continue;

      try {
        const st = statSync(absPath);
        if (
          newestPath === null ||
          st.mtimeMs > newestMtime ||
          (st.mtimeMs === newestMtime && relPath.localeCompare(newestRel) > 0)
        ) {
          newestPath = absPath;
          newestRel = relPath;
          newestMtime = st.mtimeMs;
        }
      } catch {
        // Ignore vanished or unreadable file.
      }
    }
  };

  walk(cloneRoot, "", 0);
  if (newestPath === null) return null;

  let fd: number | undefined;
  try {
    fd = openSync(newestPath, "r");
    const buf = Buffer.alloc(FORK_DUMP_READ_MAX_BYTES);
    const bytesRead = readSync(fd, buf, 0, FORK_DUMP_READ_MAX_BYTES, 0);
    const text = buf.subarray(0, bytesRead).toString("utf8").replace(/\r\n/g, "\n");
    const lines = text.split("\n");
    while (lines.length > 0 && lines[lines.length - 1] === "") {
      lines.pop();
    }
    return lines.slice(0, FORK_DUMP_MAX_LINES);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
}

async function detectJdkVersion(run: ProcessRunner): Promise<string | null> {
  try {
    const res = await run("java", ["-version"], { timeoutMs: TOOL_PROBE_TIMEOUT_MS });
    if (res.timedOut || res.exitCode !== 0) return null;
    const combined = `${res.stderr}\n${res.stdout}`;
    const lines = combined
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    const versionLine = lines.find((l) => /version\s+"[^"]+"/i.test(l)) ?? lines[0];
    return versionLine !== undefined && versionLine.length > 0 ? versionLine : null;
  } catch {
    return null;
  }
}

function readLogScanText(logPath: string, fallbackText: string): string {
  let text = fallbackText;
  if (existsSync(logPath)) {
    try {
      const size = statSync(logPath).size;
      if (size <= LOG_SCAN_MAX_BYTES) {
        text = readFileSync(logPath, "utf8");
      } else {
        // Read head + tail when log exceeds scan cap so both early and late errors are caught.
        const half = Math.floor(LOG_SCAN_MAX_BYTES / 2);
        const fd = openSync(logPath, "r");
        try {
          const headBuf = Buffer.alloc(half);
          const tailBuf = Buffer.alloc(half);
          const headRead = readSync(fd, headBuf, 0, half, 0);
          const tailRead = readSync(fd, tailBuf, 0, half, size - half);
          text =
            headBuf.subarray(0, headRead).toString("utf8") +
            "\n" +
            tailBuf.subarray(0, tailRead).toString("utf8");
        } finally {
          closeSync(fd);
        }
      }
    } catch {
      // Keep fallbackText if log cannot be read.
    }
  }

  return text.replace(/\r\n/g, "\n");
}

function hasUnsupportedClassError(text: string): boolean {
  return UNSUPPORTED_CLASS_PATTERNS.some((re) => re.test(text));
}

interface ExecutedAttempt {
  record: CoverageAttempt;
  discovered: DiscoveredOutputs;
  errorExcerpt: string[];
  forkDump: string[] | null;
  logTail: string[];
  scanText: string;
  spawnErrorMessage?: string | undefined;
}

function classifyAttemptOutcome(params: {
  kind: "maven" | "gradle";
  exitCode: number | null;
  timedOut: boolean;
  spawnErrorMessage?: string | undefined;
  scanText: string;
  reportsCount: number;
}): CoverageAttemptOutcome {
  if (params.timedOut) return "timeout";
  if (params.spawnErrorMessage !== undefined) return "build-failed";
  if (params.exitCode !== 0) {
    if (params.kind === "maven" && detectMavenAgentClash(params.scanText)) {
      return "agent-clash";
    }
    if (hasUnsupportedClassError(params.scanText)) {
      return "unsupported-class-file";
    }
    if (mentionsForkedVmTermination(params.scanText)) {
      return "fork-crash";
    }
    return "build-failed";
  }
  if (hasUnsupportedClassError(params.scanText) && params.reportsCount === 0) {
    return "unsupported-class-file";
  }
  if (params.reportsCount === 0) {
    return "no-data";
  }
  return "ok";
}

function buildErrorExcerptForOutcome(params: {
  kind: "maven" | "gradle";
  outcome: CoverageAttemptOutcome;
  scanText: string;
  exitCode: number | null;
  buildTimeoutMinutes: number;
  timeoutMs: number;
  execFilesCount: number;
  spawnErrorMessage?: string | undefined;
}): string[] {
  if (params.outcome === "ok") return [];

  const extracted = extractErrorExcerpt(params.kind, params.scanText);
  if (extracted.length > 0) return extracted;

  if (params.spawnErrorMessage !== undefined) {
    return [`Failed to spawn build command: ${params.spawnErrorMessage}`];
  }
  if (params.outcome === "timeout") {
    return [
      `Build timed out after ${params.buildTimeoutMinutes} minute(s) (${params.timeoutMs}ms)`,
    ];
  }
  if (params.outcome === "no-data") {
    return [
      `Build succeeded (exit 0) but produced no JaCoCo XML report (${params.execFilesCount} exec file(s) found)`,
    ];
  }

  const fallbackLines = params.scanText
    .split("\n")
    .filter((line) => line.trim().length > 0 && !isStackFrameLine(line))
    .slice(0, ERROR_EXCERPT_MAX_LINES);
  if (fallbackLines.length > 0) return fallbackLines;

  return [`Build exited with code ${String(params.exitCode)} with no error output`];
}

const BUILD_COMPILER_TASK_RE =
  /compile(?:Test)?(?:Groovy|Kotlin)|org\.codehaus\.groovy|org\.jetbrains\.kotlin/i;
const JACOCO_INSTRUMENT_RE = /org\.jacoco\.|Error while instrumenting/i;

function isBuildCompilerClassFileError(scanText: string): boolean {
  return BUILD_COMPILER_TASK_RE.test(scanText) && !JACOCO_INSTRUMENT_RE.test(scanText);
}

function formatPrimaryReason(
  attempt: ExecutedAttempt,
  jdkVersion: string | null,
  buildTimeoutMinutes: number,
  timeoutMs: number,
): string {
  const outcome = attempt.record.outcome;
  const firstLine = attempt.errorExcerpt[0] ?? `exit code ${String(attempt.record.exitCode)}`;

  switch (outcome) {
    case "timeout":
      return /timed out/i.test(firstLine)
        ? `timeout: ${firstLine}`
        : `timeout: ${firstLine} (timed out after ${buildTimeoutMinutes} minute(s), ${timeoutMs}ms)`;
    case "unsupported-class-file": {
      const jdkLabel = jdkVersion ?? "unknown JDK";
      if (isBuildCompilerClassFileError(attempt.scanText)) {
        return `unsupported-class-file: ${firstLine} (JDK ${jdkLabel} is newer than a build compiler/plugin supports; JaCoCo ${JACOCO_VERSION})`;
      }
      return `unsupported-class-file: ${firstLine} (JaCoCo ${JACOCO_VERSION} under JDK ${jdkLabel})`;
    }
    case "no-data":
      return `no-data: ${firstLine}. A pom.xml or build file overriding the test JVM argLine can prevent the JaCoCo agent from attaching.`;
    case "agent-clash":
      return `agent-clash: ${firstLine}`;
    case "fork-crash":
      return `fork-crash: ${firstLine}`;
    case "build-failed": {
      const codeSuffix =
        attempt.record.exitCode !== null && !/exit code/i.test(firstLine)
          ? ` (exit code ${attempt.record.exitCode})`
          : "";
      return `build-failed: ${firstLine}${codeSuffix}`;
    }
    case "ok":
      return "";
  }
}

export function createJavaCoverageAdapter(
  run: ProcessRunner = runProcess,
  now: () => number = Date.now,
): CoverageAdapter {
  return {
    language: "java",
    async run(input: CoverageAdapterInput): Promise<CoverageAdapterOutput> {
      const { workdir, intake, logPath } = input;
      const cloneRoot = intake.repo.localPath;
      const { kind, command } = intake.buildSystem;
      const totalBudgetMs = intake.options.buildTimeoutMinutes * 60_000;
      const logsDir = dirname(logPath);

      mkdirSync(logsDir, { recursive: true });

      const jdkVersion = await detectJdkVersion(run);

      let initialArgv: string[];
      if (kind === "maven") {
        initialArgv = buildMavenCoverageArgv(command, JACOCO_VERSION);
      } else {
        mkdirSync(workdir, { recursive: true });
        const initScriptPath = resolve(workdir, "jacoco-init.gradle");
        writeFileSync(initScriptPath, buildGradleInitScript(JACOCO_VERSION), "utf8");
        initialArgv = buildGradleCoverageArgv(command, initScriptPath);
      }

      const executeAttempt = async (
        attemptNumber: 1 | 2,
        strategy: CoverageStrategy,
        argv: string[],
        attemptTimeoutMs: number,
      ): Promise<ExecutedAttempt> => {
        const attemptLogPath = resolve(logsDir, `coverage-build-${attemptNumber}.log`);
        const [spawnCmd, ...spawnArgs] = argv;
        let buildExitCode: number | null = null;
        let buildTimedOut = false;
        let buildDurationMs = 0;
        let buildTruncated = false;
        let combinedOutput = "";
        let spawnErrorMessage: string | undefined;

        const startMs = now();
        try {
          const res = await run(spawnCmd!, spawnArgs, {
            cwd: cloneRoot,
            timeoutMs: attemptTimeoutMs,
            logFile: attemptLogPath,
          });
          buildExitCode = res.exitCode;
          buildTimedOut = res.timedOut;
          buildDurationMs = res.durationMs;
          buildTruncated = res.truncated;
          combinedOutput = `${res.stdout}${res.stderr}`;
        } catch (err: unknown) {
          buildDurationMs = Math.max(0, now() - startMs);
          spawnErrorMessage = err instanceof Error ? err.message : String(err);
          combinedOutput = `Failed to spawn build command: ${spawnErrorMessage}\n`;
        }

        // Ensure attemptLogPath always exists (e.g. when a test injects a fake runner that doesn't write logFile).
        if (!existsSync(attemptLogPath)) {
          writeFileSync(attemptLogPath, combinedOutput, "utf8");
        }

        const scanText = readLogScanText(attemptLogPath, combinedOutput);
        const logTail = extractLogTail(scanText);
        const discovered = buildTimedOut
          ? {
              reports: [] as CoverageReportEntry[],
              execFiles: [] as string[],
              emptyExecFiles: [] as string[],
              invalidReports: [] as string[],
            }
          : discoverCoverageOutputs(cloneRoot, kind);

        const outcome = classifyAttemptOutcome({
          kind,
          exitCode: buildExitCode,
          timedOut: buildTimedOut,
          spawnErrorMessage,
          scanText,
          reportsCount: discovered.reports.length,
        });

        const errorExcerpt = buildErrorExcerptForOutcome({
          kind,
          outcome,
          scanText,
          exitCode: buildExitCode,
          buildTimeoutMinutes: intake.options.buildTimeoutMinutes,
          timeoutMs: attemptTimeoutMs,
          execFilesCount: discovered.execFiles.length,
          spawnErrorMessage,
        });

        const forkDump = mentionsForkedVmTermination(scanText)
          ? findNewestForkDump(cloneRoot)
          : null;

        return {
          record: {
            strategy,
            argv,
            exitCode: buildExitCode,
            timedOut: buildTimedOut,
            durationMs: buildDurationMs,
            truncated: buildTruncated,
            logPath: attemptLogPath,
            outcome,
          },
          discovered,
          errorExcerpt,
          forkDump,
          logTail,
          scanText,
          spawnErrorMessage,
        };
      };

      const budgetStartMs = now();
      const executedAttempts: ExecutedAttempt[] = [];
      const attempt1 = await executeAttempt(1, "inject", initialArgv, totalBudgetMs);
      executedAttempts.push(attempt1);

      let budgetExhaustedReason: string | undefined;

      if (kind === "maven" && attempt1.record.outcome === "agent-clash") {
        const elapsedMs = Math.max(0, now() - budgetStartMs);
        const remainingMs = totalBudgetMs - elapsedMs;

        if (remainingMs <= COVERAGE_RETRY_MIN_REMAINING_MS) {
          const remainingSec = Math.max(0, Math.round(remainingMs / 1000));
          budgetExhaustedReason = `Retry with repo-agent skipped: build timeout budget ran out (${remainingSec}s remaining of ${intake.options.buildTimeoutMinutes}m budget; more than ${COVERAGE_RETRY_MIN_REMAINING_MS / 1000}s required)`;
        } else {
          // Delete only the exec files discovered after attempt 1 inside our own clone.
          const toDelete = [...attempt1.discovered.execFiles, ...attempt1.discovered.emptyExecFiles];
          for (const relExec of toDelete) {
            rmSync(join(cloneRoot, relExec), { force: true });
          }

          const retryArgv = buildMavenRepoAgentArgv(command, JACOCO_VERSION);
          const attempt2 = await executeAttempt(2, "repo-agent", retryArgv, remainingMs);
          executedAttempts.push(attempt2);
        }
      }

      const finalAttempt = executedAttempts[executedAttempts.length - 1]!;
      const reasons: string[] = [];

      if (finalAttempt.record.outcome !== "ok") {
        reasons.push(
          formatPrimaryReason(
            finalAttempt,
            jdkVersion,
            intake.options.buildTimeoutMinutes,
            totalBudgetMs,
          ),
        );

        if (budgetExhaustedReason !== undefined) {
          reasons.push(budgetExhaustedReason);
        }

        if (executedAttempts.length > 1) {
          const firstReason = formatPrimaryReason(
            attempt1,
            jdkVersion,
            intake.options.buildTimeoutMinutes,
            totalBudgetMs,
          );
          reasons.push(`Attempt 1 (${attempt1.record.strategy}) failed: ${firstReason}`);
        }
      }

      for (const badPath of finalAttempt.discovered.invalidReports) {
        reasons.push(
          `Ignored invalid JaCoCo XML report at "${badPath}" (empty or missing <report> root element)`,
        );
      }

      if (finalAttempt.record.truncated) {
        reasons.push(
          `Build output exceeded capture limit and was truncated; full output is in ${finalAttempt.record.logPath}`,
        );
      }

      const mode = finalAttempt.discovered.reports.length > 0 ? "jacoco" : "unavailable";
      const status =
        finalAttempt.record.outcome === "ok" &&
        finalAttempt.discovered.reports.length > 0 &&
        reasons.length === 0
          ? "ok"
          : "degraded";

      const data: CoverageRawData = {
        mode,
        tool: {
          name: "jacoco",
          version: JACOCO_VERSION,
        },
        jdk: {
          versionString: jdkVersion,
        },
        build: {
          kind,
          strategy: finalAttempt.record.strategy,
          argv: finalAttempt.record.argv,
          exitCode: finalAttempt.record.exitCode,
          timedOut: finalAttempt.record.timedOut,
          durationMs: finalAttempt.record.durationMs,
          truncated: finalAttempt.record.truncated,
          logPath: finalAttempt.record.logPath,
          errorExcerpt: finalAttempt.errorExcerpt,
          forkDump: finalAttempt.forkDump,
          logTail: finalAttempt.logTail,
          attempts: executedAttempts.map((a) => a.record),
        },
        reports: finalAttempt.discovered.reports,
        execFiles: finalAttempt.discovered.execFiles,
      };

      return { status, reasons, data };
    },
  };
}
