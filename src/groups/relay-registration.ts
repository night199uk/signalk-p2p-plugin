const TOPIC_RE = /^[0-9a-f]{64}$/;
const MAX_GROUPS = 1000;
const MAX_INVITES = 64;
const MAX_BYTES = 256 * 1024;

export interface GroupRelayGroup {
  groupId: string;
  controlTopic: string;
  dataTopic: string;
  inviteTopics: string[];
}

export interface GroupRelayRegistration {
  v: 1;
  groups: GroupRelayGroup[];
  /** Short-invite lookup topics that do not yet belong to a joined group. */
  inviteTopics?: string[];
}

/**
 * A client's request that a blind group relay join these group topics.
 *
 * The relay does not need the group epoch key: control is signed and data is
 * already encrypted. The outer LiveMessage's signature identifies the client;
 * the relay only needs the topic hashes to forward opaque batches.
 */
export function encodeGroupRelayRegistration(
  registration: GroupRelayRegistration,
): Buffer {
  validateGroupRelayRegistration(registration);
  return Buffer.from(JSON.stringify(registration), "utf8");
}

export function decodeGroupRelayRegistration(
  data: Buffer | Uint8Array,
): GroupRelayRegistration {
  if (data.length > MAX_BYTES) {
    throw new Error("group-relay: registration too large");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(data).toString("utf8"));
  } catch {
    throw new Error("group-relay: invalid JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("group-relay: expected an object");
  }
  const value = parsed as Partial<GroupRelayRegistration>;
  if (value.v !== 1) throw new Error("group-relay: unsupported version");
  if (!Array.isArray(value.groups)) {
    throw new Error("group-relay: groups must be an array");
  }
  if (value.groups.length > MAX_GROUPS) {
    throw new Error("group-relay: too many groups");
  }
  const inviteTopics = inviteTopicList(value.inviteTopics);
  const groups: GroupRelayGroup[] = value.groups.map((group) => {
    if (group === null || typeof group !== "object" || Array.isArray(group)) {
      throw new Error("group-relay: invalid group");
    }
    const entry = group as Partial<GroupRelayGroup>;
    const groupId = topicField(entry.groupId, "groupId");
    const controlTopic = topicField(entry.controlTopic, "controlTopic");
    const dataTopic = topicField(entry.dataTopic, "dataTopic");
    if (!Array.isArray(entry.inviteTopics)) {
      throw new Error("group-relay: inviteTopics must be an array");
    }
    if (entry.inviteTopics.length > MAX_INVITES) {
      throw new Error("group-relay: too many invite topics");
    }
    const inviteTopics = entry.inviteTopics.map((topic) =>
      topicField(topic, "inviteTopic"),
    );
    return { groupId, controlTopic, dataTopic, inviteTopics };
  });
  return { v: 1, groups, inviteTopics };
}

export function validateGroupRelayRegistration(
  registration: GroupRelayRegistration,
): void {
  if (registration.v !== 1) {
    throw new Error("group-relay: unsupported version");
  }
  if (registration.groups.length > MAX_GROUPS) {
    throw new Error("group-relay: too many groups");
  }
  inviteTopicList(registration.inviteTopics);
  for (const group of registration.groups) {
    topicField(group.groupId, "groupId");
    topicField(group.controlTopic, "controlTopic");
    topicField(group.dataTopic, "dataTopic");
    if (group.inviteTopics.length > MAX_INVITES) {
      throw new Error("group-relay: too many invite topics");
    }
    for (const topic of group.inviteTopics) {
      topicField(topic, "inviteTopic");
    }
  }
}

function inviteTopicList(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new Error("group-relay: inviteTopics must be an array");
  }
  if (value.length > MAX_INVITES) {
    throw new Error("group-relay: too many invite topics");
  }
  return value.map((topic) => topicField(topic, "inviteTopic"));
}

function topicField(value: unknown, name: string): string {
  if (typeof value !== "string" || !TOPIC_RE.test(value)) {
    throw new Error(`group-relay: ${name} must be 32-byte hex`);
  }
  return value;
}
