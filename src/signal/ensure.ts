import type { StatePointer } from "./generation";
import { assertNever } from "../util";

export type ContainerPhase = "needs-state" | "ready" | "linking" | "link-error" | "daemon-exited";

export interface ContainerHealth {
  phase: ContainerPhase;
  dirty: boolean;
  generation: number;
  account: string | null;
  linkUri: string | null;
  linkError: string | null;
  spool: number;
  daemon: boolean;
}

export type EnsureAction =
  | { type: "restore" }
  | { type: "init" }
  | { type: "start" }
  | { type: "snapshot-first" }
  | { type: "linking" }
  | { type: "ready" };

const PHASES: readonly ContainerPhase[] = [
  "needs-state",
  "ready",
  "linking",
  "link-error",
  "daemon-exited",
];

export function isContainerPhase(value: string): value is ContainerPhase {
  return (PHASES as readonly string[]).includes(value);
}

export function planEnsure(health: ContainerHealth, pointer: StatePointer | null): EnsureAction {
  switch (health.phase) {
    case "linking":
      return { type: "linking" };
    case "needs-state":
      return pointer ? { type: "restore" } : { type: "init" };
    case "daemon-exited":
    case "link-error":
      if (health.dirty || health.generation > (pointer?.generation ?? 0)) return { type: "snapshot-first" };
      if (pointer && health.generation < pointer.generation) return { type: "restore" };
      if (!pointer) return { type: "init" };
      return { type: "start" };
    case "ready":
      if (health.dirty) return { type: "snapshot-first" };
      if (health.generation > (pointer?.generation ?? 0)) return { type: "snapshot-first" };
      if (pointer && health.generation < pointer.generation) return { type: "restore" };
      return { type: "ready" };
    default:
      return assertNever(health.phase, "container phase");
  }
}
