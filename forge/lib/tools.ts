// Forge-built script tools. Each tool is a directory:
//   tool.json   { name, description, runtime: "python" | "node", entry, test, parameters (JSON Schema), timeoutSeconds }
//   <entry>     reads one JSON object (the arguments) from stdin, prints the result to stdout,
//               exits non-zero with a message on stderr on failure
//   <test>      runs the entry with sample arguments and exits non-zero if it misbehaves
// The user reads the files and activates the tool; Forge records a hash of the
// files then and refuses to run the tool if they change afterwards.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, relative, sep } from "node:path";
import { Ajv } from "ajv";
import { z } from "zod";
import { TOOL_NAME } from "../contract";

const SKIP = new Set(["__pycache__", "node_modules", ".pytest_cache", ".venv", "venv"]);
const MAX_FILES = 40;
const MAX_FILE_BYTES = 200_000;
const OUTPUT_CAP = 60_000;

export const manifestSchema = z.object({
  name: z.string().regex(TOOL_NAME),
  description: z.string().trim().min(10).max(400),
  runtime: z.enum(["python", "node"]),
  entry: z.string().regex(/^[\w.-]+$/, "a file name in the tool directory"),
  test: z.string().regex(/^[\w.-]+$/, "a file name in the tool directory"),
  parameters: z.record(z.string(), z.unknown()),
  timeoutSeconds: z.number().int().min(1).max(600).default(60),
});
export type ToolManifest = z.infer<typeof manifestSchema>;

/** Relative paths of the tool's files, sorted, skipping caches. */
export function toolFiles(dir: string): string[] {
  const found: string[] = [];
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (SKIP.has(entry.name) || entry.name.endsWith(".pyc")) continue;
      const path = join(current, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) found.push(relative(dir, path).split(sep).join("/"));
      if (found.length > MAX_FILES) throw new Error(`A tool may hold at most ${MAX_FILES} files`);
    }
  };
  walk(dir);
  return found.sort();
}

/** Hash over every file's path and bytes: what the user approved. */
export function hashTool(dir: string): string {
  const hash = createHash("sha256");
  for (const file of toolFiles(dir)) {
    const path = join(dir, file);
    if (statSync(path).size > MAX_FILE_BYTES) throw new Error(`${file} is larger than ${MAX_FILE_BYTES} bytes`);
    hash.update(file).update("\0").update(readFileSync(path)).update("\0");
  }
  return hash.digest("hex");
}

/** The parsed, checked tool.json. Throws a readable error when it is missing or invalid. */
export function readManifest(dir: string): ToolManifest {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(dir, "tool.json"), "utf8"));
  } catch (error) {
    throw new Error(`tool.json is missing or not JSON: ${error instanceof Error ? error.message : error}`);
  }
  const parsed = manifestSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`tool.json is invalid: ${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`);
  const manifest = parsed.data;
  if (manifest.parameters.type !== "object") throw new Error('tool.json parameters must be a JSON Schema with "type": "object"');
  try {
    new Ajv({ strict: false }).compile(manifest.parameters);
  } catch (error) {
    throw new Error(`tool.json parameters is not a valid JSON Schema: ${error instanceof Error ? error.message : error}`);
  }
  for (const file of [manifest.entry, manifest.test]) {
    try {
      statSync(join(dir, file));
    } catch {
      throw new Error(`${file} named in tool.json does not exist`);
    }
  }
  return manifest;
}

/** Check arguments against the tool's JSON Schema; returns an error message or null. */
export function checkArguments(manifest: ToolManifest, args: unknown): string | null {
  const validate = new Ajv({ strict: false, allErrors: true }).compile(manifest.parameters);
  if (validate(args)) return null;
  return (validate.errors ?? []).map((error) => `${error.instancePath || "arguments"} ${error.message}`).join("; ");
}

export interface RunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

