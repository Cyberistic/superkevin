import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import {
  parseProtocolLine,
  type ResultMessage,
  type RouteResultMessage,
} from "./protocol";
import type { RouteCandidatePayload } from "./routing";

export interface TinykevClientOptions {
  readonly pythonPath: string;
  readonly bridgePath: string;
  readonly tinykevPath: string;
  readonly model: string;
  readonly maxContext: number;
  readonly requestTimeoutMs: number;
}

export interface TinykevClientEvents {
  readonly log: (message: string) => void;
  readonly fatal: (message: string) => void;
  readonly ready?: (model: string) => void;
}

type PendingResponse = ResultMessage | RouteResultMessage;

interface PendingRequest {
  readonly expectedType: PendingResponse["type"];
  readonly resolve: (result: PendingResponse) => void;
  readonly reject: (error: Error) => void;
  readonly timeout: NodeJS.Timeout;
}

/** Owns one warm Python/model process and serializes requests over JSON lines. */
export class TinykevClient {
  private child: ChildProcessWithoutNullStreams | undefined;
  private readyPromise: Promise<void> | undefined;
  private resolveReady: (() => void) | undefined;
  private rejectReady: ((error: Error) => void) | undefined;
  private startupTimeout: NodeJS.Timeout | undefined;
  private ready = false;
  private disposed = false;
  private nextId = 1;
  private stdoutBuffer = "";
  private stderr = "";
  private readonly pending = new Map<number, PendingRequest>();

  public constructor(
    private readonly options: TinykevClientOptions,
    private readonly events: TinykevClientEvents,
  ) {}

  public isReady(): boolean {
    return this.ready && this.child !== undefined;
  }

  public async decide(state: Record<string, unknown>): Promise<ResultMessage> {
    const response = await this.sendRequest("result", { op: "decide", state });
    return response as ResultMessage;
  }

  public async route(
    state: Record<string, unknown>,
    candidates: readonly RouteCandidatePayload[],
  ): Promise<RouteResultMessage> {
    const response = await this.sendRequest("routeResult", { op: "route", state, candidates });
    return response as RouteResultMessage;
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.clearStartupTimeout();
    const error = new Error("tinykev client was stopped");
    this.failStartup(error);
    this.rejectAll(error);
    this.child?.kill();
    this.child = undefined;
  }

