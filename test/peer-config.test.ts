import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_PEER_CONFIG, loadPeerConfig } from "../src/peer/config.js";

describe("peer config", () => {
  it("uses the public all-vessels topic by default", () => {
    const config = loadPeerConfig();
    expect(config.topic).toBe(DEFAULT_PEER_CONFIG.topic);
    expect(config.batchIntervalMs).toBe(2000);
    expect(config.historyBatches).toBe(10);
    expect(config.groupRelay).toBe(false);
  });

  it("applies CLI-style overrides", () => {
    const dataDir = "/tmp/skp2p-peer-test";
    const config = loadPeerConfig({
      dataDir,
      topic: "signalk-p2p/test/v1",
      batchIntervalMs: 500,
      historyBatches: 3,
      port: 49737,
    });

    expect(config.dataDir).toBe(resolve(dataDir));
    expect(config.topic).toBe("signalk-p2p/test/v1");
    expect(config.batchIntervalMs).toBe(500);
    expect(config.historyBatches).toBe(3);
    expect(config.port).toBe(49737);
  });

  it("rejects an invalid batch interval", () => {
    expect(() => loadPeerConfig({ batchIntervalMs: -1 })).toThrow(
      /batchIntervalMs/,
    );
  });

  it("enables the blind group relay from a CLI or config override", () => {
    const config = loadPeerConfig({ groupRelay: true });
    expect(config.groupRelay).toBe(true);
  });

  it("accepts group invite tokens", () => {
    const config = loadPeerConfig({
      groupInvites: ["token-one", "token-two"],
    });
    expect(config.groupInvites).toEqual(["token-one", "token-two"]);
  });

  it("rejects a non-array groupInvites", () => {
    expect(() =>
      loadPeerConfig({
        groupInvites: "nope" as unknown as string[],
      }),
    ).toThrow(/groupInvites/);
  });

  it("rejects an invalid port", () => {
    expect(() => loadPeerConfig({ port: 70_000 })).toThrow(/port/);
  });
});
