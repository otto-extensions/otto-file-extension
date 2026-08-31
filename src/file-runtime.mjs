import fs from "node:fs/promises";
import path from "node:path";

const DEFAULT_REGISTRY_PATH = path.join("manifests", "install-registry.json");

function registryPath() {
  return path.join(process.cwd(), DEFAULT_REGISTRY_PATH);
}

async function pathExists(targetPath) {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function readInstallRegistry() {
  const filePath = registryPath();
  if (!(await pathExists(filePath))) {
    return [];
  }

  const content = await fs.readFile(filePath, "utf8");
  const parsed = JSON.parse(content);
  return Array.isArray(parsed) ? parsed : [];
}

function assertSafeTarget(targetPath) {
  const resolved = path.resolve(targetPath);
  const parsed = path.parse(resolved);
  if (resolved === parsed.root) {
    throw new Error(`Refusing to operate on filesystem root: ${resolved}`);
  }
}

function resolveManagedPath(inputPath = "") {
  const normalized = String(inputPath || "").trim();
  if (!normalized) {
    throw new Error("Path is required");
  }

  const workspaceRoot = process.cwd();
  const relativePath = normalized.startsWith("/")
    ? normalized.slice(1)
    : normalized;
  const resolved = path.resolve(workspaceRoot, relativePath);

  if (!resolved.startsWith(workspaceRoot)) {
    throw new Error(`Path is outside workspace root: ${normalized}`);
  }

  return resolved;
}

async function checkSpace(input) {
  const stats = await fs.statfs(path.resolve(input.targetPath));
  const availableBytes = Number(stats.bavail) * Number(stats.bsize);
  return {
    ok: availableBytes >= input.minBytes,
    targetPath: path.resolve(input.targetPath),
    minBytes: input.minBytes,
    availableBytes
  };
}

async function listInstalls() {
  const installs = await readInstallRegistry();
  return {
    registryPath: registryPath(),
    installs: installs.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
  };
}

async function getInstallInfo(input) {
  const installs = await readInstallRegistry();
  return installs.find((entry) => entry.id === input.id) ?? null;
}

async function deletePath(input) {
  assertSafeTarget(input.targetPath);
  const deletedPath = path.resolve(input.targetPath);
  await fs.rm(deletedPath, { recursive: input.recursive ?? true, force: input.force ?? false });
  return { ok: true, deletedPath };
}

async function rotateLogs(input) {
  const directory = path.resolve(input.directory);
  await fs.mkdir(directory, { recursive: true });

  const rotated = [];
  const removed = [];
  const activeLogFile = input.activeLogFile ? path.resolve(input.activeLogFile) : undefined;

  if (activeLogFile && (await pathExists(activeLogFile))) {
    const activeStat = await fs.stat(activeLogFile);
    if (activeStat.size > input.maxBytes) {
      const rotatedName = `${path.basename(activeLogFile, path.extname(activeLogFile))}-${Date.now()}${path.extname(activeLogFile)}`;
      const rotatedPath = path.join(path.dirname(activeLogFile), rotatedName);
      await fs.rename(activeLogFile, rotatedPath);
      await fs.writeFile(activeLogFile, "", "utf8");
      rotated.push(rotatedPath);
    }
  }

  const entries = await fs.readdir(directory, { withFileTypes: true });
  const files = await Promise.all(
    entries
      .filter((entry) => entry.isFile())
      .map(async (entry) => {
        const filePath = path.join(directory, entry.name);
        const stat = await fs.stat(filePath);
        return { filePath, mtimeMs: stat.mtimeMs };
      })
  );

  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const stale of files.slice(input.maxFiles)) {
    await fs.rm(stale.filePath, { force: true });
    removed.push(stale.filePath);
  }

  return { directory, rotated, removed };
}

async function readFileCommand(input) {
  const filePath = resolveManagedPath(input.path);
  const content = await fs.readFile(filePath, "utf8");
  return {
    path: filePath,
    content
  };
}

async function writeFileCommand(input) {
  const filePath = resolveManagedPath(input.path);
  const content = String(input.content ?? "");
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, "utf8");
  return {
    ok: true,
    path: filePath,
    bytes: Buffer.byteLength(content, "utf8")
  };
}

async function listPathCommand(input) {
  const dirPath = resolveManagedPath(input.path);
  const entries = await fs.readdir(dirPath, { withFileTypes: true });
  const items = entries
    .map((entry) => ({
      name: entry.name,
      type: entry.isDirectory() ? "directory" : "file"
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  return {
    path: dirPath,
    items
  };
}

async function deleteFileCommand(input) {
  const targetPath = resolveManagedPath(input.path);
  const recursive = input.recursive ?? true;
  const force = input.force ?? false;
  assertSafeTarget(targetPath);
  await fs.rm(targetPath, { recursive, force });
  return {
    ok: true,
    path: targetPath
  };
}

export async function executeFileCommand(commandName, input = {}) {
  switch (commandName) {
    case "file.read":
      return readFileCommand(input);
    case "file.write":
      return writeFileCommand(input);
    case "file.list":
      return listPathCommand(input);
    case "file.delete":
      return deleteFileCommand(input);
    case "file.check.space":
      return checkSpace(input);
    case "file.list.installs":
      return listInstalls();
    case "file.get.install.info":
      return getInstallInfo(input);
    case "file.delete.path":
      return deletePath(input);
    case "file.rotate.logs":
      return rotateLogs(input);
    default:
      throw new Error(`Unknown file command: ${commandName}`);
  }
}