  private async sendRequest(
    expectedType: PendingResponse["type"],
    payload: Record<string, unknown>,
  ): Promise<PendingResponse> {
    await this.ensureStarted();
    const child = this.child;
    if (!child) {
      throw new Error("tinykev stopped before the request could be sent");
    }

    const id = this.nextId++;
    return new Promise<PendingResponse>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        // Recycle the worker process after a timeout so subsequent requests don't queue behind a wedged call.
        if (this.child === child) {
          this.ready = false;
          this.child = undefined;
          child.kill();
        }
        reject(new Error(`tinykev request ${id} timed out after ${this.options.requestTimeoutMs}ms`));
      }, this.options.requestTimeoutMs);
      this.pending.set(id, { expectedType, resolve, reject, timeout });
      child.stdin.write(`${JSON.stringify({ id, ...payload })}\n`, (error) => {
        if (error) {
          this.rejectRequest(id, error);
        }
      });
    });
  }

  private ensureStarted(): Promise<void> {
    if (this.disposed) {
      return Promise.reject(new Error("tinykev client was stopped"));
    }
    if (!this.child) {
      this.launch();
    }
    return this.readyPromise ?? Promise.reject(new Error("tinykev could not start"));
  }

  private launch(): void {
    this.ready = false;
    this.stderr = "";
    this.clearStartupTimeout();
    this.readyPromise = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    this.startupTimeout = setTimeout(() => {
      if (!this.ready && this.child) {
        const error = new Error("tinykev timed out while loading the model (120s). See Output -> Superkevin.");
        const stale = this.child;
        this.child = undefined;
        stale.kill();
        this.failStartup(error);
        this.rejectAll(error);
      }
    }, 120_000);

    const tinygrad = join(this.options.tinykevPath, "vendor", "tinygrad");
    const pythonPath = [tinygrad, this.options.tinykevPath, process.env.PYTHONPATH]
      .filter((entry): entry is string => Boolean(entry))
      .join(delimiter);

    // GUI-launched VS Code on macOS can inherit a minimal PATH where /usr/bin/python3 (3.9)
    // shadows Homebrew / ~/.local Python 3.11+. Ensure user/Homebrew bin dirs come first.
    const existingPath = process.env.PATH ?? "";
    const pathEntries = existingPath.split(delimiter).filter(Boolean);
    const macPreferredBins =
      process.platform === "darwin" && this.options.pythonPath === "python3"
        ? [join(homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"].filter(
            (dir) => !pathEntries.includes(dir),
          )
        : [];
    const spawnPath = [...macPreferredBins, ...pathEntries].join(delimiter);

    const child = spawn(
      this.options.pythonPath,
      [
        this.options.bridgePath,
        "--tinykev",
        this.options.tinykevPath,
        "--model",
        this.options.model,
        "--max-context",
        String(this.options.maxContext),
      ],
      {
        cwd: this.options.tinykevPath,
        env: {
          ...process.env,
          ...(spawnPath ? { PATH: spawnPath } : {}),
          PYTHONPATH: pythonPath,
          PYTHONUNBUFFERED: "1",
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    this.child = child;
    this.events.log(`Starting ${this.options.model} with ${this.options.pythonPath}`);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.onStdout(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      this.stderr = `${this.stderr}${chunk}`.slice(-8000);
      this.events.log(chunk.trimEnd());
    });
    child.once("error", (error) => {
      const wrapped = new Error(`Could not run ${this.options.pythonPath}: ${error.message}`);
      this.failStartup(wrapped);
      this.rejectAll(wrapped);
      this.events.fatal(wrapped.message);
    });
    child.once("close", (code) => {
      if (this.child === child) {
        this.child = undefined;
      }
      if (this.disposed) {
        return;
      }
      const detail = this.stderr.trim().split("\n").slice(-3).join("\n");
      const error = new Error(
        `tinykev exited with code ${code ?? "unknown"}${detail ? `\n${detail}` : ""}`,
      );
      this.failStartup(error);
      this.rejectAll(error);
      if (code !== 0) {
        this.events.fatal(error.message);
      }
    });
  }

  private onStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    const lines = this.stdoutBuffer.split("\n");
    this.stdoutBuffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      try {
        const message = parseProtocolLine(trimmed);
        if (message) {
          this.onMessage(message);
        } else {
          this.events.log(trimmed);
        }
      } catch (error) {
        this.events.log(error instanceof Error ? error.message : String(error));
      }
    }
  }

  private onMessage(message: ReturnType<typeof parseProtocolLine>): void {
    if (!message) {
      return;
    }
    if (message.type === "ready") {
      this.clearStartupTimeout();
      this.ready = true;
      this.resolveReady?.();
      this.events.ready?.(message.model);
      this.events.log(`Ready: ${message.model}`);
      return;
    }
    if (message.type === "result" || message.type === "routeResult") {
      const request = this.pending.get(message.id);
      if (request) {
        clearTimeout(request.timeout);
        this.pending.delete(message.id);
        if (request.expectedType !== message.type) {
          request.reject(
            new Error(`Expected ${request.expectedType} for request ${message.id}, got ${message.type}`),
          );
        } else {
          request.resolve(message);
        }
      }
      return;
    }

    const error = new Error(message.message);
    if (message.id !== undefined) {
      this.rejectRequest(message.id, error);
    } else {
      this.failStartup(error);
      this.rejectAll(error);
      this.events.fatal(error.message);
    }
  }

  private rejectRequest(id: number, error: Error): void {
    const request = this.pending.get(id);
    if (request) {
      clearTimeout(request.timeout);
      this.pending.delete(id);
      request.reject(error);
    }
  }

  private rejectAll(error: Error): void {
    for (const request of this.pending.values()) {
      clearTimeout(request.timeout);
      request.reject(error);
    }
    this.pending.clear();
  }

  private clearStartupTimeout(): void {
    if (this.startupTimeout) {
      clearTimeout(this.startupTimeout);
      this.startupTimeout = undefined;
    }
  }

  private failStartup(error: Error): void {
    this.clearStartupTimeout();
    if (!this.ready) {
      this.rejectReady?.(error);
    }
  }
}
