import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = path.resolve(__dirname, "..");
export const TEST_ROOT = tmpdir();
export async function loadTs(relOrAbs) {
  return import(path.join(PLUGIN_ROOT,relOrAbs));
}

export function makeFixture(prefix = "fx-") {
  mkdirSync(TEST_ROOT, { recursive: true });
  const base = mkdtempSync(path.join(TEST_ROOT, prefix));
  const dirs = {
    base,
    workspace: path.join(base, "workspace"),
    agent: path.join(base, "agent"),
    tmp: path.join(base, "tmp"),
  };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  return dirs;
}

export function cleanupFixture(fx) {
  try {
    rmSync(fx.base, { recursive: true, force: true });
  } catch {
    // best effort
  }
}

export function withEnv(env, fn) {
  const saved = {};
  for (const key of Object.keys(env)) {
    saved[key] = process.env[key];
    if (env[key] === undefined) delete process.env[key];
    else process.env[key] = env[key];
  }
  const restore = () => {
    for (const key of Object.keys(env)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  };
  try {
    const result = fn();
    if (result && typeof result.then === "function") {
      return result.finally(restore);
    }
    restore();
    return result;
  } catch (error) {
    restore();
    throw error;
  }
}
