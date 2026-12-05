import {
  initAuthCreds,
  proto,
  type AuthenticationCreds,
  type SignalDataSet,
  type SignalDataTypeMap,
  type SignalKeyStore,
} from "@whiskeysockets/baileys";
import { Buffer } from "node:buffer";
import { decryptBlob, encryptBlob } from "./cipher";
import { WhatsAppFailure } from "../errors";
import { isRecord } from "../records";
import { asBlob, asBytes, queryRows } from "./sql";

const MAX_AUTH_BYTES = 1024 * 1024;
const HISTORY_KEYS = 400;
const CREDS_NAME = "creds";

export class AuthState {
  constructor(
    private readonly sql: SqlStorage,
    private readonly key: CryptoKey,
  ) {}

  async load(): Promise<{ creds: AuthenticationCreds; keys: SignalKeyStore; saveCreds: () => Promise<void> }> {
    const creds = await this.readCreds();
    return {
      creds,
      keys: this.keyStore(),
      saveCreds: () => this.writeCreds(creds),
    };
  }

  clear(): void {
    this.sql.exec("DELETE FROM auth");
  }

  private async readCreds(): Promise<AuthenticationCreds> {
    const row = queryRows<{ payload: ArrayBuffer }>(this.sql, "SELECT payload FROM auth WHERE name = ?", CREDS_NAME)[0];
    if (!row) return initAuthCreds();
    const plain = await decryptBlob(asBytes(row.payload), this.key, CREDS_NAME);
    const decoded = decodeTree(JSON.parse(new TextDecoder().decode(plain)));
    if (!isRecord(decoded)) throw new WhatsAppFailure("Stored WhatsApp credentials are unreadable.");
    return decoded as unknown as AuthenticationCreds;
  }

  private async writeCreds(creds: AuthenticationCreds): Promise<void> {
    if (creds.processedHistoryMessages.length > HISTORY_KEYS) {
      creds.processedHistoryMessages.splice(0, creds.processedHistoryMessages.length - HISTORY_KEYS);
    }
    const encoded = new TextEncoder().encode(JSON.stringify(encodeTree(creds)));
    if (encoded.byteLength > MAX_AUTH_BYTES) {
      throw new WhatsAppFailure("WhatsApp credentials grew past the storage limit.");
    }
    const blob = await encryptBlob(encoded, this.key, CREDS_NAME);
    this.sql.exec(
      "INSERT INTO auth (name, payload) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET payload = excluded.payload",
      CREDS_NAME,
      asBlob(blob),
    );
  }

  private keyStore(): SignalKeyStore {
    return {
      get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
        const result: { [id: string]: SignalDataTypeMap[T] } = {};
        for (const id of ids) {
          const name = keyName(type, id);
          const row = queryRows<{ payload: ArrayBuffer }>(this.sql, "SELECT payload FROM auth WHERE name = ?", name)[0];
          if (!row) continue;
          const plain = await decryptBlob(asBytes(row.payload), this.key, name);
          const decoded = decodeTree(JSON.parse(new TextDecoder().decode(plain)));
          result[id] = materialize(type, decoded);
        }
        return result;
      },
      set: async (data: SignalDataSet) => {
        const types = Object.keys(data) as (keyof SignalDataTypeMap)[];
        for (const type of types) {
          const entries = data[type];
          if (!entries) continue;
          for (const [id, value] of Object.entries(entries)) {
            const name = keyName(type, id);
            if (value == null) {
              this.sql.exec("DELETE FROM auth WHERE name = ?", name);
              continue;
            }
            const encoded = new TextEncoder().encode(JSON.stringify(encodeTree(value)));
            if (encoded.byteLength > MAX_AUTH_BYTES) {
              throw new WhatsAppFailure("A WhatsApp key record is too large to store.");
            }
            const blob = await encryptBlob(encoded, this.key, name);
            this.sql.exec(
              "INSERT INTO auth (name, payload) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET payload = excluded.payload",
              name,
              asBlob(blob),
            );
          }
        }
      },
    };
  }
}

function keyName(type: string, id: string): string {
  return `${type}:${id}`;
}

function materialize<T extends keyof SignalDataTypeMap>(type: T, value: unknown): SignalDataTypeMap[T] {
  if (type === "app-state-sync-key") {
    return proto.Message.AppStateSyncKeyData.fromObject(isRecord(value) ? value : {}) as unknown as SignalDataTypeMap[T];
  }
  return value as SignalDataTypeMap[T];
}

function encodeTree(value: unknown): unknown {
  if (value instanceof Uint8Array) return { $b: Buffer.from(value).toString("base64") };
  if (typeof value === "bigint") return value.toString();
  if (isLong(value)) return value.toNumber();
  if (Array.isArray(value)) return value.map((item) => encodeTree(item));
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) out[key] = encodeTree(child);
    return out;
  }
  return value;
}

function decodeTree(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => decodeTree(item));
  if (!isRecord(value)) return value;
  if (typeof value.$b === "string" && Object.keys(value).length === 1) return Buffer.from(value.$b, "base64");
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) out[key] = decodeTree(child);
  return out;
}

function isLong(value: unknown): value is { toNumber: () => number } {
  return isRecord(value) && "low" in value && "high" in value && "unsigned" in value && typeof value.toNumber === "function";
}
