// Supervises the long-lived Python sidecar and speaks its line-delimited JSON
// protocol. One process serves every bank; it is started lazily and restarted
// on the next call if it dies.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export interface SidecarOptions {
  python: string;
  script: string;
  cwd: string;
  env: Record<string, string>;
  log: { debug(message: string): void; warn(message: string): void };
}

const START_TIMEOUT_MS = 60_000;
const CALL_TIMEOUT_MS = 60_000;
const STOP_GRACE_MS = 3_000;

export class Sidecar {
  private child: ChildProcessWithoutNullStreams | null = null;
  private booting: ChildProcessWithoutNullStreams | null = null;
  private starting: Promise<ChildProcessWithoutNullStreams> | null = null;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;

  constructor(private readonly options: SidecarOptions) {}

  async call<T>(op: string, args: Record<string, unknown> = {}, timeoutMs = CALL_TIMEOUT_MS): Promise<T> {
    const child = await this.ensureStarted();
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`memory sidecar timed out after ${timeoutMs}ms on "${op}"`));
        this.killHung(child, op);
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
      child.stdin.write(`${JSON.stringify({ id, op, args })}\n`, (error) => {
        if (error) this.settle(id, error);
      });
    });
  }

  async stop(): Promise<void> {
    const child = this.child ?? this.booting;
    this.child = null;
    this.booting = null;
    this.starting = null;
    this.failAll(new Error("memory sidecar stopped"));
    if (!child || child.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      const forceKill = setTimeout(() => child.kill(), STOP_GRACE_MS);
      child.once("exit", () => {
        clearTimeout(forceKill);
        resolve();
      });
      child.stdin.end();
    });
  }

  private ensureStarted(): Promise<ChildProcessWithoutNullStreams> {
    if (this.child && this.child.exitCode === null) return Promise.resolve(this.child);
    this.starting ??= this.start().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private start(): Promise<ChildProcessWithoutNullStreams> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.options.python, [this.options.script], {
        cwd: this.options.cwd,
        env: this.options.env,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
      this.booting = child;
      const startTimer = setTimeout(() => {
        child.kill();
        reject(new Error("memory sidecar did not become ready"));
      }, START_TIMEOUT_MS);
      let ready = false;

      createInterface({ input: child.stdout }).on("line", (line) => {
        let message: { event?: string; id?: number; ok?: boolean; result?: unknown; error?: string };
        try {
          message = JSON.parse(line);
        } catch {
          this.options.log.debug(`non-protocol stdout: ${line.slice(0, 200)}`);
          return;
        }
        if (message.event === "ready") {
          ready = true;
          clearTimeout(startTimer);
          this.child = child;
          this.booting = null;
          resolve(child);
          return;
        }
        if (typeof message.id === "number") {
          if (message.ok) this.settle(message.id, undefined, message.result);
          else this.settle(message.id, new Error(message.error ?? "memory sidecar error"));
        }
      });
      createInterface({ input: child.stderr }).on("line", (line) => this.options.log.debug(`sidecar: ${line.slice(0, 300)}`));
      child.on("error", (error) => {
        clearTimeout(startTimer);
        if (!ready) reject(error);
        this.failAll(error);
      });
      child.on("exit", (code, signal) => {
        clearTimeout(startTimer);
        if (this.child === child) this.child = null;
        if (this.booting === child) this.booting = null;
        const reason = new Error(`memory sidecar exited (${signal ?? code})`);
        if (!ready) reject(reason);
        this.failAll(reason);
      });
      child.stdin.on("error", () => undefined);
    });
  }

  private killHung(child: ChildProcessWithoutNullStreams, op: string): void {
    if (this.child !== child || child.exitCode !== null) return;
    this.options.log.warn(`memory sidecar stuck on "${op}"; restarting it on the next call`);
    this.child = null;
    child.kill();
  }

  private settle(id: number, error?: Error, result?: unknown): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    if (error) entry.reject(error);
    else entry.resolve(result);
  }

  private failAll(error: Error): void {
    for (const id of [...this.pending.keys()]) this.settle(id, error);
  }
}
