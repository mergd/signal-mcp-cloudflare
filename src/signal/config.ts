export * from "../config";

import { clampInt, cleanDeviceName } from "../config";

export const LINK_IDLE_MS = 10 * 60 * 1000;
export const MAX_STATE_BYTES = 64 * 1024 * 1024;
export const ALARM_DELAY_MS = 60_000;

export function deviceName(env: Env): string {
  return cleanDeviceName(env.DEVICE_NAME) ?? "signal-mcp";
}

export function receiveIntervalMs(env: Env): number {
  return clampInt(env.RECEIVE_INTERVAL_MINUTES, 15, 60, 30) * 60 * 1000;
}

export function containerIdleMs(env: Env): number {
  return clampInt(env.CONTAINER_IDLE_SECONDS, 10, 30 * 60, 90) * 1000;
}
