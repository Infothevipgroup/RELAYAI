import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { open, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const maxFileBytes = 160_000;
const changing = new Set();

async function git(folder, ...args) {
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => !name.toUpperCase().startsWith("GIT_")));
  const { stdout } = await exec("git", [
    "--no-optional-locks", "-c", "core.fsmonitor=false", "-C", folder, ...args,
  ], { env, windowsHide: true, timeout: 15_000, maxBuffer: 8 * 1024 * 1024 });
  return stdout;
}

export async function repoRoot(folder) {
  if (typeof folder !== "string" || !isAbsolute(folder) || /[\u0000\r\n]/u.test(folder)) {
    throw new Error("Enter the full path to a local Git repository.");
  }
  try {
    const location = await realpath(folder);
    const root = (await git(location, "rev-parse", "--show-toplevel")).trim();
    return await realpath(root);
  } catch (error) {
    if (error.code === "ENOENT") throw new Error("The folder or Git executable could not be found.");
    throw new Error("Git could not open this folder as a repository.");
  }
}

function repoPath(value) {
  if (typeof value !== "string" || value.length > 1500 || /[\\:\u0000\r\n]/u.test(value)) {
    throw new Error("Choose a file using its path inside the repository.");
  }
  const parts = value.split("/");
  if (parts.some(part => !part || part === "." || part === ".." || part.toLowerCase() === ".git")) {
    throw new Error("Choose a file using its path inside the repository.");
  }
  return value;
}

function equalPath(first, second) {
  return process.platform === "win32" ? first.toLowerCase() === second.toLowerCase() : first === second;
}

async function folderOf(project) {
  if (!project?.repo) throw new Error("Link a Git repository to this project first.");
  const folder = await realpath(project.repo).catch(() => "");
  if (!folder || !equalPath(folder, project.repo)) throw new Error("The linked repository folder has moved.");
  return folder;
}

const fileList = output => [...new Set(output.split("\0").filter(Boolean))];

export async function listRepoFiles(project, filter = "") {
  const folder = await folderOf(project);
  try {
    const listing = await git(folder, "ls-files", "-z", "--cached", "--others", "--exclude-standard");
    const query = typeof filter === "string" ? filter.toLowerCase().trim() : "";
    const matches = fileList(listing).filter(path => path.toLowerCase().includes(query));
    return { files: matches.slice(0, 250), count: matches.length };
  } catch {
    throw new Error("Git could not list the files in this repository.");
  }
}

async function checkFile(project, requested) {
  const path = repoPath(requested);
  const folder = await folderOf(project);
  const intended = resolve(folder, ...path.split("/"));
  const fromRoot = relative(folder, intended);
  if (!fromRoot || fromRoot === ".." || fromRoot.startsWith(".." + sep) || isAbsolute(fromRoot)) {
    throw new Error("The file must be inside the linked repository.");
  }
  const actual = await realpath(intended).catch(() => "");
  if (!actual || !equalPath(actual, intended)) throw new Error("This file is missing or points somewhere else.");
  const listing = await git(folder, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ":(literal)" + path);
  if (!fileList(listing).includes(path)) throw new Error("Choose a tracked or non-ignored file in this repository.");
  return actual;
}

async function readFileState(filename) {
  const handle = await open(filename, "r");
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxFileBytes) {
      throw new Error("Select an existing text file up to 160 KB.");
    }
    const buffer = Buffer.alloc(maxFileBytes + 1);
    // A file can grow or return short reads after stat().
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > maxFileBytes) throw new Error("Select an existing text file up to 160 KB.");
    const bytes = buffer.subarray(0, length);
    let text;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new Error("This editor supports UTF-8 text files.");
    }
    if (text.includes("\0")) throw new Error("This editor supports UTF-8 text files.");
    return {
      content: text.replace(/\r\n/g, "\n"),
      revision: createHash("sha256").update(bytes).digest("hex"),
      newline: text.includes("\r\n") && !text.replace(/\r\n/g, "").includes("\n") ? "\r\n" : "\n",
      bom: bytes[0] === 239 && bytes[1] === 187 && bytes[2] === 191,
      mode: info.mode & 0o777,
    };
  } finally {
    await handle.close();
  }
}

export async function getRepoFile(project, path) {
  const filename = await checkFile(project, path);
  const { content, revision } = await readFileState(filename);
  return { path, content, revision };
}

export async function saveRepoFile(project, { path, content, revision }) {
  if (typeof content !== "string" || typeof revision !== "string" || !/^[a-f0-9]{64}$/.test(revision)
      || content.includes("\0") || Buffer.byteLength(content) > maxFileBytes) {
    throw new Error("Send a reviewed UTF-8 replacement up to 160 KB.");
  }
  const filename = await checkFile(project, path);
  const key = process.platform === "win32" ? filename.toLowerCase() : filename;
  if (changing.has(key)) throw new Error("This file is already being saved. Try again.");
  changing.add(key);
  const temp = join(dirname(filename), "." + basename(filename) + ".relay-" + randomUUID() + ".tmp");
  let wroteTemp = false;
  try {
    const initial = await readFileState(filename);
    if (initial.revision !== revision) throw new Error("The file changed on disk. Reload it and review your changes again.");
    const updated = (initial.bom ? "\uFEFF" : "") + content.replace(/\r?\n/g, initial.newline);
    if (Buffer.byteLength(updated) > maxFileBytes) throw new Error("The saved file would exceed 160 KB.");
    if (content.replace(/\r?\n/g, "\n") === initial.content) return { path, content: initial.content, revision };
    await writeFile(temp, updated, { mode: initial.mode, flag: "wx" });
    wroteTemp = true;
    const target = await checkFile(project, path);
    if (!equalPath(target, filename) || (await readFileState(target)).revision !== revision) {
      throw new Error("The file changed on disk. Reload it and review your changes again.");
    }
    await rename(temp, filename);
    wroteTemp = false;
    return { path, content: content.replace(/\r?\n/g, "\n"), revision: createHash("sha256").update(updated).digest("hex") };
  } finally {
    if (wroteTemp) await unlink(temp).catch(() => {});
    changing.delete(key);
  }
}
