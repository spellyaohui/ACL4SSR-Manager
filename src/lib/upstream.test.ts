import type { Profile, ProfileSource, Rule, UpstreamCache } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "./db";

import {
  applyProfileNodeFilters,
  buildDynamicConfig,
  buildSubconverterRequest,
  countNodeLinks,
  decodeSubscriptionBody,
  getCustomRuleset,
  getOutputRules,
  isClashSubscriptionContent,
  isEmptyNodeConverterOutput,
  makeCustomRulesetSlug,
  managedNodeSourceUrl,
  parseCustomRulesetSlug,
} from "./upstream";

vi.mock("./db", () => ({ prisma: {
  rule: { findMany: vi.fn() },
  upstreamCache: { findUnique: vi.fn() },
  profileSource: { findMany: vi.fn() },
} }));

describe("ordered custom rules", () => {
  const profile = { id: "profile", token: "token", updatedAt: new Date(1000) } as Profile;
  const base = "https://manager.example";
  const request = new URL(base + "/sub/token?target=clash");
  const rule = (type: Rule["type"], value: string, policyGroup: string, extra: Partial<Rule> = {}) =>
    ({ enabled: true, mode: "PIN", type, value, policyGroup, ...extra } as Rule);
  const configUrls = async () => (await buildDynamicConfig(profile, base)).split("\n")
    .filter(line => line.startsWith("ruleset=") && !line.includes(",[]"))
    .map(line => new URL(line.slice(line.indexOf(",") + 1)));

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.upstreamCache.findUnique).mockResolvedValue({
      content: "ruleset=Upstream,https://rules.example/base.list", fetchedAt: new Date(),
    } as UpstreamCache);
    vi.mocked(prisma.profileSource.findMany).mockResolvedValue([
      { type: "NODE", enabled: true, value: "ss://node" } as ProfileSource,
    ]);
  });

  it("keeps A/B/A in order, combines adjacent rules only and serves the legacy whole group", async () => {
    vi.mocked(prisma.rule.findMany).mockResolvedValue([
      rule("DOMAIN", "first.test", "A"),
      rule("MATCH", "", "Catch"),
      rule("DOMAIN", "disabled.test", "B", { enabled: false }),
      rule("DOMAIN", "diagnose.test", "B", { mode: "DIAGNOSE" }),
      rule("IP_CIDR", "192.0.2.0/24", "A", { noResolve: true }),
      rule("DOMAIN", "clientservices.googleapis.com", "B"),
      rule("DOMAIN_SUFFIX", "googleapis.com", "A", { mode: "FILTER" }),
      rule("FINAL", "", "Other"),
    ]);
    const config = await buildDynamicConfig(profile, base);
    expect(config.split("\n").map(line => line.split(",")[0])).toEqual([
      "ruleset=A", "ruleset=B", "ruleset=A", "ruleset=Catch", "ruleset=Other", "ruleset=Upstream",
    ]);
    expect(config).toContain("ruleset=Catch,[]MATCH\nruleset=Other,[]FINAL");
    expect(prisma.rule.findMany).toHaveBeenCalledWith(expect.objectContaining({
      orderBy: [{ priority: "asc" }, { createdAt: "asc" }, { id: "asc" }],
    }));
    expect((await getOutputRules(profile.id)).map(r => r.policyGroup)).toEqual(["A", "A", "B", "A", "Catch", "Other"]);
    const urls = await configUrls();
    const bodies = await Promise.all(urls.slice(0, 3).map(url =>
      getCustomRuleset(profile, url.pathname.split("/").pop()!, url.searchParams.get("part"))));
    expect(bodies).toEqual([
      "DOMAIN,first.test\nIP-CIDR,192.0.2.0/24,no-resolve",
      "DOMAIN,clientservices.googleapis.com",
      "DOMAIN-SUFFIX,googleapis.com",
    ]);
    const slug = makeCustomRulesetSlug("A");
    expect(await getCustomRuleset(profile, slug)).toBe([bodies[0], bodies[2]].join("\n"));
    await expect(getCustomRuleset(profile, slug, "1")).rejects.toThrow();
    await expect(getCustomRuleset(profile, slug, "0x0")).rejects.toThrow();
  });

  it("versions config, segments and filtered rules by content without fetching upstream on subscription", async () => {
    const rules = [rule("DOMAIN", "one.test", "A"), rule("IP_CIDR", "192.0.2.0/24", "B", { mode: "FILTER" })];
    vi.mocked(prisma.rule.findMany).mockResolvedValue(rules);
    const build = () => buildSubconverterRequest(profile, request);
    const built = await build();
    expect(prisma.upstreamCache.findUnique).not.toHaveBeenCalled();
    const config = new URL(new URL(built.url).searchParams.get("config")!);
    expect(config.searchParams.get("v")).toBe(built.configVersion);
    expect((await build()).url).toBe(built.url);
    const versions = async () => (await configUrls()).map(url => url.searchParams.get("v"));
    const first = await versions();
    expect(first).toEqual([expect.any(String), expect.any(String), expect.any(String)]);
    expect(await versions()).toEqual(first);
    rules[1].noResolve = true;
    const edited = await versions();
    expect(edited[0]).toBe(first[0]);
    expect(edited[1]).not.toBe(first[1]);
    expect(edited[2]).not.toBe(first[2]);
    expect((await build()).configVersion).not.toBe(built.configVersion);
    rules[1].noResolve = false;
    expect((await build()).configVersion).toBe(built.configVersion);
    rules.reverse();
    expect((await build()).configVersion).not.toBe(built.configVersion);
  });
});

