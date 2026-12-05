import type { CacheStore } from "@whiskeysockets/baileys";

export function memoryCache(ttlMs: number): CacheStore {
  const entries = new Map<string, { value: unknown; expires: number }>();
  return {
    get<T>(key: string): T | undefined {
      const hit = entries.get(key);
      if (!hit) return undefined;
      if (hit.expires <= Date.now()) {
        entries.delete(key);
        return undefined;
      }
      return hit.value as T;
    },
    set<T>(key: string, value: T): void {
      entries.set(key, { value, expires: Date.now() + ttlMs });
    },
    del(key: string): void {
      entries.delete(key);
    },
    flushAll(): void {
      entries.clear();
    },
  };
}
