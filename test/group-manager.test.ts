import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { generateIdentity } from "../src/identity.js";
import { GroupManager } from "../src/groups/manager.js";
import {
  signJoinRequest,
  type GroupInvite,
  type GroupMember,
} from "../src/groups/types.js";

const ownerSelfId = "urn:mrn:signalk:uuid:owner";
const joinerSelfId = "urn:mrn:signalk:uuid:joiner";
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

async function manager(
  selfId: string,
  options: {
    selfName?: string;
    selfMmsi?: string;
    now?: () => number;
  } = {},
): Promise<{
  manager: GroupManager;
  identity: ReturnType<typeof generateIdentity>;
}> {
  const directory = await mkdtemp(join(tmpdir(), "skp2p-group-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const identity = generateIdentity();
  const instance = new GroupManager({
    dataDir: directory,
    identity,
    selfId,
    selfName: options.selfName,
    selfMmsi: options.selfMmsi,
    onData: () => {},
    autoStart: false,
    now: options.now ?? (() => 1000),
  });
  await instance.load();
  return { manager: instance, identity };
}

function joinRequest(
  token: string,
  identity: ReturnType<typeof generateIdentity>,
  mmsi: string,
  selfId = joinerSelfId,
  name?: string,
) {
  const invite = JSON.parse(
    Buffer.from(token, "base64url").toString("utf8"),
  ) as GroupInvite;
  const member: GroupMember = {
    selfId,
    ed25519Key: identity.publicKeyRaw.toString("hex"),
    boxPublicKey: identity.boxPublicKey.toString("hex"),
    mmsi,
    ...(name ? { name } : {}),
    role: "member",
    addedAt: 1000,
  };
  return {
    invite,
    request: signJoinRequest(
      {
        groupId: invite.groupId,
        invite,
        inviteNonce: invite.nonce,
        member,
        requestedAt: 1000,
      },
      identity,
    ),
  };
}

describe("GroupManager", () => {
  it("caps member publish rates and clamps local rates", async () => {
    const owner = await manager(ownerSelfId);
    const group = await owner.manager.createGroup("Rate Group");
    expect(group.rateCapHz).toBe(0.05);
    expect(group.publishRateHz).toBe(0.05);

    const capped = await owner.manager.setRateCap(group.id, 2);
    expect(capped.rateCapHz).toBe(2);
    const clamped = await owner.manager.setPublishRate(group.id, 5);
    expect(clamped.publishRateHz).toBe(2);
    const local = await owner.manager.setPublishRate(group.id, 1.5);
    expect(local.publishRateHz).toBe(1.5);
  });

  it("creates a short invite code", async () => {
    const owner = await manager(ownerSelfId);
    const group = await owner.manager.createGroup("Short Code");
    const code = await owner.manager.createInviteCode(group.id);
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/);
  });

  it("exposes group and active invite topics for the shared relay", async () => {
    const owner = await manager(ownerSelfId);
    const group = await owner.manager.createGroup("Relay Topics");
    await owner.manager.createInviteCode(group.id, "member", 60);
    const topics = owner.manager.relayTopics();
    expect(topics).toHaveLength(1);
    expect(topics[0].groupId).toBe(group.id);
    expect(topics[0].controlTopic).toMatch(/^[0-9a-f]{64}$/);
    expect(topics[0].dataTopic).toMatch(/^[0-9a-f]{64}$/);
    expect(topics[0].inviteTopics).toHaveLength(1);
    expect(topics[0].inviteTopics[0]).toMatch(/^[0-9a-f]{64}$/);
  });

  it("defaults invite expiry to 24 hours", async () => {
    const owner = await manager(ownerSelfId);
    const group = await owner.manager.createGroup("Invite Expiry");
    const token = owner.manager.createInvite(group.id);
    const invite = JSON.parse(
      Buffer.from(token, "base64url").toString("utf8"),
    ) as { expiresAt: number };
    expect(invite.expiresAt - 1000).toBe(24 * 3600);
  });

  it("includes the vessel name and MMSI in the self member", async () => {
    const joiner = await manager(joinerSelfId, {
      selfName: "Dahlarna",
      selfMmsi: "123456789",
    });
    const group = await joiner.manager.createGroup("Named Group");
    expect(
      joiner.manager.exportRoster(group.id).roster.members[0],
    ).toMatchObject({
      selfId: joinerSelfId,
      name: "Dahlarna",
      mmsi: "123456789",
    });
  });

  it("keeps the name and MMSI on a join request and hides expired requests", async () => {
    let now = 1000;
    const owner = await manager(ownerSelfId, { now: () => now });
    const group = await owner.manager.createGroup("Request Details");
    const token = owner.manager.createInvite(group.id, "member", 60);
    const { request } = joinRequest(
      token,
      generateIdentity(),
      "123456789",
      joinerSelfId,
      "Dahlarna",
    );

    await owner.manager.receiveJoinRequest(request);
    expect(owner.manager.requests()[0].request.member).toMatchObject({
      name: "Dahlarna",
      mmsi: "123456789",
    });

    now = 2000;
    expect(owner.manager.requests()).toHaveLength(0);
  });

  it("updates a repeated request for the same member with name and MMSI", async () => {
    const owner = await manager(ownerSelfId);
    const group = await owner.manager.createGroup("Updated Request");
    const token = owner.manager.createInvite(group.id);
    const identity = generateIdentity();

    await owner.manager.receiveJoinRequest(
      joinRequest(token, identity, "123456789").request,
    );
    await owner.manager.receiveJoinRequest(
      joinRequest(token, identity, "123456789", joinerSelfId, "Dahlarna")
        .request,
    );

    expect(owner.manager.requests()).toHaveLength(1);
    expect(owner.manager.requests()[0].request.member).toMatchObject({
      name: "Dahlarna",
      mmsi: "123456789",
    });
  });

  it("creates a group, admits a member, and rekeys on removal", async () => {
    const owner = await manager(ownerSelfId);
    const joiner = await manager(joinerSelfId);

    const group = await owner.manager.createGroup("Test Group");
    const token = owner.manager.createInvite(group.id, "member");
    const joined = await joiner.manager.join(token, "123456789");
    expect(joined.role).toBe("member");
    expect(joined.pendingApproval).toBe(true);

    // A roster update before approval must leave the join pending, not remove it.
    await owner.manager.setRateCap(group.id, 2);
    await joiner.manager.receiveRoster(owner.manager.exportRoster(group.id));
    expect(joiner.manager.list()[0]).toMatchObject({
      removed: false,
      pendingApproval: true,
    });

    const { invite, request } = joinRequest(
      token,
      joiner.identity,
      "123456789",
    );
    await owner.manager.receiveJoinRequest(request);
    expect(owner.manager.requests()).toHaveLength(1);

    await owner.manager.approveJoin(
      group.id,
      invite.nonce,
      "member",
      "123456789",
    );
    const roster = owner.manager.exportRoster(group.id);
    await joiner.manager.receiveRoster(roster);

    expect(joiner.manager.list()[0]).toMatchObject({
      id: group.id,
      role: "member",
      members: 2,
      removed: false,
      pendingApproval: false,
    });
    expect(
      joiner.manager.authorize(
        group.id,
        ownerSelfId,
        owner.identity.publicKeyRaw,
      ),
    ).toBe(true);
    expect(
      owner.manager.authorize(
        group.id,
        joinerSelfId,
        joiner.identity.publicKeyRaw,
        true,
      ),
    ).toBe(true);

    await owner.manager.removeMember(group.id, joinerSelfId);
    const removedRoster = owner.manager.exportRoster(group.id);
    await joiner.manager.receiveRoster(removedRoster);

    expect(joiner.manager.list()[0].removed).toBe(true);
    expect(
      joiner.manager.authorize(
        group.id,
        ownerSelfId,
        owner.identity.publicKeyRaw,
      ),
    ).toBe(false);
    expect(owner.manager.list()[0].members).toBe(1);
  });

  it("requires a quorum for roster changes", async () => {
    const owner = await manager(ownerSelfId);
    const admin = await manager(joinerSelfId);

    const group = await owner.manager.createGroup("Quorum Group");
    const token = owner.manager.createInvite(group.id, "member");
    await admin.manager.join(token, "123456789");
    const { invite, request } = joinRequest(token, admin.identity, "123456789");
    await owner.manager.receiveJoinRequest(request);
    await owner.manager.approveJoin(
      group.id,
      invite.nonce,
      "admin",
      "123456789",
    );
    await admin.manager.receiveRoster(owner.manager.exportRoster(group.id));

    await owner.manager.setAdminThreshold(group.id, 2);
    const thresholdProposal = owner.manager.proposalsFor(group.id)[0];
    expect(thresholdProposal).toBeDefined();
    await admin.manager.receiveRoster(
      owner.manager.exportProposal(
        group.id,
        thresholdProposal.hash,
      ) as NonNullable<ReturnType<typeof owner.manager.exportProposal>>,
    );
    await admin.manager.approveProposal(group.id, thresholdProposal.hash);
    await owner.manager.receiveRoster(admin.manager.exportRoster(group.id));
    expect(owner.manager.list()[0].pendingProposals).toBe(0);

    await owner.manager.removeMember(group.id, joinerSelfId);
    const removeProposal = owner.manager.proposalsFor(group.id)[0];
    expect(removeProposal.approvals).toBe(1);
    await admin.manager.receiveRoster(
      owner.manager.exportProposal(
        group.id,
        removeProposal.hash,
      ) as NonNullable<ReturnType<typeof owner.manager.exportProposal>>,
    );
    await admin.manager.approveProposal(group.id, removeProposal.hash);
    expect(admin.manager.list()[0].removed).toBe(true);
    await owner.manager.receiveRoster(admin.manager.exportRoster(group.id));
    expect(owner.manager.list()[0].members).toBe(1);
  });

  it("rejects reusing an invite and stops viewers from publishing", async () => {
    const owner = await manager(ownerSelfId);
    const joiner = await manager(joinerSelfId);

    const group = await owner.manager.createGroup("Test Group");
    const token = owner.manager.createInvite(group.id, "member");
    const { invite, request } = joinRequest(
      token,
      joiner.identity,
      "123456789",
    );
    await owner.manager.receiveJoinRequest(request);
    await owner.manager.approveJoin(
      group.id,
      invite.nonce,
      "member",
      "123456789",
    );

    const reuse = joinRequest(
      token,
      generateIdentity(),
      "123456790",
      "urn:mrn:signalk:uuid:reuse",
    );
    await owner.manager.receiveJoinRequest(reuse.request);
    await expect(
      owner.manager.approveJoin(
        group.id,
        reuse.invite.nonce,
        "member",
        "123456790",
      ),
    ).rejects.toThrow(/already used/);

    await owner.manager.promoteMember(group.id, joinerSelfId, "viewer");
    expect(
      owner.manager.authorize(
        group.id,
        joinerSelfId,
        joiner.identity.publicKeyRaw,
        true,
      ),
    ).toBe(false);
    expect(
      owner.manager.authorize(
        group.id,
        joinerSelfId,
        joiner.identity.publicKeyRaw,
        false,
      ),
    ).toBe(true);
  });

  it("persists the group relay flag", async () => {
    const directory = await mkdtemp(join(tmpdir(), "skp2p-group-relay-"));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const manager = new GroupManager({
      dataDir: directory,
      identity: generateIdentity(),
      selfId: ownerSelfId,
      onData: () => {},
      autoStart: false,
      now: () => 1000,
    });
    await manager.load();
    const group = await manager.createGroup("Relay Group");
    await manager.setRelay(group.id, true);

    const raw = JSON.parse(
      await readFile(join(directory, "groups.json"), "utf8"),
    ) as { groups: Array<{ relay?: boolean }> };
    expect(raw.groups[0].relay).toBe(true);
  });

  it("rejects a duplicate MMSI in the same group", async () => {
    const owner = await manager(ownerSelfId);
    const joiner = await manager(joinerSelfId);

    const group = await owner.manager.createGroup("Test Group");
    const token = owner.manager.createInvite(group.id, "member");
    const { invite, request } = joinRequest(
      token,
      joiner.identity,
      "123456789",
    );
    await owner.manager.receiveJoinRequest(request);
    await owner.manager.approveJoin(
      group.id,
      invite.nonce,
      "member",
      "123456789",
    );

    const secondToken = owner.manager.createInvite(group.id, "member");
    const second = joinRequest(secondToken, generateIdentity(), "123456789");
    await owner.manager.receiveJoinRequest(second.request);
    await expect(
      owner.manager.approveJoin(
        group.id,
        second.invite.nonce,
        "member",
        "123456789",
      ),
    ).rejects.toThrow(/MMSI/);
  });
});
