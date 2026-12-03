import type { Logger } from "./context.ts";

type Level = "info" | "warn" | "error";

/** One JSON line per log entry, easy to read in any hosting dashboard. */
export function createLogger(sink: (line: string) => void = (line) => console.log(line)): Logger {
  const write = (level: Level, object: Record<string, unknown> | string, message?: string): void => {
    const fields = typeof object === "string" ? { msg: object } : { ...object, ...(message ? { msg: message } : {}) };
    sink(JSON.stringify({ time: new Date().toISOString(), level, ...fields }));
  };
  return {
    info: (object, message) => write("info", object, message),
    warn: (object, message) => write("warn", object, message),
    error: (object, message) => write("error", object, message),
  };
}
