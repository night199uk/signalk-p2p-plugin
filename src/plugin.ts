import { readFileSync } from "node:fs";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { join } from "node:path";
import type {
  Context,
  Delta,
  Path,
  Plugin,
  PluginRouter,
  ServerAPI,
} from "@signalk/server-api";
import { AisTargetStore } from "./ais/store.js";
import {
  loadAdvancedConfig,
  mergeSimpleConfig,
  saveAdvancedConfig,
} from "./advanced-config.js";
import { buildAisRecords } from "./ais/publish.js";
import {
  registerRoutes,
  type P2PControl,
  type P2PStatus,
  type SharingInfo,
} from "./api.js";
import { decodeAisSnapshot, decodeAisStatic } from "./data/ais.js";
import {
  DATA_SETS,
  resolveConfig,
  schema,
  type AisMode,
  type Config,
  type ConsentMode,
  type DataSetId,
  type NetworkConfig,
} from "./config.js";
import {
  decodeEnvelope,
  encodeEnvelope,
  PROTOCOL_VERSION,
  type Envelope,
} from "./data/envelope.js";
import {
  aisSnapshotToDelta,
  aisStaticToDelta,
  snapshotToDelta,
  staticToDelta,
  valuesToDelta,
} from "./data/inject.js";
import { decodeSnapshot, encodeSnapshot } from "./data/snapshot.js";
import { decodeStatic, encodeStatic } from "./data/static.js";
import { decodeValues, encodeValues } from "./data/values.js";
import { createGroupControl } from "./groups/control.js";
import { GroupManager } from "./groups/manager.js";
import { GroupRelayClient } from "./groups/relay-client.js";
import { loadOrCreateIdentity, type Identity } from "./identity.js";
import { decodeCapability, encodeCapability } from "./live/capability.js";
import { LiveClient } from "./live/client.js";
import { PeerDirectory } from "./live/directory.js";
import type { LiveMessage } from "./live/message.js";
import { SelfPublisher } from "./live/publisher.js";
import { ALL_VESSELS_TOPIC, networkTopic } from "./live/topic.js";
import {
  decodePolicy,
  defaultPolicy,
  verifyPolicy,
  type NetworkPolicy,
  type SignedPolicy,
} from "./policy/policy.js";
import {
  effectivePolicy,
  operatorKeysFromConfig,
  saveCachedPolicy,
} from "./policy/operator.js";
import { decodeClaim, encodeClaim } from "./security/claim.js";
import { createClaimControl } from "./security/control.js";
import { ClaimRegistry } from "./security/registry.js";

export const PLUGIN_ID = "signalk-p2p-plugin";
export const PLUGIN_NAME = "Signal K P2P";
const PACKAGE_VERSION = (
  JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as { version: string }
).version;

export const PLUGIN_VERSION = PACKAGE_VERSION;

const PUBLIC_NETWORK_ID = "all-vessels";
const BATCH_INTERVAL_MS = 2000;
const VALUES_INTERVAL_MS = 60_000;
const STATIC_INTERVAL_MS = 60_000;
const CLAIM_INTERVAL_MS = 600_000;
const AIS_STATIC_INTERVAL_MS = 300_000;
const CAPABILITY_INTERVAL_MS = 30_000;
const AIS_MAX_AGE_SECONDS = 900;
const AIS_PRECEDENCE_WINDOW_SECONDS = 300;
const AIS_PRUNE_INTERVAL_MS = 60_000;
const AIS_PATHS: string[] = [
  "navigation.position",
  "navigation.courseOverGroundTrue",
  "navigation.speedOverGround",
  "navigation.headingTrue",
  "navigation.state",
  "name",
  "callsign",
  "design.aisShipType",
  "sensors.ais.class",
  "mmsi",
];
const TICK_INTERVAL_MS = 1000;
const COARSE_POSITION_METERS = 5000;

const SNAPSHOT_PATHS: string[] = [
  "navigation.position",
  "navigation.courseOverGroundTrue",
  "navigation.courseOverGroundMagnetic",
  "navigation.speedOverGround",
  "navigation.speedThroughWater",
  "navigation.headingTrue",
  "navigation.headingMagnetic",
  "navigation.magneticVariation",
  "navigation.attitude",
  "navigation.rateOfTurn",
  "navigation.state",
  "navigation.gnss.methodQuality",
  "navigation.gnss.horizontalDilution",
  "navigation.gnss.verticalDilution",
  "navigation.gnss.satellites",
];

const VALUE_PATHS: string[] = [
  "environment.depth.*",
  "environment.water.temperature",
  "environment.outside.*",
  "environment.inside.*",
  "environment.wind.*",
  "tanks.*",
  "propulsion.*",
  "engine.*",
  "steering.*",
  "sensors.*",
  "navigation.destination.*",
  "navigation.anchor.*",
  "navigation.lights.*",
  "electrical.*",
  "sensors.ais.class",
];

