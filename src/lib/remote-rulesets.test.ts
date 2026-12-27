import { afterEach, expect, it, vi } from "vitest";
import { prisma } from "./db";
import { refreshDueRemoteRulesets, syncRemoteRuleset } from "./remote-rulesets";
import { fetchTextWithTimeout, getExpandedUpstreamRules } from "./upstream";

vi.mock("./db", () => ({ prisma: {
  remoteRuleset: { findUnique: vi.fn(), findMany: vi.fn(), updateMany: vi.fn() }, profile: { findFirst: vi.fn() }, $transaction: vi.fn(),
} }));
vi.mock("./upstream", () => ({ fetchTextWithTimeout: vi.fn(), getExpandedUpstreamRules: vi.fn() }));
afterEach(() => vi.resetAllMocks());

function mockRemote(body: string) {
  vi.mocked(prisma.remoteRuleset.findUnique).mockResolvedValue({
    id: "remote", name: "sample", profileId: "profile", enabled: true, url: "https://example.com/list",
    category: "AI", policyGroup: "AI", createdAt: new Date(), updatedAt: new Date(),
    syncIntervalHours: 24, lastStatus: null, lastSyncedAt: null,
  });
  vi.mocked(prisma.profile.findFirst).mockResolvedValue({
    id: "profile", name: "test", token: "test", description: null, defaultTarget: "clash",
    upstreamConfigUrl: "", nodeExcludeRegex: null, subscriptionInfoSourceId: null,
    createdAt: new Date(), updatedAt: new Date(), deletedAt: null,
  });
  vi.mocked(fetchTextWithTimeout).mockResolvedValue(body);
}

it.each(["# empty", "<html>sign in</html>", "DOMAIN,example.com\ninvalid-entry", "DOMAIN,example.com\nIP-CIDR,192.0.2.0/24,unknown"])(
  "keeps existing rules when the remote list is empty or malformed", async body => {
    mockRemote(body);
    await expect(syncRemoteRuleset("remote")).rejects.toThrow("已保留原有规则");
    expect(prisma.$transaction).not.toHaveBeenCalled();
  },
);

it("updates a changed no-resolve flag in place and appends new rules without resetting user choices", async () => {
  mockRemote("IP-CIDR,192.0.2.0/24,no-resolve\nIP-CIDR6,2001:db8::/32,no-resolve\nDOMAIN-SUFFIX,example.com");
  vi.mocked(getExpandedUpstreamRules).mockResolvedValue([
    { type: "DOMAIN", value: "www.example.com", raw: "", group: "AI", index: 1, source: "partial" },
  ]);
  const owned = {
    type: "IP_CIDR", value: "192.0.2.0/24", remoteRulesetId: "remote", id: "saved",
    noResolve: false, priority: 5, policyGroup: "AI", category: "AI", enabled: false, note: "keep", mode: "FILTER",
  };
  const rule = {
    findMany: vi.fn().mockResolvedValue([owned, { ...owned, type: "DOMAIN_SUFFIX", value: "example.com", id: "broad" }]),
    update: vi.fn(), createMany: vi.fn().mockResolvedValue({ count: 1 }), updateMany: vi.fn(),
  };
  vi.mocked(prisma.$transaction).mockImplementation(async run =>
    run({ rule, remoteRuleset: { update: vi.fn() } } as unknown as Parameters<typeof run>[0]));
  await expect(syncRemoteRuleset("remote")).resolves.toMatchObject({ created: 1, updated: 1, removed: 0 });
  expect(rule.update).toHaveBeenCalledWith({
    where: { id: "saved" }, data: { category: "AI", policyGroup: "AI", noResolve: true, deletedAt: null },
  });
  expect(rule.createMany).toHaveBeenCalledWith({
    data: [expect.objectContaining({ type: "IP_CIDR6", priority: 6, noResolve: true })],
  });
  expect(rule.updateMany).not.toHaveBeenCalled();
});

it("restores the same record when temporary upstream coverage disappears", async () => {
  mockRemote("DOMAIN,api.test");
  vi.mocked(getExpandedUpstreamRules).mockResolvedValueOnce([
    { type: "DOMAIN", value: "api.test", raw: "", group: "AI", index: 1, source: "temporary" },
  ]).mockResolvedValueOnce([]);
  const saved = { id: "owned", remoteRulesetId: "remote", type: "DOMAIN", value: "api.test",
    noResolve: false, category: "AI", policyGroup: "AI", priority: 20, mode: "FILTER", enabled: false, note: "keep" };
  const rule = {
    findMany: vi.fn().mockResolvedValueOnce([saved]).mockResolvedValueOnce([{ ...saved, deletedAt: new Date() }]),
    updateMany: vi.fn().mockResolvedValue({ count: 1 }), update: vi.fn(), createMany: vi.fn(),
  };
  vi.mocked(prisma.$transaction).mockImplementation(async run =>
    run({ rule, remoteRuleset: { update: vi.fn() } } as unknown as Parameters<typeof run>[0]));
  await expect(syncRemoteRuleset("remote")).resolves.toMatchObject({ removed: 1 });
  await expect(syncRemoteRuleset("remote")).resolves.toMatchObject({ updated: 1, created: 0 });
  expect(rule.findMany).toHaveBeenLastCalledWith(expect.objectContaining({
    where: { profileId: "profile", OR: [{ deletedAt: null }, { remoteRulesetId: "remote" }] },
  }));
  expect(rule.update).toHaveBeenCalledWith({
    where: { id: "owned" }, data: { category: "AI", policyGroup: "AI", noResolve: false, deletedAt: null },
  });
});

it("checks due enabled rulesets and skips manual-only schedules", async () => {
  vi.useFakeTimers();
  try {
    const now = new Date("2026-11-18T10:00:00Z");
    vi.setSystemTime(now);
    vi.mocked(prisma.remoteRuleset.findMany).mockResolvedValue([]);
    await refreshDueRemoteRulesets();
    expect(prisma.remoteRuleset.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { enabled: true, profile: { deletedAt: null }, OR: [6, 12, 24, 168].map(hours => ({
        syncIntervalHours: hours, OR: [{ lastSyncedAt: null }, {
          lastSyncedAt: { lte: new Date(now.getTime() - hours * 3600000) },
        }],
      })) },
    }));
  } finally {
    vi.useRealTimers();
  }
});