describe("isEmptyNodeConverterOutput", () => {
  it("treats empty and no-node responses as empty", () => {
    expect(isEmptyNodeConverterOutput("")).toBe(true);
    expect(isEmptyNodeConverterOutput("No nodes were found!")).toBe(true);
    expect(isEmptyNodeConverterOutput("ss://abc\nvmess://def")).toBe(false);
  });
});

describe("decodeSubscriptionBody", () => {
  it("decodes base64 node subscriptions", () => {
    const encoded = Buffer.from("anytls://uuid@host:11001#node", "utf8").toString("base64");
    expect(decodeSubscriptionBody(encoded)).toBe("anytls://uuid@host:11001#node");
  });

  it("keeps plain node links unchanged", () => {
    const plain = "ss://abc\nanytls://def";
    expect(decodeSubscriptionBody(plain)).toBe(plain);
  });
});

describe("countNodeLinks", () => {
  it("counts protocol links and ignores comments", () => {
    const content = "ss://a\n# comment\nanytls://b\nnot-a-link";
    expect(countNodeLinks(content)).toBe(2);
  });
});

describe("isClashSubscriptionContent", () => {
  it("detects clash yaml subscriptions", () => {
    expect(isClashSubscriptionContent("port: 7890\nproxies:\n  - name: a")).toBe(true);
    expect(isClashSubscriptionContent("anytls://abc\nvmess://def")).toBe(false);
  });
});

describe("applyProfileNodeFilters", () => {
  it("adds the profile node exclude regex to subconverter params", () => {
    const params = applyProfileNodeFilters(new URLSearchParams("target=clash"), {
      nodeExcludeRegex: "官网|流量",
    });

    expect(params.get("exclude")).toBe("官网|流量");
  });

  it("keeps an explicit request exclude parameter", () => {
    const params = applyProfileNodeFilters(new URLSearchParams("exclude=倍率"), {
      nodeExcludeRegex: "官网|流量",
    });

    expect(params.get("exclude")).toBe("倍率");
  });

  it("maps an explicit exclude_remarks request parameter to exclude", () => {
    const params = applyProfileNodeFilters(new URLSearchParams("exclude_remarks=倍率"), {
      nodeExcludeRegex: "官网|流量",
    });

    expect(params.get("exclude")).toBe("倍率");
  });
});

describe("managedNodeSourceUrl", () => {
  it("builds the platform managed node source URL", () => {
    expect(managedNodeSourceUrl("https://acl4ssr.example.com", "token123")).toBe(
      "https://acl4ssr.example.com/nodes/token123",
    );
  });

  it("trims the public base URL trailing slash", () => {
    expect(managedNodeSourceUrl("https://acl4ssr.example.com/", "token123")).toBe(
      "https://acl4ssr.example.com/nodes/token123",
    );
  });
});

describe("custom ruleset slugs", () => {
  it("round-trips policy groups containing emoji and Chinese text", () => {
    const slug = makeCustomRulesetSlug("💬 Ai平台");

    expect(slug).toMatch(/\.list$/);
    expect(parseCustomRulesetSlug(slug)).toBe("💬 Ai平台");
  });
});
