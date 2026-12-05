import { copyBytes } from "../bytes";

const VERSION = 1;
const IV_BYTES = 12;

export async function importStateKey(secret: string): Promise<CryptoKey> {
  const raw = decodeKey(secret);
  if (raw.byteLength !== 32) {
    throw new Error("STATE_ENCRYPTION_KEY must be 32 bytes, as base64 or 64 hex characters");
  }
  return crypto.subtle.importKey("raw", copyBytes(raw), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export async function encryptBlob(plain: Uint8Array, key: CryptoKey, name: string): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad(name) }, key, copyBytes(plain)),
  );
  const out = new Uint8Array(1 + IV_BYTES + cipher.byteLength);
  out[0] = VERSION;
  out.set(iv, 1);
  out.set(cipher, 1 + IV_BYTES);
  return out;
}

export async function decryptBlob(blob: Uint8Array, key: CryptoKey, name: string): Promise<Uint8Array> {
  if (blob.byteLength < 1 + IV_BYTES + 16) throw new Error("encrypted auth record is truncated");
  if (blob[0] !== VERSION) throw new Error("encrypted auth record version is unsupported");
  const iv = blob.subarray(1, 1 + IV_BYTES);
  const cipher = blob.subarray(1 + IV_BYTES);
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: copyBytes(iv), additionalData: aad(name) },
    key,
    copyBytes(cipher),
  );
  return new Uint8Array(plain);
}

function aad(name: string): Uint8Array {
  return new TextEncoder().encode(`WAST|v1|${name}`);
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
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
  } catch {
    throw new Error("STATE_ENCRYPTION_KEY must be 32 bytes, as base64 or 64 hex characters");
  }
}
