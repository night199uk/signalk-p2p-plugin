import { decodeEnvelope } from "../data/envelope.js";
import type { Identity } from "../identity.js";
import { LiveClient, type LiveLogger } from "../live/client.js";
import type { LiveMessage } from "../live/message.js";
import { GROUP_RELAY_TOPIC, networkTopic } from "../live/topic.js";
import {
  decodeGroupRelayRegistration,
  type GroupRelayRegistration,
} from "./relay-registration.js";

export interface GroupRelayOptions {
  identity: Identity;
  selfId: string;
  /** The registration topic. Defaults to the well-known group relay topic. */
  topic?: Buffer;
  log?: LiveLogger;
  /** Maximum group topics joined at once. Default 500. */
  maxTopics?: number;
  /** Forget a topic when no client has refreshed it for this long. Default 2 min. */
  ttlMs?: number;
  /** How often expired topics are removed. Default 30 s. */
  cleanupMs?: number;
  /** Batch interval for topic clients. Default 1000 ms. */
  batchIntervalMs?: number;
  /** First UDP port for the registration/topic swarms, for firewall rules. */
  portBase?: number;
  /** Number of consecutive UDP ports available from portBase. Default 100. */
  portRange?: number;
}

interface RelayTopic {
  client: LiveClient;
  lastSeen: number;
  port?: number;
}

const DEFAULT_MAX_TOPICS = 500;
const DEFAULT_TTL_MS = 120_000;
const DEFAULT_CLEANUP_MS = 30_000;
const DEFAULT_BATCH_INTERVAL_MS = 1000;

/**
 * A blind relay for private groups.
 *
 * Clients register the group control/data/invite topic hashes. The relay joins
 * those topics and forwards opaque, signed batches. It has no group key, never
 * becomes a member and cannot read encrypted group data. Control messages are
 * still the v1 signed plaintext form in this release.
 */
export class GroupRelay {
  private readonly identity: Identity;
  private readonly selfId: string;
  private readonly log: LiveLogger | undefined;
  private readonly maxTopics: number;
  private readonly ttlMs: number;
  private readonly cleanupMs: number;
  private readonly batchIntervalMs: number;
  private readonly portBase: number | undefined;
  private readonly portRange: number;
  private readonly usedPorts = new Set<number>();
  private nextPort: number;
  private readonly registration: LiveClient;
  private readonly topics = new Map<string, RelayTopic>();
  private cleanupTimer: ReturnType<typeof setInterval> | undefined;
  private started = false;

  constructor(options: GroupRelayOptions) {
    this.identity = options.identity;
    this.selfId = options.selfId;
    this.log = options.log;
    this.maxTopics = options.maxTopics ?? DEFAULT_MAX_TOPICS;
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.cleanupMs = options.cleanupMs ?? DEFAULT_CLEANUP_MS;
    this.batchIntervalMs = options.batchIntervalMs ?? DEFAULT_BATCH_INTERVAL_MS;
    this.portBase = options.portBase;
    this.portRange = Math.max(1, options.portRange ?? 100);
    this.nextPort = (this.portBase ?? 0) + 1;
    this.registration = new LiveClient({
      identity: this.identity,
      selfId: this.selfId,
      topic: options.topic ?? networkTopic(GROUP_RELAY_TOPIC),
      batchIntervalMs: 0,
      port: this.portBase,
      log: this.log,
    });
    this.registration.onMessage((message) => {
      void this.handleRegistration(message).catch((error) =>
        this.log?.error(`group-relay: registration failed: ${String(error)}`),
      );
    });
  }

  async start(): Promise<void> {
    await this.registration.start();
    this.started = true;
    this.cleanupTimer = setInterval(() => this.cleanup(), this.cleanupMs);
    this.cleanupTimer.unref?.();
    this.log?.info(
      `group-relay: listening for registrations on ${GROUP_RELAY_TOPIC}`,
    );
  }

  async stop(): Promise<void> {
    this.started = false;
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = undefined;
    }
    await this.registration.stop();
    await Promise.all(
      [...this.topics.values()].map(({ client }) => client.stop()),
    );
    this.topics.clear();
    this.usedPorts.clear();
  }

  get topicCount(): number {
    return this.topics.size;
  }

  private async handleRegistration(message: LiveMessage): Promise<void> {
    if (!this.started) return;
    for (const record of message.records) {
      let envelope;
      try {
        envelope = decodeEnvelope(record);
      } catch {
        continue;
      }
      if (envelope.type !== "group-relay") continue;
      let registration: GroupRelayRegistration;
      try {
        registration = decodeGroupRelayRegistration(envelope.payload);
      } catch (error) {
        this.log?.debug?.(`group-relay: ${String(error)}`);
        continue;
      }
      for (const group of registration.groups) {
        await this.ensureTopic(group.controlTopic);
        await this.ensureTopic(group.dataTopic);
        for (const inviteTopic of group.inviteTopics) {
          await this.ensureTopic(inviteTopic);
        }
      }
      for (const inviteTopic of registration.inviteTopics ?? []) {
        await this.ensureTopic(inviteTopic);
      }
    }
  }

  private async ensureTopic(topic: string): Promise<void> {
    const now = Date.now();
    const existing = this.topics.get(topic);
    if (existing) {
      existing.lastSeen = now;
      return;
    }
    if (this.topics.size >= this.maxTopics) {
      this.log?.error(
        `group-relay: topic limit reached (${this.maxTopics}); ignoring ${topic.slice(0, 12)}…`,
      );
      return;
    }
    const port = this.allocatePort();
    const client = new LiveClient({
      identity: this.identity,
      selfId: this.selfId,
      topic: Buffer.from(topic, "hex"),
      batchIntervalMs: this.batchIntervalMs,
      port,
      log: this.log,
    });
    // A relay only forwards; it never sends group records of its own.
    client.setAggregator(true);
    try {
      await client.start();
    } catch (error) {
      this.log?.error(
        `group-relay: could not join ${topic.slice(0, 12)}…: ${String(error)}`,
      );
      await client.stop();
      if (port !== undefined) this.usedPorts.delete(port);
      return;
    }
    this.topics.set(topic, { client, lastSeen: now, port });
    this.log?.debug?.(
      `group-relay: joined ${topic.slice(0, 12)}… (${this.topics.size} topics)`,
    );
  }

  private cleanup(): void {
    const cutoff = Date.now() - this.ttlMs;
    for (const [topic, entry] of this.topics) {
      if (entry.lastSeen > cutoff) continue;
      this.topics.delete(topic);
      void entry.client.stop();
      if (entry.port !== undefined) this.usedPorts.delete(entry.port);
      this.log?.debug?.(
        `group-relay: left ${topic.slice(0, 12)}… (${this.topics.size} topics)`,
      );
    }
  }

  private allocatePort(): number | undefined {
    if (this.portBase === undefined) return undefined;
    for (let attempt = 0; attempt < this.portRange; attempt += 1) {
      const offset = (this.nextPort - this.portBase - 1) % this.portRange;
      this.nextPort += 1;
      const port = this.portBase + 1 + offset;
      if (this.usedPorts.has(port)) continue;
      this.usedPorts.add(port);
      return port;
    }
    this.log?.error(
      `group-relay: no free port in ${this.portBase + 1}-${this.portBase + this.portRange}`,
    );
    return undefined;
  }
}
