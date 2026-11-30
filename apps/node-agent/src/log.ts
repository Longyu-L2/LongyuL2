/**
 * Log lines for the person running the server: one plain sentence each, with the time in UTC.
 * Warnings and errors say what to do. Nothing secret is ever written here.
 */

export type Level = "info" | "warn" | "error";
export type Logger = { info(text: string): void; warn(text: string): void; error(text: string): void };

const stamp = (ms: number) => `${new Date(ms).toISOString().replace("T", " ").slice(0, 19)} UTC`;
const prefix: Record<Level, string> = { info: "", warn: "Warning: ", error: "Problem: " };

export function consoleLogger(now: () => number = Date.now): Logger {
  const write = (level: Level, text: string) => {
    const line = `${stamp(now())}  ${prefix[level]}${text}`;
    if (level === "info") console.log(line);
    else console.error(line);
  };
  return { info: (t) => write("info", t), warn: (t) => write("warn", t), error: (t) => write("error", t) };
}

/** Keeps every line, for tests. */
export function memoryLogger(): Logger & { lines: { level: Level; text: string }[]; text(): string } {
  const lines: { level: Level; text: string }[] = [];
  return {
    lines,
    info: (text) => lines.push({ level: "info", text }),
    warn: (text) => lines.push({ level: "warn", text }),
    error: (text) => lines.push({ level: "error", text }),
    text: () => lines.map((l) => `${prefix[l.level]}${l.text}`).join("\n"),
  };
}

/** 2901727 as "2,901,727". */
export const count = (n: number) => n.toLocaleString("en-US");

/** A span of seconds in words: "40 seconds", "12 minutes", "3 hours 5 minutes", "2 days 4 hours". */
export function span(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const unit = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  if (s < 60) return unit(s, "second");
  if (s < 3600) return unit(Math.floor(s / 60), "minute");
  if (s < 86_400) {
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    return m ? `${unit(h, "hour")} ${unit(m, "minute")}` : unit(h, "hour");
  }
  const d = Math.floor(s / 86_400);
  const h = Math.floor((s % 86_400) / 3600);
  return h ? `${unit(d, "day")} ${unit(h, "hour")}` : unit(d, "day");
}
