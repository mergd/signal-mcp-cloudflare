import { describe, expect, it } from "vitest";

import { issueSession, readSession } from "../src/auth/session";
import { verifyToken } from "../src/auth/token";
import { decryptState, encryptState, importStateKey, readStateGeneration } from "../src/signal/crypto";
import { parseContacts, parseGroups } from "../src/signal/directory";
import { effectsFromReceive, partitionEffects } from "../src/signal/envelopes";
import { planEnsure, type ContainerHealth } from "../src/signal/ensure";
import { nextGeneration, objectKey, retention, type StatePointer } from "../src/signal/generation";
import { parseSendInput, rpcParams, toFtsQuery } from "../src/signal/rpc";
import { canonicalResource, syncDue } from "../src/signal/schedule";
import { commitEncryptedState, type ObjectStore } from "../src/signal/state-store";

const KEY = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";

function health(overrides: Partial<ContainerHealth> = {}): ContainerHealth {
  return {
    phase: "ready",
    dirty: false,
    generation: 1,
    account: "aci",
    linkUri: null,
    linkError: null,
    spool: 0,
    daemon: true,
    ...overrides,
  };
}

function pointer(generation: number): StatePointer {
  return {
    generation,
    r2Key: objectKey(generation),
    sha256: "abc",
    bytes: 10,
    committedAt: 1,
    previousKeys: [],
  };
}

describe("state encryption", () => {
  it("roundtrips and refuses a tampered ciphertext or the wrong generation", async () => {
    const key = await importStateKey(KEY);
    const plaintext = new TextEncoder().encode("ratchet-state");
    const encrypted = await encryptState(key, 4, plaintext);
    expect(readStateGeneration(encrypted)).toBe(4);
    expect(new TextDecoder().decode(await decryptState(key, encrypted, 4))).toBe("ratchet-state");
    const tampered = new Uint8Array(encrypted);
    tampered[tampered.length - 1] = (tampered.at(-1) ?? 0) ^ 0xff;
    await expect(decryptState(key, tampered, 4)).rejects.toThrow(/authentication/);
    await expect(decryptState(key, encrypted, 5)).rejects.toThrow(/generation 4/);
    await expect(importStateKey("aaaa")).rejects.toThrow(/32 bytes/);
  });
});

describe("snapshot generations", () => {
  it("only advances by one and keeps the new key", () => {
    expect(nextGeneration(null)).toBe(1);
    expect(nextGeneration(3)).toBe(4);
    const first = retention(null, "a");
    expect(first.previousKeys).toEqual([]);
    const third = retention(
      { ...pointer(2), r2Key: "b", previousKeys: ["a"] },
      "c",
    );
    expect(third.previousKeys).toEqual(["b", "a"]);
    const fourth = retention(
      { ...pointer(3), r2Key: "c", previousKeys: ["b", "a"] },
      "d",
    );
    expect(fourth.previousKeys).toEqual(["c", "b"]);
    expect(fourth.drop).toEqual(["a"]);
    expect(fourth.drop).not.toContain("d");
  });

  it("refuses a read-back that does not match the upload", async () => {
    const key = await importStateKey(KEY);
    const store: ObjectStore = {
      async put() {},
      async get() {
        return new Uint8Array([1, 2, 3]);
      },
    };
    await expect(
      commitEncryptedState({
        store,
        key,
        previous: null,
        plaintext: new TextEncoder().encode("state"),
        now: 10,
      }),
    ).rejects.toThrow(/read-back/);
  });
});

describe("container ensure plan", () => {
  it("restores, starts, or snapshots without rolling keys backward", () => {
    expect(planEnsure(health({ phase: "needs-state", generation: 0, account: null }), null)).toEqual({
      type: "init",
    });
    expect(planEnsure(health({ phase: "needs-state", generation: 0 }), pointer(3))).toEqual({ type: "restore" });
    expect(planEnsure(health({ phase: "daemon-exited", generation: 3, daemon: false }), pointer(3))).toEqual({
      type: "start",
    });
    expect(planEnsure(health({ phase: "daemon-exited", generation: 2, daemon: false }), pointer(3))).toEqual({
      type: "restore",
    });
    expect(planEnsure(health({ phase: "ready", dirty: true, generation: 3 }), pointer(3))).toEqual({
      type: "snapshot-first",
    });
    expect(planEnsure(health({ phase: "linking", generation: 0, account: null }), null)).toEqual({ type: "linking" });
    expect(
      planEnsure(health({ phase: "link-error", generation: 0, account: null, daemon: false }), null),
    ).toEqual({ type: "init" });
    expect(planEnsure(health({ phase: "ready", generation: 4 }), pointer(4))).toEqual({ type: "ready" });
  });
});

