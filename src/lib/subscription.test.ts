import { afterEach, describe, expect, it, vi } from "vitest";
import type { Profile } from "@prisma/client";
import { prisma } from "./db";
import { convertSubscription, describeClash } from "./subscription";

vi.mock("./db", () => ({ prisma: { subscriptionSnapshot: { upsert: vi.fn(), findFirst: vi.fn() } } }));

const url = new URL("http://localhost/sub/test?target=clash");
const profile = { id: "test" } as Profile;
const built = { url: url.href, sourceItems: ["test"], sources: [], configVersion: "1", rules: [] };
const body = `proxies: [{name: demo, server: proxy.test, type: ss, port: 443}]
rules:
  - DOMAIN,a.test,DIRECT
  - DOMAIN,a.test,DIRECT
  - IP-CIDR,192.0.2.0/24,REJECT,no-resolve
  - MATCH,DIRECT`;
afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

describe("Clash conversion and preview", () => {
  it("returns fresh output even when persistence fails", async () => {
    vi.stubGlobal("fetch", async () => new Response(body));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(prisma.subscriptionSnapshot.upsert).mockRejectedValue(new Error("write error"));
    const result = await convertSubscription(profile, url, built);
    expect(result).toMatchObject({ body, stale: false });
    expect(prisma.subscriptionSnapshot.findFirst).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalled();
    const common = { mode: "PIN", enabled: true, category: "test", priority: 0 } as const;
    const preview = describeClash(result, [
      { ...common, type: "DOMAIN", value: "a.test", policyGroup: "DIRECT" },
      { ...common, type: "IP-CIDR", value: "192.0.2.0/24", policyGroup: "REJECT", noResolve: true, remoteRulesetId: "r" },
    ]);
    expect(preview).toMatchObject({ ruleCount: 4, nodeCount: 1,
      origins: ["本地自定义", "上游规则", "远程同步", "上游规则"] });
    expect(JSON.stringify(preview)).not.toContain("proxy.test");
  });

  it("does not overwrite complete YAML with a node list, but permits list=true", async () => {
    vi.stubGlobal("fetch", async () => new Response(body.split("\nrules:")[0]));
    await expect(convertSubscription(profile, url, built)).rejects.toThrow("成品缓存");
    expect(prisma.subscriptionSnapshot.upsert).not.toHaveBeenCalled();
    await expect(convertSubscription(profile, new URL(url.href + "&list=true"), built)).resolves.toMatchObject({ stale: false });
  });

  it("ignores old values on terminal rules when annotating the final YAML", () => {
    const result = describeClash({ body, generatedAt: null, stale: false, clash: true }, [
      { type: "FINAL", value: "old.test", policyGroup: "DIRECT", enabled: true, priority: 1, category: "demo", mode: "PIN" },
    ]);
    expect(result.origins.at(-1)).toBe("本地自定义");
  });

  it("reuses only the corresponding snapshot on outage", async () => {
    vi.stubGlobal("fetch", async () => new Response(body));
    const initial = await convertSubscription(profile, url, built);
    const { signature } = vi.mocked(prisma.subscriptionSnapshot.upsert).mock.calls[0][0].create;
    vi.mocked(prisma.subscriptionSnapshot.findFirst).mockResolvedValueOnce({
      signature, profileId: profile.id, body, generatedAt: initial.generatedAt,
    });
    vi.stubGlobal("fetch", async () => new Response("proxies: []"));
    expect(await convertSubscription(profile, url, built)).toMatchObject({ body, stale: true, generatedAt: initial.generatedAt });
    expect(prisma.subscriptionSnapshot.findFirst).toHaveBeenCalledWith({ where: { profileId: profile.id, signature } });
    await expect(convertSubscription(profile, url, { ...built, configVersion: "2" })).rejects.toThrow("成品缓存");
    expect(vi.mocked(prisma.subscriptionSnapshot.findFirst).mock.calls[1][0]?.where?.signature).not.toBe(signature);
    await expect(convertSubscription(profile, new URL(url.href + "&list=true"), built)).rejects.toThrow("订阅转换失败");
    expect(prisma.subscriptionSnapshot.findFirst).toHaveBeenCalledTimes(2);
  });
});
