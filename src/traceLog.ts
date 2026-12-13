import { appendFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";

export function expandTracePath(configured: string, fallbackBaseDir: string): string | undefined {
  const trimmed = configured.trim();
  if (!trimmed) {
    return undefined;
  }
  if (trimmed === "~") {
    return homedir();
  }
  if (trimmed.startsWith("~/")) {
    return resolve(homedir(), trimmed.slice(2));
  }
  return isAbsolute(trimmed) ? trimmed : resolve(fallbackBaseDir, trimmed);
}

/** Opt-in JSONL logger for recording real Kev decisions and implicit user feedback for evals. */
export class TraceLogger {
  private dirReady = false;

  public constructor(
    private readonly filePath: string | undefined,
    private readonly onError: (message: string) => void,
  ) {}

  public record(entry: Record<string, unknown>): void {
    if (!this.filePath) {
      return;
    }
    const payload = `${JSON.stringify({ timestamp: new Date().toISOString(), ...entry })}\n`;
    void this.write(this.filePath, payload);
  }

  private async write(target: string, payload: string): Promise<void> {
    try {
      if (!this.dirReady) {
        await mkdir(dirname(target), { recursive: true });
        this.dirReady = true;
      }
      await appendFile(target, payload, "utf8");
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.onError(`Superkevin trace log write failed (${target}): ${detail}`);
    }
  }
}
