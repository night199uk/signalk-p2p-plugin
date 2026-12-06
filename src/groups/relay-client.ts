import { encodeEnvelope } from "../data/envelope.js";
import type { Identity } from "../identity.js";
import { LiveClient, type LiveLogger } from "../live/client.js";
import { GROUP_RELAY_TOPIC, networkTopic } from "../live/topic.js";
import { groupInviteTopic } from "./crypto.js";
import { looksLikeInviteCode, normalizeInviteCode } from "./invite-code.js";
import {
  encodeGroupRelayRegistration,
  type GroupRelayGroup,
} from "./relay-registration.js";

export interface GroupRelayClientOptions {
  identity: Identity;
  selfId: string;
  /** The current group topics. Called on every registration refresh. */
  groups: () => GroupRelayGroup[];
  log?: LiveLogger;
  /** Registration refresh interval. Default 30 s. */
  intervalMs?: number;
  /** The fixed relay registration topic. */
  topic?: Buffer;
}

const DEFAULT_INTERVAL_MS = 30_000;
const INVITE_LOOKUP_TTL_MS = 120_000;

/**
 * Tells any listening blind relay which group topics this instance needs.
 *
 * The message is a normal signed LiveMessage on the well-known relay topic. A
 * 0.12 relay joins the listed topics and forwards them; 0.11.2 clients do not
 * need to understand the registration and simply see the relay as a group peer.
 */
export class GroupRelayClient {
  private readonly client: LiveClient;
  private readonly groups: () => GroupRelayGroup[];
  private readonly intervalMs: number;
  private readonly pendingInviteTopics = new Map<string, number>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private started = false;

  constructor(options: GroupRelayClientOptions) {
    this.groups = options.groups;
    this.intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.client = new LiveClient({
      identity: options.identity,
      selfId: options.selfId,
      topic: options.topic ?? networkTopic(GROUP_RELAY_TOPIC),
      batchIntervalMs: 0,
      log: options.log,
    });
  }

  async start(): Promise<void> {
    await this.client.start();
    this.started = true;
    this.refresh();
    this.timer = setInterval(() => this.refresh(), this.intervalMs);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    this.started = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    await this.client.stop();
  }

  /**
   * Ask the relay to join a short-invite lookup topic while this instance is
   * redeeming the code. This lets a new 0.12.0 boat use a short code through the
   * shared relay before it knows the group id or has joined the group.
   */
  rememberInviteCode(code: string): void {
    if (!looksLikeInviteCode(code)) return;
    const topic = groupInviteTopic(normalizeInviteCode(code)).toString("hex");
    this.pendingInviteTopics.set(topic, Date.now() + INVITE_LOOKUP_TTL_MS);
    this.refresh();
  }

  refresh(): void {
    if (!this.started) return;
    const now = Date.now();
    for (const [topic, expiresAt] of this.pendingInviteTopics) {
      if (expiresAt <= now) this.pendingInviteTopics.delete(topic);
    }
    let groups: GroupRelayGroup[];
    try {
      groups = this.groups();
    } catch {
      return;
    }
    const inviteTopics = [...this.pendingInviteTopics.keys()];
    if (groups.length === 0 && inviteTopics.length === 0) return;
    try {
      this.client.enqueue(
        encodeEnvelope(
          "group-relay",
          encodeGroupRelayRegistration({ v: 1, groups, inviteTopics }),
        ),
      );
    } catch {
      // A malformed transient group state is retried on the next interval.
    }
  }
}
