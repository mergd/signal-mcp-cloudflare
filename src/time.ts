import { isRecord } from "./records";

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function unixSeconds(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 10_000_000_000 ? Math.floor(value / 1000) : Math.floor(value);
  }
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string" && value) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return unixSeconds(parsed);
  }
  if (isRecord(value) && typeof value.toNumber === "function") {
    const next: unknown = value.toNumber();
    if (typeof next === "number" && Number.isFinite(next)) return unixSeconds(next);
  }
  return Math.floor(Date.now() / 1000);
}

export function asInt(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === "bigint") return Number(value);
  if (isRecord(value) && typeof value.toNumber === "function") {
    const next: unknown = value.toNumber();
    return typeof next === "number" && Number.isFinite(next) ? Math.trunc(next) : null;
  }
  return null;
}

export function nowMs(): number {
  return Date.now();
}
