// Python runtime for the Mnemosyne sidecar: a private venv under the plugin's
// data directory, so nothing touches the user's global Python or ~/.hermes.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Pinned: the sidecar reads Mnemosyne's working_memory table directly. */
export const MNEMOSYNE_SPEC = "mnemosyne-memory[embeddings]==3.15.1";
const PYTHON_VERSION = "3.12";

export interface RuntimePaths {
  root: string;
  venv: string;
  python: string;
  script: string;
  home: string;
  data: string;
  models: string;
  marker: string;
}

export function runtimeAt(root: string): RuntimePaths {
  const venv = join(root, "venv");
  return {
    root,
    venv,
    python: join(venv, process.platform === "win32" ? "Scripts/python.exe" : "bin/python"),
    script: join(root, "sidecar.py"),
    home: join(root, "home"),
    data: join(root, "data"),
    models: join(root, "models"),
    marker: join(root, "runtime.json"),
  };
}

/**
 * Environment for the sidecar. Deliberately a whitelist: Mnemosyne falls back
 * to a remote embeddings API when an OpenAI/OpenRouter key is present, which
 * would send memory text off this machine.
 */
export function sidecarEnv(paths: RuntimePaths): Record<string, string> {
  const inherited: Record<string, string> = {};
  for (const key of ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "windir", "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL"]) {
    const value = process.env[key];
    if (value !== undefined) inherited[key] = value;
  }
  return {
    ...inherited,
    HOME: paths.home,
    USERPROFILE: paths.home,
    HERMES_HOME: paths.home,
    MNEMOSYNE_DATA_DIR: paths.data,
    MNEMOSYNE_FASTEMBED_CACHE_DIR: paths.models,
    HF_HOME: join(paths.models, "hf"),
    HF_HUB_DISABLE_SYMLINKS_WARNING: "1",
    HF_HUB_DISABLE_TELEMETRY: "1",
    TOKENIZERS_PARALLELISM: "false",
    MNEMOSYNE_EMBEDDING_THREADS: "2",
    MNEMOSYNE_LLM_ENABLED: "false",
    BB_REAL_HOME: process.env.HOME ?? "",
    BB_REAL_USERPROFILE: process.env.USERPROFILE ?? "",
    OPENBLAS_NUM_THREADS: "1",
    OMP_NUM_THREADS: "1",
    MKL_NUM_THREADS: "1",
    PYTHONUTF8: "1",
    PYTHONIOENCODING: "utf-8",
    PYTHONUNBUFFERED: "1",
  };
}

interface RunResult {
  code: number | null;
  output: string;
}

function run(command: string, args: string[], signal: AbortSignal): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, signal });
    let output = "";
    const collect = (chunk: Buffer) => {
      output = (output + chunk.toString("utf8")).slice(-8000);
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, output }));
  });
}

async function succeeds(command: string, args: string[], signal: AbortSignal): Promise<boolean> {
  try {
    return (await run(command, args, signal)).code === 0;
  } catch {
    return false;
  }
}

async function must(command: string, args: string[], signal: AbortSignal, what: string): Promise<void> {
  const result = await run(command, args, signal);
  if (result.code !== 0) throw new Error(`${what} failed (exit ${result.code}): ${result.output.trim().slice(-1200)}`);
}

function installedSpec(paths: RuntimePaths): string | null {
  try {
    return (JSON.parse(readFileSync(paths.marker, "utf8")) as { spec?: string }).spec ?? null;
  } catch {
    return null;
  }
}

/** Create the venv and install Mnemosyne once; later starts return immediately. */
export async function ensureRuntime(paths: RuntimePaths, sidecarSource: string, signal: AbortSignal, log: (message: string) => void): Promise<void> {
  mkdirSync(paths.root, { recursive: true });
  for (const dir of [paths.home, paths.data, paths.models]) mkdirSync(dir, { recursive: true });
  writeFileSync(paths.script, sidecarSource, "utf8");
  if (existsSync(paths.python) && installedSpec(paths) === MNEMOSYNE_SPEC) return;

  const hasUv = await succeeds("uv", ["--version"], signal);
  if (hasUv) {
    log(`creating venv with uv (python ${PYTHON_VERSION})`);
    await must("uv", ["venv", "--allow-existing", "--python", PYTHON_VERSION, paths.venv], signal, "uv venv");
    log(`installing ${MNEMOSYNE_SPEC}`);
    await must("uv", ["pip", "install", "--python", paths.python, MNEMOSYNE_SPEC], signal, "uv pip install");
  } else {
    const candidates: Array<[string, string[]]> =
      process.platform === "win32"
        ? [
            ["python", []],
            ["py", ["-3"]],
            ["python3", []],
          ]
        : [
            ["python3", []],
            ["python", []],
          ];
    let created = false;
    for (const [command, prefix] of candidates) {
      if (!(await succeeds(command, [...prefix, "-c", "import sys; assert sys.version_info >= (3, 10)"], signal))) continue;
      log(`creating venv with ${command}`);
      await must(command, [...prefix, "-m", "venv", paths.venv], signal, `${command} -m venv`);
      created = true;
      break;
    }
    if (!created) throw new Error("No usable Python 3.10+ found. Install uv (https://docs.astral.sh/uv/) or Python 3.10+ and reload the plugin.");
    log(`installing ${MNEMOSYNE_SPEC}`);
    await must(paths.python, ["-m", "pip", "install", "--disable-pip-version-check", MNEMOSYNE_SPEC], signal, "pip install");
  }
  writeFileSync(paths.marker, JSON.stringify({ spec: MNEMOSYNE_SPEC, installedAt: new Date().toISOString() }), "utf8");
}
