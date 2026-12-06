import { describe, expect, it } from "vitest";
import {
  decodeGroupRelayRegistration,
  encodeGroupRelayRegistration,
  validateGroupRelayRegistration,
  type GroupRelayRegistration,
} from "../src/groups/relay-registration.js";

const topic = (byte: string) => byte.repeat(64);

function registration(): GroupRelayRegistration {
  return {
    v: 1,
    groups: [
      {
        groupId: topic("1"),
        controlTopic: topic("2"),
        dataTopic: topic("3"),
        inviteTopics: [topic("4")],
      },
    ],
    inviteTopics: [topic("5")],
  };
}

describe("group relay registration", () => {
  it("round-trips group and short-invite topics", () => {
    const value = registration();
    expect(
      decodeGroupRelayRegistration(encodeGroupRelayRegistration(value)),
    ).toEqual(value);
  });

  it("rejects malformed topics and versions", () => {
    const invalidTopic = registration();
    invalidTopic.groups[0].controlTopic = "not-a-topic";
    expect(() => validateGroupRelayRegistration(invalidTopic)).toThrow(
      /32-byte hex/,
    );

    expect(() =>
      decodeGroupRelayRegistration(
        Buffer.from(JSON.stringify({ v: 2, groups: [] })),
      ),
    ).toThrow(/version/);
  });

  it("accepts a registration with only a short-invite lookup topic", () => {
    const value = decodeGroupRelayRegistration(
      Buffer.from(
        JSON.stringify({ v: 1, groups: [], inviteTopics: [topic("6")] }),
      ),
    );
    expect(value.inviteTopics).toEqual([topic("6")]);
  });
});
