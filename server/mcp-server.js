#!/usr/bin/env node

// Entry point registered with agents (`claude mcp add latch -- node .../mcp-server.js`).
// It imports nothing outside Node itself, so a missing node_modules turns into
// one readable line on stderr instead of an MCP client's bare
// "CONNECTION_CLOSED: Connection closed".
import process from "node:process";
import { dependencyHint, missingDependencies } from "./doctor.js";

const missing = missingDependencies();
if (missing.length) {
  process.stderr.write(`${dependencyHint()} (missing: ${missing.join(", ")})\n`);
  process.exit(1);
}

try {
  await import("./mcp-tools.js");
} catch (error) {
  if (error?.code === "ERR_MODULE_NOT_FOUND" || error?.code === "MODULE_NOT_FOUND") {
    process.stderr.write(`${dependencyHint()} (${error.message.split("\n")[0]})\n`);
  } else {
    process.stderr.write(`Latch: MCP server failed to start: ${error?.stack ?? error}\n`);
  }
  process.exit(1);
}