describe("schedule and resource", () => {
  it("gates syncs on the interval unless forced", () => {
    expect(syncDue(null, 1_000, 30, false)).toBe(true);
    expect(syncDue(0, 10 * 60_000, 30, false)).toBe(false);
    expect(syncDue(0, 30 * 60_000, 30, false)).toBe(true);
    expect(syncDue(0, 0, 30, true)).toBe(true);
  });

  it("canonicalizes the MCP resource URL", () => {
    expect(canonicalResource("https://signal.example/authorize?x=1", "")).toBe("https://signal.example/mcp");
    expect(canonicalResource("http://127.0.0.1:8787/mcp", "")).toBe("http://127.0.0.1:8787/mcp");
    expect(canonicalResource("https://ignored.example/mcp", "https://Signal.Example/mcp/")).toBe(
      "https://signal.example/mcp",
    );
    expect(() => canonicalResource("http://example.com/mcp", "")).toThrow(/https/);
  });
});

describe("auth", () => {
  it("compares tokens by their hashes and rejects an empty secret", async () => {
    expect(await verifyToken("correct horse", "correct horse")).toBe(true);
    expect(await verifyToken("correct horse", "other")).toBe(false);
    expect(await verifyToken("anything", "")).toBe(false);
  });

  it("issues a session cookie that fails when the payload changes", async () => {
    const token = await issueSession("secret", 1_700_000_000_000);
    expect(await readSession(`signal_mcp_session=${token}`, "secret", 1_700_000_000_000)).toBe(true);
    expect(await readSession(`signal_mcp_session=${token}`, "other", 1_700_000_000_000)).toBe(false);
    const [version, exp, signature] = token.split(".");
    expect(await readSession(`signal_mcp_session=${version}.${Number(exp) + 1}.${signature}`, "secret", 1_700_000_000_000)).toBe(
      false,
    );
  });
});

describe("signal messages", () => {
  it("maps envelopes, sync reads, and calls", async () => {
    const incoming = await effectsFromReceive({
      envelope: {
        sourceUuid: "11111111-1111-1111-1111-111111111111",
        sourceName: "Ada",
        timestamp: 10,
        dataMessage: {
          timestamp: 10,
          message: "hello",
          attachments: [{ contentType: "image/png", filename: "a.png", size: 4 }],
        },
      },
    });
    const sent = await effectsFromReceive({
      envelope: {
        sourceUuid: "11111111-1111-1111-1111-111111111111",
        timestamp: 11,
        syncMessage: {
          sentMessage: {
            timestamp: 11,
            message: "sent",
            destinationUuid: "22222222-2222-2222-2222-222222222222",
          },
        },
      },
    });
    const reads = await effectsFromReceive({
      envelope: {
        syncMessage: {
          readMessages: [{ senderAci: "22222222-2222-2222-2222-222222222222", timestamp: 9 }],
        },
      },
    });
    const call = await effectsFromReceive({
      envelope: { sourceUuid: "11111111-1111-1111-1111-111111111111", timestamp: 12, callMessage: { offer: true } },
    });
    const partitioned = partitionEffects([...incoming, ...sent, ...reads, ...call]);
    expect(partitioned.messages.map((message) => message.kind)).toEqual(["text", "text", "call"]);
    expect(partitioned.messages[0]?.direction).toBe("in");
    expect(partitioned.messages[0]?.attachmentsJson).toContain('"stored":false');
    expect(partitioned.messages[1]?.direction).toBe("out");
    expect(partitioned.reads).toEqual([
      { type: "read", sender: "22222222-2222-2222-2222-222222222222", timestamp: 9 },
    ]);
  });

  it("parses contacts, groups, send targets, and search text", () => {
    expect(parseContacts([{ uuid: "abc", number: "+1555", profile: { givenName: "Ada" } }])).toEqual([
      { id: "abc", number: "+1555", name: "Ada", profileName: "Ada", username: null },
    ]);
    expect(parseGroups([{ id: "g1", name: "Room", members: ["a", 2] }])[0]?.membersJson).toBe('["a"]');
    expect(parseSendInput({ recipient: " +1555 ", message: " hi " })).toEqual({ recipient: "+1555", message: "hi" });
    expect(() => parseSendInput({ recipient: "a", groupId: "b", message: "hi" })).toThrow(/exactly one/);
    expect(rpcParams("send", { message: "hi" }, "aci")).toEqual({ account: "aci", message: "hi" });
    expect(rpcParams("startLink", {}, "aci")).toEqual({});
    expect(toFtsQuery('hello "world" *')).toBe('"hello" AND "world"');
    expect(toFtsQuery("   ")).toBeNull();
  });
});