let cachedPython: string | null = null;
function pythonCommand(): string {
  if (cachedPython !== null) return cachedPython;
  const candidates = process.platform === "win32" ? ["python", "python3"] : ["python3", "python"];
  for (const candidate of candidates) {
    const check = spawnSync(candidate, ["--version"], { windowsHide: true, stdio: "ignore" });
    if (check.status === 0) {
      cachedPython = candidate;
      return candidate;
    }
  }
  cachedPython = candidates[0]!;
  return cachedPython;
}

function runtimeCommand(runtime: ToolManifest["runtime"]): string {
  return runtime === "python" ? pythonCommand() : "node";
}

/**
 * Environment for a tool process. Tools run inside the bb server, whose PATH may not
 * carry the bb CLI, so include BB's host-daemon directory and ~/.bb/bin.
 */
export function toolEnv(base: NodeJS.ProcessEnv = process.env, execPath: string = process.execPath): NodeJS.ProcessEnv {
  const cli = [
    join(dirname(execPath), "resources", "app.asar.unpacked", "node_modules", "bb-app", "host-daemon", "dist"),
    join(dirname(execPath), "..", "Resources", "app.asar.unpacked", "node_modules", "bb-app", "host-daemon", "dist"),
    join(homedir(), ".bb", "bin"),
  ].filter((dir) => existsSync(dir));
  const key = Object.keys(base).find((name) => name.toLowerCase() === "path") ?? "PATH";
  const path = [...cli, base[key] ?? ""].filter((part) => part !== "").join(delimiter);
  return { ...base, [key]: path, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" };
}

/** Run one script in the tool directory with JSON on stdin, bounded in time and output. */
export function runScript(dir: string, manifest: ToolManifest, file: string, input: string, signal?: AbortSignal): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(runtimeCommand(manifest.runtime), [file], {
      cwd: dir,
      windowsHide: true,
      env: toolEnv(),
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const cap = (current: string, chunk: Buffer) => (current.length >= OUTPUT_CAP ? current : current + chunk.toString("utf8"));
    child.stdout.on("data", (chunk: Buffer) => (stdout = cap(stdout, chunk)));
    child.stderr.on("data", (chunk: Buffer) => (stderr = cap(stderr, chunk)));
    let exited = false;
    const kill = () => {
      if (exited) return;
      timedOut = true;
      if (process.platform === "win32" && child.pid !== undefined) {
        spawn("taskkill", ["/F", "/T", "/PID", String(child.pid)], { windowsHide: true, stdio: "ignore" }).on("error", () => child.kill());
      } else {
        child.kill("SIGTERM");
      }
    };
    const timer = setTimeout(kill, manifest.timeoutSeconds * 1000);
    if (signal?.aborted) kill();
    else signal?.addEventListener("abort", kill, { once: true });
    const settle = () => {
      exited = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", kill);
    };
    child.on("error", (error) => {
      settle();
      resolve({ exitCode: null, stdout, stderr: `${stderr}\n${error.message}`.trim(), timedOut });
    });
    child.on("exit", () => {
      exited = true;
    });
    child.on("close", (code) => {
      settle();
      resolve({
        exitCode: code,
        stdout: stdout.length >= OUTPUT_CAP ? `${stdout.slice(0, OUTPUT_CAP)}\n…[output cut at ${OUTPUT_CAP} chars]` : stdout,
        stderr: stderr.slice(0, 4000),
        timedOut,
      });
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(input);
  });
}

/** The tool's files for review, text only, each capped. */
export function readToolFiles(dir: string): Array<{ path: string; content: string; truncated: boolean }> {
  return toolFiles(dir).map((file) => {
    const bytes = readFileSync(join(dir, file));
    const binary = bytes.subarray(0, 8000).includes(0);
    const text = binary ? `[binary file, ${bytes.length} bytes]` : bytes.toString("utf8");
    return { path: file, content: text.slice(0, 40_000), truncated: text.length > 40_000 };
  });
}
