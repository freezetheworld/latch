import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ignoredDirectories = new Set(["node_modules", ".git"]);
const JavaScriptExtensions = new Set([".js", ".mjs"]);

function collectFiles(directory) {
  const files = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (ignoredDirectories.has(entry.name)) {
      continue;
    }
    const candidate = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectFiles(candidate));
    } else {
      files.push(candidate);
    }
  }
  return files;
}

const files = collectFiles(projectRoot);
for (const file of files.filter((candidate) => JavaScriptExtensions.has(path.extname(candidate)))) {
  const result = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
  if (result.status !== 0) {
    process.stderr.write(result.stderr);
    process.exitCode = 1;
  }
}

for (const file of files.filter((candidate) => path.extname(candidate) === ".json")) {
  try {
    JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    process.stderr.write(`${path.relative(projectRoot, file)}: ${error.message}\n`);
    process.exitCode = 1;
  }
}

if (!process.exitCode) {
  process.stdout.write("Syntax and JSON checks passed.\n");
}

// Install state. A missing dependency breaks the MCP server, so it fails the
// check; the browser-side install is reported as a warning, because this check
// also runs on machines (CI, a fresh clone) where Chrome is not set up.
const { diagnose } = await import("../server/doctor.js");
const report = await diagnose({ root: projectRoot, probeBridge: false });
if (report.dependenciesMissing.length) {
  process.stderr.write(`Latch: dependencies missing — run "npm ci" in ${projectRoot} (missing: ${report.dependenciesMissing.join(", ")})\n`);
  process.exitCode = 1;
}
const installWarnings = report.problems.filter((entry) =>
  ["NATIVE_HOST_NOT_REGISTERED", "NATIVE_HOST_STALE", "EXTENSION_NOT_INSTALLED", "EXTENSION_DISABLED"].includes(entry.code),
);
for (const entry of installWarnings) {
  process.stdout.write(`warning ${entry.code}: ${entry.message} Fix: ${entry.fix}\n`);
}
if (!installWarnings.length && !report.dependenciesMissing.length) {
  process.stdout.write("Dependencies installed; native host registered.\n");
}
