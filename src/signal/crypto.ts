import { bytesEqual, concatBytes, sha256 } from "../util";

const MAGIC = utf8Bytes("SMCP");
const VERSION = 1;
const HEADER_LENGTH = 4 + 1 + 8 + 32 + 12;

export async function importStateKey(secret: string): Promise<CryptoKey> {
  const raw = decodeKeyMaterial(secret);
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export function decodeKeyMaterial(secret: string): Uint8Array {
  const trimmed = secret.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    const bytes = new Uint8Array(32);
    for (let index = 0; index < 32; index += 1) {
      bytes[index] = Number.parseInt(trimmed.slice(index * 2, index * 2 + 2), 16);
    }
    return bytes;
  }
  const normalized = trimmed.replaceAll("-", "+").replaceAll("_", "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    throw new Error("STATE_ENCRYPTION_KEY must be 32 bytes, base64-encoded or hex");
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  if (bytes.byteLength !== 32) {
    throw new Error("STATE_ENCRYPTION_KEY must decode to exactly 32 bytes");
  }
  return bytes;
}

export async function encryptState(
  key: CryptoKey,
  generation: number,
  plaintext: Uint8Array,
): Promise<Uint8Array> {
  const digest = await sha256(plaintext);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const header = encodeHeader(generation, digest, nonce);
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce, additionalData: associatedData(generation, digest) },
      key,
      plaintext,
    ),
  );
  return concatBytes([header, ciphertext]);
}

export async function decryptState(
  key: CryptoKey,
  payload: Uint8Array,
  expectedGeneration: number,
): Promise<Uint8Array> {
  if (payload.byteLength < HEADER_LENGTH + 16) {
    throw new Error("Encrypted state is truncated");
  }
  const magic = payload.subarray(0, 4);
  if (!bytesEqual(magic, MAGIC) || payload[4] !== VERSION) {
    throw new Error("Encrypted state header is not a signal-mcp snapshot");
  }
  const generation = readUint64(payload, 5);
  if (generation !== expectedGeneration) {
    throw new Error(
      `Refusing to decrypt generation ${generation} as generation ${expectedGeneration}`,
    );
  }
  const digest = payload.subarray(13, 45);
  const nonce = payload.subarray(45, 57);
  const ciphertext = payload.subarray(HEADER_LENGTH);
  let plaintext: Uint8Array;
  try {
    plaintext = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: nonce, additionalData: associatedData(generation, digest) },
        key,
        ciphertext,
      ),
    );
  } catch {
    throw new Error("Encrypted state failed authentication");
  }
  const actual = await sha256(plaintext);
  if (!bytesEqual(actual, digest)) {
    throw new Error("Encrypted state plaintext hash does not match the header");
  }
  return plaintext;
}

export function readStateGeneration(payload: Uint8Array): number {
  if (payload.byteLength < HEADER_LENGTH || !bytesEqual(payload.subarray(0, 4), MAGIC)) {
    throw new Error("Encrypted state header is not a signal-mcp snapshot");
  }
  return readUint64(payload, 5);
}

function associatedData(generation: number, digest: Uint8Array): Uint8Array {
  return concatBytes([MAGIC, Uint8Array.of(VERSION), uint64Bytes(generation), digest]);
}

function encodeHeader(generation: number, digest: Uint8Array, nonce: Uint8Array): Uint8Array {
  return concatBytes([MAGIC, Uint8Array.of(VERSION), uint64Bytes(generation), digest, nonce]);
}

function uint64Bytes(value: number): Uint8Array {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error("Generation must be a non-negative safe integer");
  }
  const bytes = new Uint8Array(8);
  const view = new DataView(bytes.buffer);
  const big = BigInt(value);
  view.setUint32(0, Number(big >> 32n));
  view.setUint32(4, Number(big & 0xffffffffn));
  return bytes;
}

function readUint64(bytes: Uint8Array, offset: number): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset + offset, 8);
  const high = view.getUint32(0);
  const low = view.getUint32(4);
  const value = Number((BigInt(high) << 32n) + BigInt(low));
  if (!Number.isSafeInteger(value)) throw new Error("Generation does not fit a safe integer");
  return value;
}

function utf8Bytes(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}
