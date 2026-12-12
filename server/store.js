import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const defaultDirectory = process.platform === "win32" && process.env.LOCALAPPDATA
  ? join(process.env.LOCALAPPDATA, "RelayDesk")
  : join(homedir(), ".relaydesk");
export const dataDirectory = resolve(process.env.RELAY_DATA_DIR || defaultDirectory);
mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });

function read(name, fallback) {
  try {
    return JSON.parse(readFileSync(join(dataDirectory, name + ".json"), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return fallback;
    throw error;
  }
}

function write(name, value) {
  const file = join(dataDirectory, name + ".json");
  const temp = file + "." + randomUUID() + ".tmp";
  writeFileSync(temp, JSON.stringify(value, null, 2), { mode: 0o600, flag: "wx" });
  renameSync(temp, file);
}

export const state = read("workspace", { threads: [], profiles: [], projects: [] });
state.projects ??= [];
export const credentials = read("credentials", {});
export const hostId = read("host", null) ?? "urn:uuid:" + randomUUID();
write("host", hostId);

export const saveWorkspace = () => write("workspace", state);
export const saveCredentials = () => write("credentials", credentials);
export const now = () => new Date().toISOString();
