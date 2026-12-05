import { concat } from "../bytes";

const HEADER_BYTES = 10;
const CHUNK_BYTES = 64 * 1024;

export async function importStateKey(secret: string): Promise<CryptoKey> {
  const raw = decodeKey(secret);
  if (raw.byteLength !== 32) {
    throw new Error("STATE_ENCRYPTION_KEY must be 32 bytes, as base64 or 64 hex characters");
  }
  const copy = new Uint8Array(32);
  copy.set(raw);
  return crypto.subtle.importKey("raw", copy, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export async function encryptState(
  plain: Uint8Array,
  key: CryptoKey,
  generation: number,
  chunkSize = CHUNK_BYTES,
): Promise<Uint8Array> {
  assertGeneration(generation);
  const parts: Uint8Array[] = [fileHeader(generation)];
  let offset = 0;
  let index = 0;
  while (offset < plain.byteLength) {
    const end = Math.min(offset + chunkSize, plain.byteLength);
    parts.push(await encryptChunk(plain.subarray(offset, end), key, generation, index));
    offset = end;
    index += 1;
  }
  return concat(parts);
}

export async function decryptState(blob: Uint8Array, key: CryptoKey, generation: number): Promise<Uint8Array> {
  assertGeneration(generation);
  if (blob.byteLength < HEADER_BYTES) throw new Error("state snapshot is truncated");
  if (blob[0] !== 0x53 || blob[1] !== 0x47 || blob[2] !== 0x53 || blob[3] !== 0x54) {
    throw new Error("state snapshot header is invalid");
  }
  if (blob[4] !== 1) throw new Error("state snapshot version is unsupported");
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  if (view.getUint32(6, false) !== generation) {
    throw new Error("state snapshot generation does not match");
  }
  const plains: Uint8Array[] = [];
  let offset = HEADER_BYTES;
  let index = 0;
  while (offset < blob.byteLength) {
    if (offset + 4 + 12 > blob.byteLength) throw new Error("state snapshot chunk is truncated");
    const length = view.getUint32(offset, false);
    offset += 4;
    if (length < 16 || offset + 12 + length > blob.byteLength) {
      throw new Error("state snapshot chunk is truncated");
    }
    const iv = blob.subarray(offset, offset + 12);
    offset += 12;
    const cipher = blob.subarray(offset, offset + length);
    offset += length;
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: aad(generation, index) },
      key,
      cipher,
    );
    plains.push(new Uint8Array(plain));
    index += 1;
  }
  return concat(plains);
}

function fileHeader(generation: number): Uint8Array {
  const header = new Uint8Array(HEADER_BYTES);
  header.set([0x53, 0x47, 0x53, 0x54, 1, 0]);
  new DataView(header.buffer).setUint32(6, generation, false);
  return header;
}

async function encryptChunk(
  plain: Uint8Array,
  key: CryptoKey,
  generation: number,
  index: number,
): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const copy = new Uint8Array(plain.byteLength);
  copy.set(plain);
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: aad(generation, index) },
      key,
      copy,
    ),
  );
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, cipher.byteLength, false);
  return concat([length, iv, cipher]);
}

function aad(generation: number, index: number): Uint8Array {
  return new TextEncoder().encode(`SGST|v1|${generation}|${index}`);
}

function assertGeneration(generation: number): void {
  if (!Number.isInteger(generation) || generation < 0 || generation > 0xffffffff) {
    throw new Error("state generation is out of range");
  }
}

function decodeKey(secret: string): Uint8Array {
  const compact = secret.replace(/\s+/g, "");
  if (/^[0-9a-fA-F]{64}$/.test(compact)) {
    const bytes = new Uint8Array(32);
    for (let index = 0; index < 32; index += 1) {
      bytes[index] = Number.parseInt(compact.slice(index * 2, index * 2 + 2), 16);
    }
    return bytes;
  }
  try {
    const padded = compact.replace(/-/g, "+").replace(/_/g, "/");
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  } catch {
    throw new Error("STATE_ENCRYPTION_KEY must be 32 bytes, as base64 or 64 hex characters");
  }
}
