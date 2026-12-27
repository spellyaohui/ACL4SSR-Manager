import { afterEach, describe, expect, it, vi } from "vitest";
import { candidateBody, clashProxies, refreshDueSources, refreshForSubscription, refreshNodeCache, subscriptionPayload } from "./node-cache";
import { prisma } from "./db";

vi.mock("./db", () => ({ prisma: { profileSource: { updateMany: vi.fn(), findMany: vi.fn(), findFirst: vi.fn() } } }));

const source = { id: "source", value: "https://vendor.example/sub", manualUpdate: false,
  nodeVersion: null, nodeCachedAt: null, nodeAttemptAt: null, type: "SUBSCRIPTION" as const };
const proxyYaml = "proxies: [{name: sample, type: ss, server: proxy.example, port: 443}]";
const links = "anytls://user@example.com:8443#test";
afterEach(() => { vi.unstubAllGlobals(); vi.resetAllMocks(); });

describe("subscription snapshots", () => {
  it.each(["# generated subscription", "#!MANAGED-CONFIG https://example.org/profile", "; generated"])(
    "accepts a Surge file behind a header (%s)", header => {
      const profile = "[Proxy]\r\nsample = ss, server.test, 443, encrypt-method=aes-128-gcm, password=test";
      expect(subscriptionPayload(header + "\r\n\r\n" + profile)).toBe(profile);
    },
  );

  it("normalizes plain and base64 links and strips unrelated Clash settings", () => {
    const encoded = Buffer.from(links).toString("base64");
    expect(subscriptionPayload(links)).toBe(encoded);
    expect(subscriptionPayload(encoded)).toBe(encoded);
    const named = Buffer.from(links + "\n" + links + " Hong Kong 01").toString("base64");
    expect(Buffer.from(subscriptionPayload(named), "base64").toString()).toBe(links + "\n" + links + "%20Hong%20Kong%2001");
    const body = subscriptionPayload(proxyYaml + "\nrules: [MATCH,DIRECT]");
    expect(clashProxies(body)).toHaveLength(1);
    expect(body).not.toContain("rules:");
  });

  it.each(["", "proxies: []", "<html>locked</html>", "Subscribe refresh is locked."])("rejects empty and non-node responses (%s)", body => {
    expect(() => subscriptionPayload(body)).toThrow();
  });

  it("shares concurrent refreshes, validates before promotion, releases staging data", async () => {
    vi.mocked(prisma.profileSource.updateMany).mockResolvedValue({ count: 1 });
    let key = "";
    const fetcher = vi.fn(async (input: URL | string) => {
      if (input.toString() === source.value) return new Response(links);
      const url = new URL(input);
      expect(url.searchParams.get("exclude")).toBe("到期");
      key = new URL(url.searchParams.get("url")!).pathname.split("/").pop()!;
      expect(candidateBody(key)).toBe(subscriptionPayload(links));
      return new Response(proxyYaml);
    });
    vi.stubGlobal("fetch", fetcher);
    await Promise.all([refreshNodeCache(source, "到期"), refreshNodeCache(source, "到期")]);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(candidateBody(key)).toBeUndefined();
    expect(prisma.profileSource.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ nodeCache: subscriptionPayload(links), nodeCount: 1, nodeError: null }),
    }));
  });

  it("keeps unfiltered structured nodes after validating a manual source with exclusions", async () => {
    const fetcher = vi.fn(async (input: URL | string) => {
      if (String(input) === source.value) return new Response('{"outbounds":[{}]}');
      if (new URL(input).searchParams.has("exclude")) return new Response(proxyYaml);
      return new Response(proxyYaml.replace("}]", "}, {name: Hidden, type: ss, server: second.test, port: 443}]"));
    });
    vi.stubGlobal("fetch", fetcher);
    vi.mocked(prisma.profileSource.updateMany).mockResolvedValue({ count: 1 });
    await refreshNodeCache({ ...source, manualUpdate: true }, "Hidden");
    const saved = vi.mocked(prisma.profileSource.updateMany).mock.calls[0][0]!.data;
    expect(saved.nodeCount).toBe(1);
    expect(clashProxies(String(saved.nodeCache)).map(p => p.name)).toEqual(["sample", "Hidden"]);
    expect(fetcher.mock.calls.filter(([url]) => String(url) === source.value)).toHaveLength(1);
  });

  it.each(["locked", "invalid-conversion", "notice-node"])("leaves the last good snapshot intact on %s", async kind => {
    const fetcher = vi.fn().mockResolvedValueOnce(kind === "locked" ? new Response(null, { status: 403 }) : new Response(links))
      .mockResolvedValueOnce(new Response(kind === "notice-node" ? proxyYaml.replace("sample", "订阅已失效") : "proxies: []"));
    vi.stubGlobal("fetch", fetcher);
    await expect(refreshNodeCache({ ...source, nodeCachedAt: new Date() }, null)).rejects.toThrow();
    const update = vi.mocked(prisma.profileSource.updateMany).mock.calls[0][0];
    expect(Object.keys(update!.data).sort()).toEqual(["nodeAttemptAt", "nodeError"]);
  });

  it("schedules only due automatic sources for active profiles", async () => {
    vi.mocked(prisma.profileSource.findMany).mockResolvedValue([]);
    await refreshDueSources();
    expect(prisma.profileSource.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: {
      type: "SUBSCRIPTION", enabled: true, manualUpdate: false, profile: { deletedAt: null },
      OR: [{ nodeAttemptAt: null }, { nodeAttemptAt: { lt: expect.any(Date) } }],
    } }));
  });

  it("rechecks eligibility before calling a queued source switched to manual", async () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    vi.mocked(prisma.profileSource.findMany).mockResolvedValue([source] as Awaited<ReturnType<typeof prisma.profileSource.findMany>>);
    vi.mocked(prisma.profileSource.findFirst).mockResolvedValue(null);
    await refreshDueSources();
    expect(prisma.profileSource.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: source.id, enabled: true, manualUpdate: false, OR: expect.any(Array) }),
    }));
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("skips manual, fresh and recently failed sources, without limiting explicit refresh", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(new Response(null, { status: 403 }));
    vi.stubGlobal("fetch", fetcher);
    const fresh = { ...source, nodeCachedAt: new Date(Date.now() - 59 * 60_000) };
    const failed = { ...source, nodeAttemptAt: new Date(Date.now() - 14 * 60_000) };
    expect(await refreshForSubscription([
      { ...source, manualUpdate: true }, { ...source, type: "NODE" },
      fresh, failed, { ...failed, nodeCachedAt: new Date(0) },
    ], null)).toBe(false);
    expect(fetcher).not.toHaveBeenCalled();
    await expect(refreshNodeCache(fresh, null)).rejects.toThrow("403");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("returns stale data immediately, shares background work and waits for cold starts", async () => {
    let finish!: (response: Response) => void;
    const blocked = new Promise<Response>(resolve => { finish = resolve; });
    const fetcher = vi.fn().mockReturnValueOnce(blocked).mockResolvedValueOnce(new Response(links))
      .mockResolvedValueOnce(new Response(proxyYaml));
    vi.stubGlobal("fetch", fetcher);
    vi.mocked(prisma.profileSource.updateMany).mockResolvedValue({ count: 1 });
    const stale = { ...source, nodeCachedAt: new Date(Date.now() - 60 * 60_000),
      nodeAttemptAt: new Date(Date.now() - 15 * 60_000) };
    expect(await refreshForSubscription([stale], null)).toBe(false);
    expect(await refreshForSubscription([stale], null)).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(prisma.profileSource.updateMany).not.toHaveBeenCalled();
    finish(new Response(null, { status: 403 }));
    await expect(refreshNodeCache(stale, null)).rejects.toThrow("403");
    expect(await refreshForSubscription([source], null)).toBe(true);
    expect(prisma.profileSource.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.objectContaining({ nodeCount: 1, nodeError: null }),
    }));
  });
});
