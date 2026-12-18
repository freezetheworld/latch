import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Uploads read local files and hand them to a web page, so the paths are
// checked here, on the user's machine, before the extension ever sees them.
// Dependency-free: shared by the MCP server and the CLI.

export const MAX_UPLOAD_FILES = 20;

function uploadError(code, message, details) {
  const error = new Error(message);
  error.code = code;
  if (details) error.details = details;
  return error;
}

/**
 * Locations that hold secrets. A file inside one is refused unless the caller
 * passes allowSensitive: true, which an agent should only do when the user
 * asked for that exact file.
 */
export function sensitiveReason(filePath, home = os.homedir()) {
  const normalized = path.resolve(filePath);
  const lower = normalized.toLowerCase();
  const base = path.basename(lower);
  const inside = (...segments) => {
    const root = path.join(home, ...segments).toLowerCase();
    return lower === root || lower.startsWith(root + path.sep);
  };

  const homeDirectories = [
    [".ssh", "SSH keys"],
    [".gnupg", "GPG keys"],
    [".aws", "AWS credentials"],
    [".azure", "Azure credentials"],
    [".kube", "Kubernetes credentials"],
    [".docker", "Docker credentials"],
    [".password-store", "password store"],
    [".config/gcloud", "Google Cloud credentials"],
    [".config/gh", "GitHub CLI credentials"],
    [".config/op", "1Password CLI data"],
    [".latch", "Latch's own bridge directory"],
    ["Library/Keychains", "macOS keychains"],
    ["Library/Cookies", "browser cookies"],
    [".mozilla", "a Firefox profile"],
    [".config/google-chrome", "a Chrome profile"],
    [".config/google-chrome-beta", "a Chrome profile"],
    [".config/chromium", "a Chromium profile"],
    [".config/BraveSoftware", "a Brave profile"],
    [".config/microsoft-edge", "an Edge profile"],
    ["Library/Application Support/Google/Chrome", "a Chrome profile"],
    ["Library/Application Support/Google/Chrome Beta", "a Chrome profile"],
    ["Library/Application Support/Chromium", "a Chromium profile"],
    ["Library/Application Support/BraveSoftware", "a Brave profile"],
    ["Library/Application Support/Microsoft Edge", "an Edge profile"],
    ["Library/Application Support/Firefox", "a Firefox profile"],
    ["Library/Safari", "Safari data"],
    ["AppData/Local/Google/Chrome/User Data", "a Chrome profile"],
    ["AppData/Roaming/Mozilla", "a Firefox profile"],
  ];
  for (const [segment, label] of homeDirectories) {
    if (inside(...segment.split("/"))) return `it is inside ~/${segment} (${label})`;
  }

  if (base === ".env" || base.startsWith(".env.")) return "it is a .env file";
  const secretFiles = new Set([
    ".netrc", ".npmrc", ".pypirc", ".git-credentials", ".pgpass", ".my.cnf",
    "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", "credentials", "credentials.json",
    "login data", "cookies", "web data", "key4.db", "logins.json",
  ]);
  if (secretFiles.has(base)) return `“${path.basename(normalized)}” is a credentials file`;
  if (/\.(keychain|keychain-db|pem|p12|pfx|kdbx|gpg|asc)$/.test(base) || /^id_[a-z0-9]+(\.pub)?$/.test(base)) {
    return `“${path.basename(normalized)}” looks like a key or password database`;
  }
  if (lower === "/etc/shadow" || lower === "/etc/sudoers" || lower.startsWith("/etc/ssl/private")) {
    return "it is a system secret";
  }
  return null;
}

/**
 * Validate upload paths: absolute, existing, regular files (symlinks resolved),
 * never a directory, and never a known secret unless allowSensitive is set.
 * Returns [{ path (real), name, size }].
 */
export function validateUploadPaths(paths, { allowSensitive = false, home = os.homedir() } = {}) {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw uploadError("INVALID_PATHS", "Pass `paths`: one or more absolute file paths.");
  }
  if (paths.length > MAX_UPLOAD_FILES) {
    throw uploadError("INVALID_PATHS", `At most ${MAX_UPLOAD_FILES} files can be uploaded at once.`);
  }
  return paths.map((given) => {
    if (typeof given !== "string" || !path.isAbsolute(given)) {
      throw uploadError("INVALID_PATHS", `Upload paths must be absolute: ${JSON.stringify(given)}`);
    }
    let real;
    try {
      real = fs.realpathSync(given);
    } catch {
      throw uploadError("FILE_NOT_FOUND", `No such file: ${given}`);
    }
    const stat = fs.statSync(real);
    if (stat.isDirectory()) {
      throw uploadError("NOT_A_FILE", `${given} is a folder. Upload individual files, never a whole folder.`);
    }
    if (!stat.isFile()) throw uploadError("NOT_A_FILE", `${given} is not a regular file.`);
    if (!allowSensitive) {
      // Checked on both the given path and where a symlink really points.
      const reason = sensitiveReason(given, home) ?? sensitiveReason(real, home);
      if (reason) {
        throw uploadError(
          "SENSITIVE_PATH",
          `Refusing to upload ${given}: ${reason}. Pass allowSensitive: true only if the user asked for this exact file.`,
        );
      }
    }
    return { path: real, name: path.basename(real), size: stat.size };
  });
}
