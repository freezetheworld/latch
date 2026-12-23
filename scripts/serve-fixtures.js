#!/usr/bin/env node

// Serves tests/fixtures on http://127.0.0.1:<port>/ for manual and end-to-end
// checks. Dependency-free. Usage: node scripts/serve-fixtures.js [port]
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const fixtures = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "tests", "fixtures");
const TYPES = { ".html": "text/html; charset=utf-8", ".txt": "text/plain; charset=utf-8", ".js": "text/javascript" };

export function createFixtureServer() {
  return http.createServer((request, response) => {
    const url = new URL(request.url, "http://localhost");
    if (url.pathname === "/") {
      response.writeHead(302, { location: "/fixtures/playground.html" }).end();
      return;
    }
    if (url.pathname === "/download/sample.txt") {
      response.writeHead(200, {
        "content-type": "text/plain",
        "content-disposition": 'attachment; filename="sample.txt"',
      });
      response.end("Latch download fixture\n");
      return;
    }
    const relative = url.pathname.replace(/^\/fixtures\//, "");
    const file = path.join(fixtures, relative);
    if (!file.startsWith(fixtures + path.sep) || !fs.existsSync(file)) {
      response.writeHead(404).end("not found");
      return;
    }
    // ?csp=strict mimics sites whose CSP blocks inline styles (Latch's overlay must survive it).
    const csp = url.searchParams.get("csp") === "strict" ? { "content-security-policy": "style-src 'self'" } : {};
    response.writeHead(200, { "content-type": TYPES[path.extname(file)] ?? "application/octet-stream", ...csp });
    fs.createReadStream(file).pipe(response);
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const port = Number(process.argv[2] ?? 8765);
  createFixtureServer().listen(port, "127.0.0.1", () => {
    process.stdout.write(`Latch playground: http://127.0.0.1:${port}/fixtures/playground.html\n`);
  });
}
