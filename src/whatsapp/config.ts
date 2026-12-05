export * from "../config";

import { clampInt, cleanDeviceName } from "../config";

export const LINK_IDLE_MS = 90_000;
export const LINK_BUDGET_MS = 4 * 60 * 1000;
export const ALARM_MS = 10 * 60 * 1000;
export const CRON_DRAIN_MS = 40_000;
export const TOOL_DRAIN_MS = 25_000;
export const CONNECT_BUDGET_MS = 25_000;
export const IDLE_CLOSE_MS = 2_000;

export type SessionMode = "on_demand" | "always_on";

export function deviceName(env: Env): string {
  return cleanDeviceName(env.DEVICE_NAME) ?? "whatsapp-mcp";
}

export function sessionMode(env: Env): SessionMode {
  const raw = env.SESSION_MODE.trim().toLowerCase().replaceAll("-", "_");
  if (raw === "always_on") return "always_on";
  return "on_demand";
}

export function receiveIntervalMs(env: Env): number {
  return clampInt(env.RECEIVE_INTERVAL_MINUTES, 15, 24 * 60, 60) * 60 * 1000;
}

export function historyMessageCap(env: Env): number {
  return clampInt(env.HISTORY_MESSAGE_CAP, 100, 20_000, 2000);
}

export function historyDays(env: Env): number {
  return clampInt(env.HISTORY_DAYS, 1, 3650, 30);
}

export function cleanPhone(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const digits = trimmed.replace(/\D/g, "");
  if (digits.length < 8 || digits.length > 15) {
    throw new Error("Phone number must include the country code, with 8 to 15 digits.");
  }
  return digits;
}