const INITIAL_VALUE_PATHS: string[] = [
  "environment.depth.belowSurface",
  "environment.depth.belowTransducer",
  "environment.depth.belowKeel",
  "environment.water.temperature",
  "environment.outside.temperature",
  "environment.outside.pressure",
  "environment.outside.relativeHumidity",
  "environment.wind.speedTrue",
  "environment.wind.directionTrue",
  "navigation.destination.commonName",
  "navigation.anchor.position",
  "navigation.anchor.radius",
  "sensors.ais.class",
];

const STATIC_PATHS: string[] = [
  "name",
  "mmsi",
  "imo",
  "callsign",
  "design.aisShipType",
  "design.length",
  "design.beam",
  "design.draft",
  "sensors.ais.fromBow",
  "sensors.ais.fromCenter",
];

export default function createPlugin(app: ServerAPI): Plugin {
  let config: Config = resolveConfig();
  let identity: Identity | undefined;
  let client: LiveClient | undefined;
  let publisher: SelfPublisher | undefined;
  let registry: ClaimRegistry | undefined;
  let directory: PeerDirectory | undefined;
  let groups: GroupManager | undefined;
  let groupRelay: GroupRelayClient | undefined;
  let selfId = "";
  let startedAt = 0;
  let running = false;
  let error: string | undefined;
  const eventLoopDelay = monitorEventLoopDelay({ resolution: 1000 });
  let policy: NetworkPolicy = defaultPolicy();
  let operatorKeys: string[] = [];
  let injected = 0;
  let unsubscribes: Array<() => void> = [];
  let aisUnsubscribe: (() => void) | undefined;
  let tickTimer: ReturnType<typeof setInterval> | undefined;
  let lastSnapshotAt = 0;
  let lastValuesAt = 0;
  let lastStaticAt = 0;
  let lastClaimAt = 0;
  let lastCapabilityAt = 0;
  const groupSnapshotAt = new Map<string, number>();
  const groupValuesAt = new Map<string, number>();
  const groupStaticAt = new Map<string, number>();
  let aisStore: AisTargetStore | undefined;
  let selfMmsi: number | undefined;
  let lastAisAt = 0;
  let lastAisPruneAt = 0;
  let lastAisStaticAt = 0;
  const sentAisStatic = new Map<number, string>();
  const selfSeen = new Map<string, number>();
  const observationSeen = new Map<string, number>();
  const selfContexts = new Map<string, number>();

  const status = (): P2PStatus => {
    const now = Math.floor(Date.now() / 1000);
    const election = {
      now,
      epochSeconds: Math.max(1, policy.election.epochMinutes) * 60,
      minUptimeSeconds: Math.max(0, policy.election.minUptimeMinutes) * 60,
    };
    const eligible = directory?.eligible(election) ?? [];
    const elected =
      directory && config.election.enabled
        ? directory.elected(election)
        : undefined;

    return {
      started: running,
      version: PLUGIN_VERSION,
      selfId,
      policy: {
        version: policy.version,
        issuedAt: policy.issuedAt,
        operator: operatorKeys[0],
      },
      identity: identity
        ? {
            fingerprint: identity.fingerprint,
            publicKey: identity.publicKeyRaw.toString("hex"),
          }
        : undefined,
      networks: config.networks.map((network) => ({
        id: network.id,
        kind: network.kind,
        enabled: network.enabled,
      })),
      peers: client?.peerCount ?? 0,
      eventLoop: running
        ? {
            maxMs: Math.round(eventLoopDelay.max / 1e6),
            meanMs: Math.round(eventLoopDelay.mean / 1e6),
          }
        : undefined,
      injected,
      claims: registry?.snapshot().length ?? 0,
      groups: groups?.list().length ?? 0,
      eligiblePeers: eligible.length,
      electedPeer: elected
        ? {
            key: elected.key,
            selfId: elected.selfId,
            capacity: elected.capacity,
          }
        : undefined,
      error,
    };
  };

  function publicNetwork(): NetworkConfig | undefined {
    return config.networks.find(
      (network) => network.kind === "public" && network.enabled,
    );
  }

  function readSelfValue(path: string): unknown {
    const node = app.getSelfPath(path as Path) as unknown;
    if (
      node !== null &&
      typeof node === "object" &&
      "value" in (node as Record<string, unknown>)
    ) {
      return (node as { value: unknown }).value;
    }
    return node;
  }

  function readSelfText(path: string): string | undefined {
    const value = readSelfValue(path);
    if (typeof value === "string") return value.trim() || undefined;
    if (typeof value === "number" && Number.isFinite(value)) {
      return String(value);
    }
    return undefined;
  }

  function loadInitialState(): void {
    if (!publisher) return;
    for (const path of [
      ...SNAPSHOT_PATHS,
      ...INITIAL_VALUE_PATHS,
      ...STATIC_PATHS,
    ]) {
      const value = readSelfValue(path);
      if (value !== undefined) {
        publisher.update(path, value);
      }
    }
  }

  function subscribeSelf(): void {
    app.subscriptionmanager.subscribe(
      {
        context: "vessels.self" as Context,
        subscribe: [
          ...SNAPSHOT_PATHS.map((path) => ({
            path: path as Path,
            policy: "instant" as const,
          })),
          ...VALUE_PATHS.map((path) => ({
            path: path as Path,
            policy: "fixed" as const,
            period: 5000,
          })),
          ...STATIC_PATHS.map((path) => ({
            path: path as Path,
            policy: "fixed" as const,
            period: 60000,
          })),
        ],
      },
      unsubscribes,
      (subscriptionError) =>
        app.error(`P2P subscription error: ${String(subscriptionError)}`),
      (delta: Delta) => publisher?.applyDelta(delta),
    );
  }

  function subscribeAis(): void {
    if (!aisStore || aisUnsubscribe || !canPublishAis()) return;
    const stops: Array<() => void> = [];
    app.subscriptionmanager.subscribe(
      {
        context: "vessels.*" as Context,
        subscribe: AIS_PATHS.map((path) => ({
          path: path as Path,
          policy: "fixed" as const,
          period: 30000,
        })),
        sourcePolicy: "all",
      },
      stops,
      (subscriptionError) =>
        app.error(`P2P AIS subscription error: ${String(subscriptionError)}`),
      (delta: Delta) =>
        aisStore?.applyDelta(delta, Math.floor(Date.now() / 1000)),
    );
    aisUnsubscribe = () => {
      for (const stop of stops) {
        try {
          stop();
        } catch {
          // ignore
        }
      }
    };
  }

  function unsubscribeAis(): void {
    if (!aisUnsubscribe) return;
    aisUnsubscribe();
    aisUnsubscribe = undefined;
  }

  function applyAisSubscription(): void {
    if (canPublishAis()) subscribeAis();
    else unsubscribeAis();
  }

  function publishStatic(): void {
    if (!client || !publisher) return;
    const info = publisher.buildStatic();
    if (!info) return;
    client.enqueue(encodeEnvelope("static", encodeStatic(info)));
    lastStaticAt = Date.now();
  }

  function publishClaim(): void {
    if (!client || !identity) return;
    const now = Math.floor(Date.now() / 1000);
    client.enqueue(
      encodeEnvelope(
        "claim",
        encodeClaim({
          kind: "claim",
          selfId,
          subjectKey: identity.publicKeyRaw,
          issuerKey: identity.publicKeyRaw,
          issuedAt: now,
          expiresAt: 0,
        }),
      ),
    );
    lastClaimAt = Date.now();
  }

  function publishCapability(): void {
    if (!client || !identity) return;
    const now = Math.floor(Date.now() / 1000);
    const capability = {
      topic: networkTopic(ALL_VESSELS_TOPIC),
      selfId,
      updatedAt: now,
      uptimeSince: startedAt,
      relayConsent: config.election.relayConsent,
      reachable: config.election.reachable,
      unmetered: config.election.unmetered,
      capacity: config.election.capacity,
      load: 0,
    };
    directory?.update(capability, identity.publicKeyRaw, now);
    client.enqueue(encodeEnvelope("capability", encodeCapability(capability)));
    lastCapabilityAt = Date.now();
  }

  function sharesWith(audience: "all" | string[], groupId: string): boolean {
    return audience === "all" || audience.includes(groupId);
  }

  function dataSetForPath(path: string): DataSetId | undefined {
    if (path.startsWith("environment.depth.")) return "depth";
    if (
      path === "environment.water.temperature" ||
      path === "environment.outside.temperature" ||
      (path.startsWith("environment.inside.") && path.endsWith(".temperature"))
    ) {
      return "temperature";
    }
    if (path.startsWith("environment.wind.")) return "wind";
    if (
      path.startsWith("environment.outside.") ||
      path.startsWith("environment.inside.")
    ) {
      return "pressureHumidity";
    }
    if (path.startsWith("tanks.fuel.")) return "tanksFuel";
    if (path.startsWith("tanks.freshWater.")) return "tanksFreshWater";
    if (
      path.startsWith("tanks.blackWater.") ||
      path.startsWith("tanks.wasteWater.")
    ) {
      return "tanksHolding";
    }
    if (path.startsWith("navigation.destination.")) return "destination";
    if (path.startsWith("navigation.anchor.")) return "anchor";
    if (path.startsWith("propulsion.") || path.startsWith("engine.")) {
      return "propulsion";
    }
    if (path.startsWith("electrical.")) return "electrical";
    if (path === "sensors.ais.class") return "identity";
    if (
      path.startsWith("steering.") ||
      path.startsWith("navigation.lights.") ||
      (path.startsWith("sensors.") && !path.startsWith("sensors.ais."))
    ) {
      return "systems";
    }
    return undefined;
  }

  function valuesFilter(groupId?: string): (path: string) => boolean {
    return (path) => {
      const set = dataSetForPath(path);
      if (!set) return false;
      const share = config.sharing[set];
      if (groupId === undefined) return share.public;
      return share.groups === "all" || share.groups.includes(groupId);
    };
  }

  function publishGroups(now: number, valuesChanged: boolean): void {
    const manager = groups;
    if (!manager) return;
    const sharing = config.sharing;
    const timestamp = Math.floor(now / 1000);

    for (const info of manager.list()) {
      if (info.removed || !manager.canPublish(info.id)) continue;
      const rate = Math.min(info.publishRateHz, info.rateCapHz);
      const interval = 1000 / Math.max(rate, 0.001);
      const lastSnapshot = groupSnapshotAt.get(info.id) ?? 0;
      if (now - lastSnapshot >= interval) {
        const includePosition = sharesWith(sharing.position.groups, info.id);
        const includeNavigation = sharesWith(
          sharing.navigation.groups,
          info.id,
        );
        if (includePosition || includeNavigation) {
          const snapshot = publisher?.buildSnapshot(timestamp, {
            includePosition,
            includeNavigation,
          });
          if (snapshot) {
            manager.enqueueData(
              info.id,
              encodeEnvelope("snapshot", encodeSnapshot(snapshot)),
            );
            groupSnapshotAt.set(info.id, now);
          }
        }
      }

      const lastValues = groupValuesAt.get(info.id) ?? 0;
      if (
        (valuesChanged && now - lastValues >= interval) ||
        now - lastValues >= VALUES_INTERVAL_MS
      ) {
        const values = publisher?.buildValues(valuesFilter(info.id));
        if (values) {
          manager.enqueueData(
            info.id,
            encodeEnvelope("values", encodeValues(values)),
          );
          groupValuesAt.set(info.id, now);
        }
      }

      const lastStatic = groupStaticAt.get(info.id) ?? 0;
      if (
        now - lastStatic >= STATIC_INTERVAL_MS &&
        sharesWith(sharing.identity.groups, info.id)
      ) {
        const staticInfo = publisher?.buildStatic();
        if (staticInfo) {
          manager.enqueueData(
            info.id,
            encodeEnvelope("static", encodeStatic(staticInfo)),
          );
          groupStaticAt.set(info.id, now);
        }
      }
    }
  }

  function canPublishAis(): boolean {
    return config.ais.mode === "both" || config.ais.mode === "publish";
  }

  function canIngestAis(): boolean {
    return config.ais.mode === "both" || config.ais.mode === "subscribe";
  }

  function publishAis(now: number): void {
    if (!aisStore || !publisher || !canPublishAis()) return;
    const rate = Math.max(
      Math.min(config.ais.rateHz ?? 0.02, policy.ais.maxRateHz),
      0.001,
    );
    if (now - lastAisAt < 1000 / rate) return;

    const maxTargets = Math.max(
      0,
      Math.round(Math.min(config.ais.maxTargets ?? 100, policy.ais.maxTargets)),
    );
    if (now - lastAisStaticAt >= AIS_STATIC_INTERVAL_MS) {
      sentAisStatic.clear();
      lastAisStaticAt = now;
    }
    const targets = aisStore.nearest(
      publisher.currentPosition,
      maxTargets,
      Math.floor(now / 1000),
      AIS_MAX_AGE_SECONDS,
      config.ais.sources,
    );
    const records = buildAisRecords(targets, sentAisStatic);
    if (records.length > 0) {
      if (config.ais.public && client) {
        for (const record of records) client.enqueue(record);
      }
      for (const info of groups?.list() ?? []) {
        if (
          info.removed ||
          !groups?.canPublish(info.id) ||
          !sharesWith(config.ais.groups, info.id)
        ) {
          continue;
        }
        for (const record of records) groups.enqueueData(info.id, record);
      }
    }
    lastAisAt = now;

    if (now - lastAisPruneAt >= AIS_PRUNE_INTERVAL_MS) {
      aisStore.prune(Math.floor(now / 1000), AIS_MAX_AGE_SECONDS);
      lastAisPruneAt = now;
    }
  }

  function publishTick(): void {
    if (!publisher) return;
    const network = publicNetwork();
    const now = Date.now();
    const nowSeconds = Math.floor(now / 1000);
    const sharing = config.sharing;
    const maxRate = publisher.underway
      ? policy.rates.maxSnapshotHzUnderway
      : policy.rates.maxSnapshotHzMoored;
    const localRate = publisher.underway
      ? network?.rateHzUnderway
      : network?.rateHzMoored;
    const rate = Math.min(localRate ?? maxRate, maxRate);
    const interval = 1000 / Math.max(rate, 0.001);

    if (client) {
      const elected = config.election.enabled
        ? directory?.elected({
            now: nowSeconds,
            epochSeconds: Math.max(1, policy.election.epochMinutes) * 60,
            minUptimeSeconds:
              Math.max(0, policy.election.minUptimeMinutes) * 60,
          })
        : undefined;
      const ownKey = identity?.publicKeyRaw.toString("hex");
      client.setAggregator(
        Boolean(elected && ownKey && elected.key === ownKey),
      );
      client.setPreferredPeer(elected?.key);
    }

    const consent = network?.consent ?? "opt-out";
    const valuesChanged = publisher.consumeValuesChanged();
    if (client && consent !== "receive-only") {
      if (now - lastSnapshotAt >= interval) {
        const includePosition = sharing.position.public;
        const includeNavigation = sharing.navigation.public;
        if (includePosition || includeNavigation) {
          const snapshot = publisher.buildSnapshot(nowSeconds, {
            includePosition,
            includeNavigation,
            coarseMeters:
              consent === "coarse-position"
                ? COARSE_POSITION_METERS
                : undefined,
            underwayGate: consent === "underway-gated",
          });
          if (snapshot) {
            client.enqueue(
              encodeEnvelope("snapshot", encodeSnapshot(snapshot)),
            );
            lastSnapshotAt = now;
          }
        }
      }
      if (valuesChanged || now - lastValuesAt >= VALUES_INTERVAL_MS) {
        if (consent !== "underway-gated" || publisher.underway) {
          const values = publisher.buildValues(valuesFilter());
          if (values) {
            client.enqueue(encodeEnvelope("values", encodeValues(values)));
          }
        }
        lastValuesAt = now;
      }
      if (sharing.identity.public && now - lastStaticAt >= STATIC_INTERVAL_MS) {
        publishStatic();
      }
    }

    publishGroups(now, valuesChanged);

    if (now - lastClaimAt >= CLAIM_INTERVAL_MS) publishClaim();
    if (now - lastCapabilityAt >= CAPABILITY_INTERVAL_MS) publishCapability();

    publishAis(now);
  }

  const claimControl = createClaimControl({
    identity: () => identity,
    registry: () => registry,
    attestors: () => config.security.publicAttestors,
    broadcast: (record) => {
      client?.enqueue(encodeEnvelope("claim", encodeClaim(record)));
    },
  });

  const groupControl = createGroupControl(() => groups);

  function sharingInfo(): SharingInfo {
    const network = config.networks.find((entry) => entry.kind === "public");
    return {
      network: network
        ? {
            id: network.id,
            enabled: network.enabled,
            consent: network.consent,
          }
        : undefined,
      dataSets: DATA_SETS.map((set) => ({
        id: set.id,
        title: set.title,
        description: set.description,
        public: config.sharing[set.id].public,
        groups: config.sharing[set.id].groups,
      })),
      ais: {
        public: config.ais.public,
        groups: config.ais.groups,
        mode: config.ais.mode,
        sources: config.ais.sources,
        knownSources: aisStore?.sourceLabels() ?? [],
      },
    };
  }

  async function setSharing(
    dataSet: string,
    update: {
      public?: boolean;
      groups?: "all" | string[];
      mode?: AisMode;
      sources?: "all" | string[];
    },
  ): Promise<{ ok: boolean; error?: string }> {
    if (dataSet === "ais") {
      if (update.groups !== undefined && update.groups !== "all") {
        const active = new Set(
          (groups?.list() ?? [])
            .filter((info) => !info.removed)
            .map((info) => info.id),
        );
        const unknown = update.groups.find((id) => !active.has(id));
        if (unknown) return { ok: false, error: `unknown group ${unknown}` };
      }
      if (update.mode !== undefined) {
        const modes: AisMode[] = ["both", "publish", "subscribe", "off"];
        if (!modes.includes(update.mode)) {
          return { ok: false, error: "invalid AIS mode" };
        }
      }
      if (
        update.sources !== undefined &&
        update.sources !== "all" &&
        (!Array.isArray(update.sources) ||
          update.sources.some((source) => typeof source !== "string"))
      ) {
        return { ok: false, error: "invalid AIS sources" };
      }
      const previous = { ...config.ais };
      if (update.public !== undefined) config.ais.public = update.public;
      if (update.groups !== undefined) config.ais.groups = update.groups;
      if (update.mode !== undefined) config.ais.mode = update.mode;
      if (update.sources !== undefined) config.ais.sources = update.sources;
      try {
        saveAdvancedConfig(app.getDataDirPath(), config);
        if (update.mode !== undefined) applyAisSubscription();
        return { ok: true };
      } catch (saveError) {
        config.ais = previous;
        return {
          ok: false,
          error: `save failed: ${String(saveError)}`,
        };
      }
    }
    const set = DATA_SETS.find((entry) => entry.id === dataSet);
    if (!set) return { ok: false, error: "unknown data set" };
    if (update.groups !== undefined && update.groups !== "all") {
      const active = new Set(
        (groups?.list() ?? [])
          .filter((info) => !info.removed)
          .map((info) => info.id),
      );
      const unknown = update.groups.find((id) => !active.has(id));
      if (unknown) return { ok: false, error: `unknown group ${unknown}` };
    }
    const previous = { ...config.sharing[set.id] };
    const audience = config.sharing[set.id];
    if (update.public !== undefined) audience.public = update.public;
    if (update.groups !== undefined) audience.groups = update.groups;
    try {
      saveAdvancedConfig(app.getDataDirPath(), config);
      return { ok: true };
    } catch (saveError) {
      config.sharing[set.id] = previous;
      return {
        ok: false,
        error: `save failed: ${String(saveError)}`,
      };
    }
  }

  async function setConsent(
    consent: string,
  ): Promise<{ ok: boolean; error?: string }> {
    const modes: ConsentMode[] = [
      "receive-only",
      "underway-gated",
      "opt-out",
      "coarse-position",
    ];
    if (!(modes as string[]).includes(consent)) {
      return { ok: false, error: "invalid consent mode" };
    }
    const network = publicNetwork();
    if (!network) return { ok: false, error: "no public network" };
    const previous = network.consent;
    network.consent = consent as ConsentMode;
    try {
      saveAdvancedConfig(app.getDataDirPath(), config);
      return { ok: true };
    } catch (saveError) {
      network.consent = previous;
      return {
        ok: false,
        error: `save failed: ${String(saveError)}`,
      };
    }
  }

  const control: P2PControl = {
    status,
    sharing: sharingInfo,
    setSharing,
    setConsent,
    setNetworkEnabled,
    ...claimControl,
    ...groupControl,
  };

  function applyIncomingPolicy(signed: SignedPolicy): void {
    if (signed.policy.version <= policy.version) return;
    if (!verifyPolicy(signed, operatorKeys, ALL_VESSELS_TOPIC)) {
      app.debug("P2P ignored unsigned or invalid network policy");
      return;
    }
    policy = signed.policy;
    try {
      saveCachedPolicy(app.getDataDirPath(), signed);
    } catch (saveError) {
      app.debug(`P2P could not cache network policy: ${String(saveError)}`);
    }
    app.setPluginStatus(`P2P network policy v${policy.version} applied`);
  }

  function handleMessage(message: LiveMessage): void {
    for (const record of message.records) {
      let envelope;
      try {
        envelope = decodeEnvelope(record);
      } catch (decodeError) {
        app.debug(`P2P dropped malformed envelope: ${String(decodeError)}`);
        continue;
      }

      if (envelope.type === "policy") {
        try {
          applyIncomingPolicy(decodePolicy(envelope.payload));
        } catch (policyError) {
          app.debug(`P2P dropped malformed policy: ${String(policyError)}`);
        }
        continue;
      }

      if (!config.inject.enabled || message.selfId === selfId) continue;

      if (envelope.type === "capability") {
        try {
          const capability = decodeCapability(envelope.payload);
          if (
            capability.selfId === message.selfId &&
            capability.topic.equals(networkTopic(ALL_VESSELS_TOPIC))
          ) {
            directory?.update(
              capability,
              message.sourceKey,
              Math.floor(Date.now() / 1000),
            );
          }
        } catch (capabilityError) {
          app.debug(
            `P2P dropped malformed capability: ${String(capabilityError)}`,
          );
        }
        continue;
      }

      if (envelope.type === "claim") {
        try {
          const claim = decodeClaim(envelope.payload);
          if (claim.kind === "claim") {
            if (
              claim.selfId === message.selfId &&
              claim.subjectKey.equals(message.sourceKey) &&
              claim.issuerKey.equals(message.sourceKey)
            ) {
              registry?.applyClaim(claim);
            }
          } else if (claim.kind === "attest") {
            registry?.applyAttestation(claim);
          } else {
            registry?.applyRevocation(claim);
          }
        } catch (claimError) {
          app.debug(`P2P dropped malformed claim: ${String(claimError)}`);
        }
        continue;
      }

      const authorization = registry?.authorize(
        message.selfId,
        message.sourceKey,
      );
      if (!authorization?.ok) {
        app.debug(
          `P2P rejected ${message.selfId}: ` +
            `${authorization?.reason ?? "no claim registry"}`,
        );
        continue;
      }

      try {
        injectEnvelope(envelope, message, PUBLIC_NETWORK_ID);
      } catch (recordError) {
        app.debug(`P2P dropped bad record: ${String(recordError)}`);
      }
    }
  }

  function injectEnvelope(
    envelope: Envelope,
    message: LiveMessage,
    network: string,
  ): void {
    const context = `vessels.${message.selfId}`;
    const seenKey = `${network}|${context}`;

    switch (envelope.type) {
      case "snapshot": {
        const snapshot = decodeSnapshot(envelope.payload);
        const previous = selfSeen.get(seenKey) ?? 0;
        if (snapshot.timestamp <= previous) break;
        const delta = snapshotToDelta(message.selfId, snapshot, { network });
        if (delta) {
          selfSeen.set(seenKey, snapshot.timestamp);
          selfContexts.set(seenKey, Math.floor(Date.now() / 1000));
          app.handleMessage(PLUGIN_ID, delta);
          injected += 1;
        }
        break;
      }
      case "static": {
        const info = decodeStatic(envelope.payload);
        const delta = staticToDelta(message.selfId, info, { network });
        if (delta) {
          selfContexts.set(seenKey, Math.floor(Date.now() / 1000));
          app.handleMessage(PLUGIN_ID, delta);
          injected += 1;
        }
        break;
      }
      case "values": {
        const values = decodeValues(envelope.payload);
        const delta = valuesToDelta(message.selfId, values, { network });
        if (delta) {
          selfContexts.set(seenKey, Math.floor(Date.now() / 1000));
          app.handleMessage(PLUGIN_ID, delta);
          injected += 1;
        }
        break;
      }
      case "ais-snapshot": {
        if (!canIngestAis()) break;
        const snapshot = decodeAisSnapshot(envelope.payload);
        if (snapshot.mmsi === selfMmsi) break;
        const context = `vessels.urn:mrn:imo:mmsi:${snapshot.mmsi}`;
        const aisKey = `${network}|${context}`;
        const selfAt = selfContexts.get(aisKey);
        if (
          selfAt !== undefined &&
          Math.floor(Date.now() / 1000) - selfAt <=
            AIS_PRECEDENCE_WINDOW_SECONDS
        ) {
          break;
        }
        const previous = observationSeen.get(aisKey) ?? 0;
        if (snapshot.timestamp <= previous) break;
        const delta = aisSnapshotToDelta(snapshot, { network });
        if (delta) {
          observationSeen.set(aisKey, snapshot.timestamp);
          app.handleMessage(PLUGIN_ID, delta);
          injected += 1;
        }
        break;
      }
      case "ais-static": {
        if (!canIngestAis()) break;
        const info = decodeAisStatic(envelope.payload);
        if (info.mmsi === selfMmsi) break;
        const context = `vessels.urn:mrn:imo:mmsi:${info.mmsi}`;
        const aisKey = `${network}|${context}`;
        const selfAt = selfContexts.get(aisKey);
        if (
          selfAt !== undefined &&
          Math.floor(Date.now() / 1000) - selfAt <=
            AIS_PRECEDENCE_WINDOW_SECONDS
        ) {
          break;
        }
        const delta = aisStaticToDelta(info, { network });
        if (delta) {
          app.handleMessage(PLUGIN_ID, delta);
          injected += 1;
        }
        break;
      }
      default:
        break;
    }
  }

  function injectRecords(message: LiveMessage, network: string): void {
    for (const record of message.records) {
      let envelope: Envelope;
      try {
        envelope = decodeEnvelope(record);
      } catch (decodeError) {
        app.debug(`P2P dropped malformed envelope: ${String(decodeError)}`);
        continue;
      }
      try {
        injectEnvelope(envelope, message, network);
      } catch (recordError) {
        app.debug(`P2P dropped bad record: ${String(recordError)}`);
      }
    }
  }

  function handleGroupMessage(groupId: string, message: LiveMessage): void {
    if (!config.inject.enabled) return;
    if (groups?.authorize(groupId, message.selfId, message.sourceKey)) {
      injectRecords(message, groupId);
    }
  }

  async function startPublicNetwork(): Promise<void> {
    if (client) return;
    const network = publicNetwork();
    if (!network || !identity) {
      throw new Error("public network is not available");
    }
    startedAt = Math.floor(Date.now() / 1000);
    const topic = networkTopic(ALL_VESSELS_TOPIC);
    directory = new PeerDirectory(topic);
    const nextClient = new LiveClient({
      identity,
      selfId,
      topic,
      batchIntervalMs: BATCH_INTERVAL_MS,
      log: {
        info: (message) => app.debug(message),
        error: (message) => app.error(message),
        debug: (message) => app.debug(message),
      },
    });
    nextClient.onMessage(handleMessage);
    try {
      await nextClient.start();
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
      app.setPluginError(`P2P network failed: ${error}`);
      await nextClient.stop();
      directory = undefined;
      throw cause;
    }
    client = nextClient;
    error = undefined;
    app.setPluginStatus(
      `P2P identity ${identity.fingerprint.slice(0, 12)} on ` +
        `${ALL_VESSELS_TOPIC} (protocol v${PROTOCOL_VERSION})`,
    );
  }

  async function stopPublicNetwork(): Promise<void> {
    const active = client;
    client = undefined;
    directory = undefined;
    await active?.stop();
    if (running) {
      app.setPluginStatus("P2P: public network disabled; private groups only");
    }
  }

  async function setNetworkEnabled(
    enabled: boolean,
  ): Promise<{ ok: boolean; error?: string }> {
    const network = config.networks.find((entry) => entry.kind === "public");
    if (!network) return { ok: false, error: "no public network" };
    if (network.enabled === enabled) return { ok: true };
    const previous = network.enabled;
    network.enabled = enabled;
    try {
      saveAdvancedConfig(app.getDataDirPath(), config);
    } catch (saveError) {
      network.enabled = previous;
      return {
        ok: false,
        error: `save failed: ${String(saveError)}`,
      };
    }
    if (running) {
      if (enabled) {
        try {
          await startPublicNetwork();
        } catch (startError) {
          network.enabled = false;
          try {
            saveAdvancedConfig(app.getDataDirPath(), config);
          } catch {
            // ignore
          }
          return {
            ok: false,
            error: String(startError),
          };
        }
      } else {
        await stopPublicNetwork();
      }
    }
    return { ok: true };
  }

  const plugin: Plugin = {
    id: PLUGIN_ID,
    name: PLUGIN_NAME,
    description:
      "Private and public peer-to-peer mesh networks for sharing vessel data.",

    schema() {
      return schema();
    },

    async start(startConfig?: Partial<Config>) {
      const dataDir = app.getDataDirPath();
      const advanced = loadAdvancedConfig(dataDir, startConfig ?? {});
      config = resolveConfig(mergeSimpleConfig(advanced, startConfig ?? {}));
      try {
        saveAdvancedConfig(dataDir, config);
      } catch (saveError) {
        app.debug(`P2P could not save advanced config: ${String(saveError)}`);
      }
      selfId = app.selfId;
      const mmsiText = readSelfText("mmsi");
      const parsedMmsi =
        mmsiText && /^\d+$/.test(mmsiText) ? Number(mmsiText) : undefined;
      selfMmsi = selfMmsiFromId(selfId) ?? parsedMmsi;
      const selfName = readSelfText("name");
      const selfMmsiText =
        mmsiText ?? (selfMmsi !== undefined ? String(selfMmsi) : undefined);

      try {
        identity = await loadOrCreateIdentity(dataDir);
      } catch (cause) {
        error = cause instanceof Error ? cause.message : String(cause);
        app.setPluginError(`P2P failed to start: ${error}`);
        throw cause;
      }

      operatorKeys = operatorKeysFromConfig(config.policy?.operatorKeys);
      policy = effectivePolicy(dataDir, operatorKeys);
      app.debug(`P2P network policy v${policy.version}`);

      registry = new ClaimRegistry({
        path: join(app.getDataDirPath(), "claims.json"),
        attestors: config.security.publicAttestors,
        requireAttestation: config.security.requireAttestation,
        attestationThreshold: config.security.attestationThreshold,
        log: {
          error: (message) => app.error(message),
          debug: (message) => app.debug(message),
        },
      });
      await registry.load();

      groups = new GroupManager({
        dataDir: app.getDataDirPath(),
        identity,
        selfId,
        selfName,
        selfMmsi: selfMmsiText,
        log: {
          info: (message) => app.debug(message),
          error: (message) => app.error(message),
          debug: (message) => app.debug(message),
        },
        onData: (groupId, message) => handleGroupMessage(groupId, message),
        onInviteLookup: (code) => groupRelay?.rememberInviteCode(code),
      });
      await groups.load();
      try {
        await groups.start();
      } catch (cause) {
        app.setPluginError(`P2P groups failed: ${String(cause)}`);
      }
      if (config.groupRelay.enabled && identity) {
        groupRelay = new GroupRelayClient({
          identity,
          selfId,
          groups: () => groups?.relayTopics() ?? [],
          log: {
            info: (message) => app.debug(message),
            error: (message) => app.error(message),
            debug: (message) => app.debug(message),
          },
        });
        try {
          await groupRelay.start();
        } catch (cause) {
          app.debug(`P2P group relay registration failed: ${String(cause)}`);
          groupRelay = undefined;
        }
      }

      running = true;
      eventLoopDelay.enable();
      error = undefined;

      publisher = new SelfPublisher(selfId);
      loadInitialState();
      aisStore = new AisTargetStore(selfMmsi);

      // These support both public and group publishing. They must run even
      // when the public network is disabled.
      subscribeSelf();
      subscribeAis();
      tickTimer = setInterval(publishTick, TICK_INTERVAL_MS);
      tickTimer.unref?.();

      if (!publicNetwork()) {
        app.setPluginStatus(
          "P2P: public network disabled; private groups only",
        );
        return;
      }

      try {
        await startPublicNetwork();
      } catch {
        app.setPluginStatus(
          "P2P: public network failed; private groups still active",
        );
      }
    },

    async stop() {
      running = false;
      eventLoopDelay.disable();
      if (tickTimer) {
        clearInterval(tickTimer);
        tickTimer = undefined;
      }
      for (const unsubscribe of unsubscribes) {
        try {
          unsubscribe();
        } catch {
          // ignore
        }
      }
      unsubscribes = [];
      unsubscribeAis();
      await client?.stop();
      client = undefined;
      publisher = undefined;
      await registry?.flush();
      registry = undefined;
      await groupRelay?.stop();
      groupRelay = undefined;
      await groups?.stop();
      groups = undefined;
      directory = undefined;
      aisStore?.clear();
      aisStore = undefined;
      sentAisStatic.clear();
      selfSeen.clear();
      observationSeen.clear();
      selfContexts.clear();
      identity = undefined;
    },

    registerWithRouter(router: PluginRouter) {
      registerRoutes(router, control);
    },
  };

  // Serialize start/stop so a fast disable/enable cannot tear down `identity`
  // while an async start is still awaiting files or network setup.
  const startInternal = plugin.start.bind(plugin) as (
    config?: Partial<Config>,
  ) => Promise<void>;
  const stopInternal = plugin.stop!.bind(plugin);
  let lifecycleQueue: Promise<void> = Promise.resolve();

  plugin.start = (startConfig) => {
    const run = lifecycleQueue
      .catch(() => {})
      .then(() => startInternal(startConfig));
    lifecycleQueue = run.catch(() => {});
    return run;
  };

  plugin.stop = () => {
    const run = lifecycleQueue.catch(() => {}).then(() => stopInternal());
    lifecycleQueue = run.catch(() => {});
    return run;
  };

  return plugin;
}

function selfMmsiFromId(selfId: string): number | undefined {
  const match = /^urn:mrn:imo:mmsi:(\d+)$/.exec(selfId);
  return match ? Number(match[1]) : undefined;
}
