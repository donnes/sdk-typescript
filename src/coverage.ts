import { readFile, stat } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import type { UploadCoverageReportsBody } from "./operations.js";
import type { components } from "./schema.js";

export interface CoverageFile {
  /** Path to the report on disk, absolute or relative to `root`. */
  path: string;
  /** Report name sent to the server. Defaults to `path` relative to `root`. */
  name?: string;
}

export interface CoverageFilesUpload {
  /** The full lowercase 40-character commit the tests ran on. */
  tested_sha: string;
  /** One to 50 report paths, or `{ path, name }` to choose the sent name. */
  files: (string | CoverageFile)[];
  /** Directory that report paths and default names resolve against. Defaults to the working directory. */
  root?: string;
}

const MAX_REPORTS = 50;
const MAX_BODY_BYTES = 30 * 1024 * 1024;

// Keeps a byte-order mark and refuses invalid UTF-8, so content stays the report text as written.
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export type CoverageFormat = "LCOV" | "COBERTURA" | "JACOCO" | "GO_PROFILE";

export interface CoverageReportProblem {
  /** True when the server refuses the report, so `uploadCoverageFiles` refuses it before sending. */
  refused: boolean;
  /** Names the report and the reason. */
  message: string;
}

export interface CoverageReportCheck {
  name: string;
  /** The format the content most likely is, or null when no signature matches. The server decides the format it reads. */
  format: CoverageFormat | null;
  problem: CoverageReportProblem | null;
}

const xmlRoot =
  /^(?:\s|<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE(?:"[^"]*"|'[^']*'|\[[\s\S]*?\]|[^"'[\]>])*>)*<([A-Za-z_][\w.:-]*)/;

function detectFormat(text: string): CoverageFormat | null {
  if (/^mode: (?:set|count|atomic)\r?(?:\n|$)/.test(text)) return "GO_PROFILE";
  const root = xmlRoot.exec(text)?.[1];
  if (root === "coverage") return "COBERTURA";
  if (root === "report") return "JACOCO";
  if (/^(?:TN|SF):/.test(text.trimStart()) && /^end_of_record\r?$/m.test(text))
    return "LCOV";
  return null;
}

function entityRefusal(text: string): string | null {
  if (!text.trimStart().startsWith("<")) return null;
  if (text.includes("<!ENTITY")) return "declares an XML entity";
  if (text.includes("<!DOCTYPE")) return "has a DOCTYPE declaration";
  return null;
}

/**
 * Reports the likely format of each coverage report from its content, without
 * sending anything. An XML report with a DOCTYPE or entity declaration, which
 * the server refuses, has a refused problem. A report that matches no format
 * signature has a null format and a problem that is not refused, since the
 * server may still read it.
 */
export function checkCoverageReports(
  reports: readonly components["schemas"]["UploadedReport"][],
): CoverageReportCheck[] {
  return reports.map(({ name, content }) => {
    const text = content.startsWith("\uFEFF") ? content.slice(1) : content;
    const format = detectFormat(text);
    const refusal = entityRefusal(text);
    let problem: CoverageReportProblem | null = null;
    if (refusal !== null)
      problem = {
        refused: true,
        message: `coverage report ${name} ${refusal}, and the server refuses an XML report that declares or references an entity`,
      };
    else if (format === null)
      problem = {
        refused: false,
        message: `coverage report ${name} is not recognizably LCOV, Cobertura XML, JaCoCo XML or a Go cover profile`,
      };
    return { name, format, problem };
  });
}

function reportName(name: string): string {
  const segments = name.split("/");
  if (
    name.includes("\\") ||
    name.includes("\0") ||
    segments[0]?.includes(":") ||
    segments.some(
      (segment) => segment === "" || segment === "." || segment === "..",
    )
  )
    throw new TypeError(
      `coverage report name ${JSON.stringify(name)} must be a relative path inside root`,
    );
  return name;
}

/**
 * Reads coverage reports from disk into an upload body, refusing locally what
 * the server would refuse: a malformed commit SHA, a report count outside
 * 1 to 50, invalid or duplicate names, non-UTF-8 content, an XML report with
 * a DOCTYPE or entity declaration, or a body over 30 MiB.
 */
export async function readCoverageFiles(
  upload: CoverageFilesUpload,
): Promise<UploadCoverageReportsBody> {
  if (!/^[0-9a-f]{40}$/.test(upload.tested_sha))
    throw new TypeError(
      "tested_sha must be a full 40-character lowercase commit SHA",
    );
  if (upload.files.length < 1 || upload.files.length > MAX_REPORTS)
    throw new TypeError(`upload 1 to ${MAX_REPORTS} coverage reports`);
  const root = resolve(upload.root ?? ".");
  const files = upload.files.map((file) => {
    const entry = typeof file === "string" ? { path: file } : file;
    const path = resolve(root, entry.path);
    const name = reportName(
      entry.name ?? relative(root, path).split(sep).join("/"),
    );
    return { path, name };
  });
  const names = new Set(files.map((file) => file.name));
  if (names.size !== files.length)
    throw new TypeError("coverage report names must be unique");
  // Report bytes alone can exceed the body limit; check sizes before reading.
  let bytes = 0;
  for (const file of files) {
    bytes += (await stat(file.path)).size;
    if (bytes > MAX_BODY_BYTES)
      throw new TypeError("coverage reports exceed the 30 MiB upload limit");
  }
  const reports = [];
  for (const file of files) {
    let content: string;
    try {
      content = utf8.decode(await readFile(file.path));
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      throw new TypeError(`coverage report ${file.name} is not UTF-8 text`);
    }
    reports.push({ name: file.name, content });
  }
  for (const { problem } of checkCoverageReports(reports))
    if (problem?.refused) throw new TypeError(problem.message);
  const body = { tested_sha: upload.tested_sha, reports };
  if (Buffer.byteLength(JSON.stringify(body)) > MAX_BODY_BYTES)
    throw new TypeError("coverage reports exceed the 30 MiB upload limit");
  return body;
}
