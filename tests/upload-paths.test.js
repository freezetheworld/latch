import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { validateUploadPaths } from "../server/upload-paths.js";

function sandbox(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "latch-upload-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const write = (relative, body = "x") => {
    const file = path.join(home, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
    return file;
  };
  return { home, write };
}

const code = (expected) => (error) => error.code === expected;

test("uploads accept absolute regular files and report name and size", (t) => {
  const { home, write } = sandbox(t);
  const model = write("models/character.fbx", "12345");
  assert.deepEqual(validateUploadPaths([model], { home }), [
    { path: fs.realpathSync(model), name: "character.fbx", size: 5 },
  ]);
});

test("uploads refuse relative paths, missing files, and folders", (t) => {
  const { home, write } = sandbox(t);
  write("models/a.fbx");
  assert.throws(() => validateUploadPaths(["models/a.fbx"], { home }), code("INVALID_PATHS"));
  assert.throws(() => validateUploadPaths([path.join(home, "nope.fbx")], { home }), code("FILE_NOT_FOUND"));
  assert.throws(() => validateUploadPaths([path.join(home, "models")], { home }), code("NOT_A_FILE"));
  assert.throws(() => validateUploadPaths([], { home }), code("INVALID_PATHS"));
});

test("uploads refuse secrets unless allowSensitive is passed", (t) => {
  const { home, write } = sandbox(t);
  const secrets = [
    write(".ssh/id_ed25519"),
    write("project/.env"),
    write("project/.env.production"),
    write(".aws/config"),
    write(".config/google-chrome/Default/Cookies"),
    write("Library/Keychains/login.keychain-db"),
    write("Library/Application Support/Google/Chrome/Default/Login Data"),
    write("certs/server.pem"),
    write(".netrc"),
  ];
  for (const file of secrets) {
    assert.throws(() => validateUploadPaths([file], { home }), code("SENSITIVE_PATH"), file);
    assert.equal(validateUploadPaths([file], { home, allowSensitive: true }).length, 1);
  }
});

test("a symlink is judged by where it really points", (t) => {
  const { home, write } = sandbox(t);
  const key = write(".ssh/id_rsa");
  const innocent = path.join(home, "Desktop", "avatar.png");
  fs.mkdirSync(path.dirname(innocent), { recursive: true });
  fs.symlinkSync(key, innocent);
  assert.throws(() => validateUploadPaths([innocent], { home }), code("SENSITIVE_PATH"));
  // And a symlinked folder is still a folder.
  const folderLink = path.join(home, "Desktop", "models");
  fs.symlinkSync(path.join(home, ".ssh"), folderLink);
  assert.throws(() => validateUploadPaths([folderLink], { home, allowSensitive: true }), code("NOT_A_FILE"));
});
