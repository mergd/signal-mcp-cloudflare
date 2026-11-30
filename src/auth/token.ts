import { sha256 } from "../util";

export async function verifyToken(provided: string, expected: string): Promise<boolean> {
  if (!expected) return false;
  const [providedHash, expectedHash] = await Promise.all([
    sha256(new TextEncoder().encode(provided)),
    sha256(new TextEncoder().encode(expected)),
  ]);
  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (left: BufferSource, right: BufferSource) => boolean;
  };
  if (typeof subtle.timingSafeEqual === "function") {
    return subtle.timingSafeEqual(providedHash, expectedHash);
  }
  let diff = 0;
  for (let index = 0; index < providedHash.byteLength; index += 1) {
    diff |= (providedHash[index] ?? 0) ^ (expectedHash[index] ?? 0);
  }
  return diff === 0;
}

export function bearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (!header) return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match?.[1] ?? null;
}
