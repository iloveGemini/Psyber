/** macOS native Swift helper discovery, compilation, and persistent stdio NDJSON daemon client. */

import { randomUUID } from "node:crypto";
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  renameSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Subprocess } from "bun";
import { CoWatchConfig, findCowatchDir, getConfig } from "./config.js";

function expandHome(p: string): string {
  if (!p) return "";
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return p;
}

function isExecutable(p: string): boolean {
  try {
    accessSync(p, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isDirWritable(dirPath: string): boolean {
  try {
    accessSync(dirPath, fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function isUpToDateExecutable(binPath: string, swiftSrc: string | null): boolean {
  if (!existsSync(binPath) || !isExecutable(binPath)) return false;
  if (!swiftSrc) return true;
  try {
    return statSync(swiftSrc).mtimeMs <= statSync(binPath).mtimeMs;
  } catch {
    return true;
  }
}

const inflightCompiles = new Map<string, Promise<string>>();

export function findSwiftSource(cowatchDirOverride?: string): string | null {
  const cwDir = findCowatchDir(cowatchDirOverride);
  const candidates = [
    cwDir ? join(cwDir, "cowatch_helper.swift") : "",
    join(process.cwd(), "cowatch_helper.swift"),
    join(process.cwd(), "../cowatch/cowatch_helper.swift"),
  ].filter(Boolean);
  for (const cand of candidates) {
    if (existsSync(cand)) return cand;
  }
  return null;
}

export function resolveHelperBin(config?: CoWatchConfig | null): string {
  const cfg = config ?? getConfig();
  if (cfg.helperBinOverride) {
    return expandHome(cfg.helperBinOverride);
  }
  const swiftSrc = findSwiftSource(cfg.cowatchDir);
  const cwDir = findCowatchDir(cfg.cowatchDir);
  const binDir = join(cfg.dataDir, "bin");
  const fallbackBin = join(binDir, "cowatch_helper");
  if (cwDir) {
    const repoBin = join(cwDir, "cowatch_helper");
    if (isUpToDateExecutable(repoBin, swiftSrc)) {
      return repoBin;
    }
    if (isUpToDateExecutable(fallbackBin, swiftSrc)) {
      return fallbackBin;
    }
    if (existsSync(join(cwDir, "cowatch_helper.swift"))) {
      // 优先编译到主仓 cowatch/cowatch_helper；若部署目录只读则回退到 dataDir/bin/cowatch_helper
      if (isDirWritable(cwDir)) {
        return repoBin;
      }
      mkdirSync(binDir, { recursive: true });
      return fallbackBin;
    }
  }
  if (isUpToDateExecutable(fallbackBin, swiftSrc)) {
    return fallbackBin;
  }
  mkdirSync(binDir, { recursive: true });
  return fallbackBin;
}

function prepareCompileContext(config?: CoWatchConfig | null): {
  helperBin: string;
  swiftSrc: string | null;
  needCompile: boolean;
} {
  const cfg = config ?? getConfig();
  cfg.ensureDirs();
  const helperBin = resolveHelperBin(cfg);
  const swiftSrc = findSwiftSource(cfg.cowatchDir);

  let needCompile = !existsSync(helperBin);
  if (!needCompile && swiftSrc) {
    try {
      if (statSync(swiftSrc).mtimeMs > statSync(helperBin).mtimeMs) {
        needCompile = true;
      }
    } catch {
      // ignore stat errors
    }
  }
  return { helperBin, swiftSrc, needCompile };
}

function requireCompileInputs(swiftSrc: string | null): { swiftSrc: string; swiftc: string } {
  if (!swiftSrc) {
    throw new Error(
      "未找到原生 Swift 助手源码（cowatch_helper.swift）或预编译二进制。",
    );
  }
  const swiftc = Bun.which("swiftc");
  if (!swiftc) {
    throw new Error(
      "未检测到 swiftc 编译器。请先运行 `xcode-select --install` 安装 macOS Command Line Tools，" +
        "或通过环境变量 COWATCH_HELPER_BIN 指定预编译好的二进制路径。",
    );
  }
  return { swiftSrc, swiftc };
}

export function ensureCompiled(config?: CoWatchConfig | null): string {
  const { helperBin, swiftSrc, needCompile } = prepareCompileContext(config);
  if (!needCompile) return helperBin;

  const inputs = requireCompileInputs(swiftSrc);
  mkdirSync(dirname(helperBin), { recursive: true });
  const tmpBin = `${helperBin}.compiling.${process.pid}.${randomUUID().slice(0, 8)}`;
  try {
    const res = Bun.spawnSync([inputs.swiftc, "-O", inputs.swiftSrc, "-o", tmpBin], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (res.exitCode !== 0) {
      const errText = new TextDecoder().decode(res.stderr).trim();
      throw new Error(`Swift 助手编译失败 (exit ${res.exitCode}): ${errText}`);
    }
    renameSync(tmpBin, helperBin);
    return helperBin;
  } finally {
    if (existsSync(tmpBin)) {
      try {
        unlinkSync(tmpBin);
      } catch {
        // ignore
      }
    }
  }
}

export async function ensureCompiledAsync(
  config?: CoWatchConfig | null,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) {
    throw new Error("已取消编译原生 Swift 助手");
  }
  const { helperBin, swiftSrc, needCompile } = prepareCompileContext(config);
  if (!needCompile) return helperBin;

  const inputs = requireCompileInputs(swiftSrc);
  let task = inflightCompiles.get(helperBin);
  if (!task) {
    task = (async () => {
      mkdirSync(dirname(helperBin), { recursive: true });
      const tmpBin = `${helperBin}.compiling.${process.pid}.${randomUUID().slice(0, 8)}`;
      const proc = Bun.spawn([inputs.swiftc, "-O", inputs.swiftSrc, "-o", tmpBin], {
        stdout: "ignore",
        stderr: "pipe",
      });
      try {
        const [exitCode, stderrText] = await Promise.all([
          proc.exited,
          new Response(proc.stderr).text(),
        ]);
        if (exitCode !== 0) {
          throw new Error(`Swift 助手编译失败 (exit ${exitCode}): ${stderrText.trim()}`);
        }
        renameSync(tmpBin, helperBin);
        return helperBin;
      } finally {
        if (existsSync(tmpBin)) {
          try {
            unlinkSync(tmpBin);
          } catch {
            // ignore
          }
        }
      }
    })().finally(() => {
      inflightCompiles.delete(helperBin);
    });
    inflightCompiles.set(helperBin, task);
  }

  if (!signal) {
    return await task;
  }
  return await new Promise<string>((resolvePromise, rejectPromise) => {
    if (signal.aborted) {
      rejectPromise(new Error("已取消编译原生 Swift 助手"));
      return;
    }
    const onAbort = () => rejectPromise(new Error("已取消编译原生 Swift 助手"));
    signal.addEventListener("abort", onAbort, { once: true });
    task!.then(
      (bin) => {
        signal.removeEventListener("abort", onAbort);
        resolvePromise(bin);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        rejectPromise(err);
      },
    );
  });
}

/**
 * Persistent stdin/stdout NDJSON client for `cowatch_helper --daemon`
 * (ScreenCaptureKit video + AudioRingBuffer + warm Apple Vision).
 */
export class HelperDaemonClient {
  private proc: Subprocess<"pipe", "pipe", "ignore"> | null = null;
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private rxChunks: Uint8Array[] = [];
  private closed = false;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly decoder = new TextDecoder("utf-8");
  private readonly encoder = new TextEncoder();

  constructor(readonly helperBin: string) {}

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private resetProcLocked(): void {
    const proc = this.proc;
    const reader = this.reader;
    this.proc = null;
    this.reader = null;
    this.rxChunks = [];
    if (reader) {
      try {
        void reader.cancel().catch(() => {});
      } catch {
        // ignore
      }
    }
    if (!proc) return;
    try {
      proc.stdin.end();
    } catch {
      // ignore
    }
    try {
      if (proc.exitCode === null) {
        proc.kill("SIGTERM");
        const killTimer = setTimeout(() => {
          try {
            if (proc.exitCode === null) proc.kill("SIGKILL");
          } catch {
            // ignore
          }
        }, 600);
        killTimer.unref?.();
        void proc.exited.then(
          () => clearTimeout(killTimer),
          () => clearTimeout(killTimer),
        );
      }
    } catch {
      // ignore
    }
  }

  private ensureStartedLocked(): Subprocess<"pipe", "pipe", "ignore"> | null {
    if (this.closed) return null;
    if (this.proc && this.proc.exitCode === null) {
      return this.proc;
    }
    this.resetProcLocked();
    if (!this.helperBin || !existsSync(this.helperBin)) {
      return null;
    }
    try {
      const proc = Bun.spawn([this.helperBin, "--daemon"], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "ignore",
      });
      this.proc = proc;
      this.reader = proc.stdout.getReader();
      this.rxChunks = [];
      return proc;
    } catch {
      this.proc = null;
      this.reader = null;
      return null;
    }
  }

  private extractLineFromBuffer(): Uint8Array | null {
    let total = 0;
    for (const c of this.rxChunks) total += c.length;
    if (total === 0) return null;
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const c of this.rxChunks) {
      merged.set(c, offset);
      offset += c.length;
    }
    const nlIdx = merged.indexOf(10); // '\n'
    if (nlIdx === -1) {
      this.rxChunks = [merged];
      return null;
    }
    const line = merged.slice(0, nlIdx);
    const rest = merged.slice(nlIdx + 1);
    this.rxChunks = rest.length > 0 ? [rest] : [];
    return line;
  }

  private async readLineWithTimeoutLocked(timeoutMs: number): Promise<string | null> {
    const reader = this.reader;
    if (!reader) return null;

    const existing = this.extractLineFromBuffer();
    if (existing !== null) {
      return this.decoder.decode(existing);
    }

    const deadline = Date.now() + Math.max(50, timeoutMs);
    while (true) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return null;

      let timer: ReturnType<typeof setTimeout> | null = null;
      const timeoutPromise = new Promise<{ timeout: true }>((resolve) => {
        timer = setTimeout(() => resolve({ timeout: true }), remaining);
      });
      const readPromise = reader
        .read()
        .then((res) => ({ timeout: false as const, res }))
        .catch(() => ({ timeout: false as const, res: { done: true as const, value: undefined } }));

      const race = await Promise.race([readPromise, timeoutPromise]);
      if (timer) clearTimeout(timer);

      if (race.timeout) {
        return null;
      }
      const { done, value } = race.res;
      if (value && value.length > 0) {
        this.rxChunks.push(value);
        const line = this.extractLineFromBuffer();
        if (line !== null) {
          return this.decoder.decode(line);
        }
      }
      if (done) {
        return null;
      }
    }
  }

  private async sendAndReadLocked(
    proc: Subprocess<"pipe", "pipe", "ignore">,
    payload: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<Record<string, unknown> | null> {
    try {
      const lineOut = `${JSON.stringify(payload)}\n`;
      proc.stdin.write(this.encoder.encode(lineOut));
      await proc.stdin.flush();

      const rawLine = await this.readLineWithTimeoutLocked(timeoutMs);
      if (!rawLine) {
        this.resetProcLocked();
        return null;
      }
      const parsed = JSON.parse(rawLine);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      this.resetProcLocked();
      return null;
    }
  }

  async request(
    payload: Record<string, unknown>,
    timeoutSec = 5.0,
  ): Promise<Record<string, unknown> | null> {
    return this.serialize(async () => {
      const proc = this.ensureStartedLocked();
      if (!proc) return null;
      return this.sendAndReadLocked(proc, payload, timeoutSec * 1000);
    });
  }

  async requestIfRunning(
    payload: Record<string, unknown>,
    timeoutSec = 5.0,
  ): Promise<Record<string, unknown> | null> {
    return this.serialize(async () => {
      const proc = this.proc;
      if (!proc || proc.exitCode !== null) return null;
      return this.sendAndReadLocked(proc, payload, timeoutSec * 1000);
    });
  }

  async stopStream(): Promise<void> {
    await this.requestIfRunning({ cmd: "stop_stream" }, 1.5);
  }

  async close(): Promise<void> {
    await this.serialize(async () => {
      this.closed = true;
      const proc = this.proc;
      if (proc && proc.exitCode === null) {
        try {
          proc.stdin.write(this.encoder.encode('{"cmd":"quit"}\n'));
          await proc.stdin.flush();
          let closeTimer: ReturnType<typeof setTimeout> | null = null;
          try {
            await Promise.race([
              proc.exited,
              new Promise<void>((r) => {
                closeTimer = setTimeout(r, 450);
                closeTimer.unref?.();
              }),
            ]);
          } finally {
            if (closeTimer !== null) clearTimeout(closeTimer);
          }
        } catch {
          // ignore
        }
      }
      this.resetProcLocked();
    });
  }
}
