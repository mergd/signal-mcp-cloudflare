export const MAX_SNAPSHOT_BYTES = 32 * 1024 * 1024;
export const RETAINED_GENERATIONS = 3;

export interface StatePointer {
  generation: number;
  r2Key: string;
  sha256: string;
  bytes: number;
  committedAt: number;
  previousKeys: string[];
}

export function objectKey(generation: number): string {
  return `signal-state/gen/${String(generation).padStart(12, "0")}.bin`;
}

export function nextGeneration(current: number | null): number {
  if (current === null) return 1;
  if (!Number.isSafeInteger(current) || current < 1) {
    throw new Error("Stored generation is corrupt");
  }
  return current + 1;
}

export function assertCommitGeneration(current: number | null, next: number): void {
  const expected = nextGeneration(current);
  if (next !== expected) {
    throw new Error(`Refusing to commit generation ${next}; next generation is ${expected}`);
  }
}

export function retention(previous: StatePointer | null, newKey: string): {
  previousKeys: string[];
  drop: string[];
} {
  const history = previous ? [previous.r2Key, ...previous.previousKeys] : [];
  const previousKeys = history.filter((key) => key !== newKey).slice(0, RETAINED_GENERATIONS - 1);
  const drop = history.filter((key) => key !== newKey && !previousKeys.includes(key));
  return { previousKeys, drop };
}

export function assertSnapshotSize(bytes: number): void {
  if (bytes <= 0) throw new Error("Refusing to commit an empty Signal state snapshot");
  if (bytes > MAX_SNAPSHOT_BYTES) {
    throw new Error(
      `Signal state snapshot is ${bytes} bytes, over the ${MAX_SNAPSHOT_BYTES} byte commit limit`,
    );
  }
}
