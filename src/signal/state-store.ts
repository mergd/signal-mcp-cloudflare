import { decryptState, encryptState, readStateGeneration } from "./crypto";
import {
  assertCommitGeneration,
  assertSnapshotSize,
  nextGeneration,
  objectKey,
  retention,
  type StatePointer,
} from "./generation";
import { bytesEqual, sha256Hex } from "../util";

export interface ObjectStore {
  put(key: string, body: Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
}

export async function commitEncryptedState(options: {
  store: ObjectStore;
  key: CryptoKey;
  previous: StatePointer | null;
  plaintext: Uint8Array;
  now: number;
}): Promise<{ pointer: StatePointer; drop: string[] }> {
  assertSnapshotSize(options.plaintext.byteLength);
  const generation = nextGeneration(options.previous?.generation ?? null);
  assertCommitGeneration(options.previous?.generation ?? null, generation);
  const encrypted = await encryptState(options.key, generation, options.plaintext);
  if (readStateGeneration(encrypted) !== generation) {
    throw new Error("Encrypted snapshot generation does not match the commit");
  }
  const r2Key = objectKey(generation);
  await options.store.put(r2Key, encrypted);
  const stored = await options.store.get(r2Key);
  if (!stored || !bytesEqual(stored, encrypted)) {
    throw new Error("R2 read-back of the encrypted snapshot did not match the upload");
  }
  const { previousKeys, drop } = retention(options.previous, r2Key);
  const pointer: StatePointer = {
    generation,
    r2Key,
    sha256: await sha256Hex(options.plaintext),
    bytes: options.plaintext.byteLength,
    committedAt: options.now,
    previousKeys,
  };
  return { pointer, drop };
}

export async function loadEncryptedState(options: {
  store: ObjectStore;
  key: CryptoKey;
  pointer: StatePointer;
}): Promise<Uint8Array> {
  const stored = await options.store.get(options.pointer.r2Key);
  if (!stored) {
    throw new Error(`Committed Signal state ${options.pointer.r2Key} is missing`);
  }
  const plaintext = await decryptState(options.key, stored, options.pointer.generation);
  const actual = await sha256Hex(plaintext);
  if (actual !== options.pointer.sha256) {
    throw new Error("Committed Signal state hash does not match the durable pointer");
  }
  return plaintext;
}
