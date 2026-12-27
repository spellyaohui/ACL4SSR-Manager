import { describe, expect, it } from "vitest";

import { RuleCreateSchema, RuleUpdateSchema } from "../schemas";
import {
  buildSourcePayload,
  createRuleDiagnoser,
  dedupeRemoteRulesetRules,
  diagnoseRule,
  expandRulesetContent,
  filterRulesetContent,
  formatInlineRuleset,
  importRulesFromText,
  parseRulesetLines,
  parseRulesetRefs,
  ruleCovers,
  ruleIdentityKey,
} from "./engine";
import type { ManagedRule, SourceInput } from "./types";

describe("rule import", () => {
  it("checks no-resolve on creation and leaves it unchanged on unrelated partial updates", () => {
    const input = { profileId: "p", type: "IP-CIDR", value: "192.0.2.0/24", policyGroup: "DIRECT" };
    expect(RuleCreateSchema.parse(input).noResolve).toBe(false);
    expect(RuleCreateSchema.parse({ ...input, noResolve: true }).noResolve).toBe(true);
    expect(RuleCreateSchema.safeParse({ ...input, policyGroup: "DIRECT,no-resolve" }).success).toBe(false);
    expect(RuleUpdateSchema.safeParse({ type: "DOMAIN", noResolve: true }).success).toBe(false);
    expect(RuleUpdateSchema.parse({ mode: "FILTER" })).toEqual({ mode: "FILTER" });
  });

  it("keeps no-resolve separate from the policy and reports malformed options per line", () => {
    const result = importRulesFromText([
      "- IP-CIDR,192.0.2.0/24,DIRECT,no-resolve",
      "- GEOIP,CN,LAN,no-resolve",
      "- DOMAIN,example.com,AI,no-resolve",
      "- IP-CIDR6,2001:db8::/32,DIRECT,unknown",
      "- IP-CIDR,192.0.2.0/24,no-resolve",
      "- MATCH,DIRECT,no-resolve",
    ].join("\n"));
    expect(result.rules).toMatchObject([
      { policyGroup: "DIRECT", noResolve: true },
      { policyGroup: "LAN", noResolve: true },
    ]);
    expect(formatInlineRuleset(result.rules[0])).toBe("ruleset=DIRECT,[]IP-CIDR,192.0.2.0/24,no-resolve");
    expect(result.errors.map(error => error.line)).toEqual([3, 4, 5, 6]);
  });

  it("imports Clash rule blocks and keeps category comments", () => {
    const result = importRulesFromText(`
#PT
- DOMAIN-SUFFIX,m-team.cc,🎯 全球直连
#AI
- DOMAIN-SUFFIX,chatgpt.com,💬 Ai平台
`);

    expect(result.errors).toEqual([]);
    expect(result.rules).toMatchObject([
      { category: "PT", type: "DOMAIN-SUFFIX", value: "m-team.cc" },
      { category: "AI", type: "DOMAIN-SUFFIX", value: "chatgpt.com" },
    ]);
  });
});

describe("rule coverage", () => {
  it("matches exact domains against keywords and suffixes in upstream order even in diagnosis-only mode", () => {
    const refs = parseRulesetRefs("ruleset=OTHER,a\nruleset=AI,b");
    const diagnose = createRuleDiagnoser([
      ...expandRulesetContent(refs[1], "DOMAIN,clientservices.googleapis.com"),
      ...expandRulesetContent(refs[0], "DOMAIN-KEYWORD,google\nDOMAIN-SUFFIX,googleapis.com\nDOMAIN-SUFFIX,example.com"),
    ]);
    const { rules } = importRulesFromText("DOMAIN,clientservices.googleapis.com,AI\nDOMAIN,api.EXAMPLE.com,AI\nDOMAIN,notexample.com,AI", { mode: "DIAGNOSE" });
    expect(diagnose(rules[0])).toMatchObject({ status: "OVERRIDE_REQUIRED", firstMatch: { type: "DOMAIN-KEYWORD" } });
    expect(diagnose(rules[1])).toMatchObject({ status: "OVERRIDE_REQUIRED", firstMatch: { type: "DOMAIN-SUFFIX" } });
    expect(diagnose(rules[2]).status).toBe("NO_UPSTREAM_MATCH");
  });

  it("treats a manual domain suffix as covering exact and child domains only", () => {
    const rule: ManagedRule = {
      category: "AV",
      type: "DOMAIN-SUFFIX",
      value: "dmm.com",
      policyGroup: "🇯🇵 日本节点",
      mode: "PIN",
      enabled: true,
      priority: 0,
    };

    expect(ruleCovers(rule, { type: "DOMAIN-SUFFIX", value: "dmm.com", raw: "" })).toBe(true);
    expect(ruleCovers(rule, { type: "DOMAIN", value: "api.dmm.com", raw: "" })).toBe(true);
    expect(ruleCovers(rule, { type: "DOMAIN-SUFFIX", value: "qdmm.com", raw: "" })).toBe(false);
  });

  it("uses first upstream match to identify override requirements", () => {
    const refs = parseRulesetRefs(
      [
        "ruleset=💬 Ai平台,https://example.com/AI.list",
        "ruleset=🚀 节点选择,https://example.com/ProxyGFWlist.list",
      ].join("\n"),
    );
    const upstream = [
      ...expandRulesetContent(refs[0], "DOMAIN-SUFFIX,chatgpt.com"),
      ...expandRulesetContent(refs[1], "DOMAIN-SUFFIX,githubusercontent.com"),
    ];

    const diagnosis = diagnoseRule(
      {
        category: "Other",
        type: "DOMAIN-SUFFIX",
        value: "githubusercontent.com",
        policyGroup: "🚀 手动切换",
        mode: "PIN",
        enabled: true,
        priority: 0,
      },
      upstream,
    );

    expect(diagnosis.status).toBe("OVERRIDE_REQUIRED");
    expect(diagnosis.firstMatch?.group).toBe("🚀 节点选择");
  });

  it("preserves managed rule ids in diagnosis results", () => {
    const diagnosis = diagnoseRule(
      {
        id: "rule-1",
        category: "AI",
        type: "DOMAIN-SUFFIX",
        value: "chatgpt.com",
        policyGroup: "💬 Ai平台",
        mode: "PIN",
        enabled: true,
        priority: 0,
      },
      [],
    );

    expect(diagnosis.rule.id).toBe("rule-1");
    expect(diagnosis.status).toBe("NO_UPSTREAM_MATCH");
  });
});

describe("ruleset filtering", () => {
  it("removes upstream rules covered by FILTER custom rules", () => {
    const filtered = filterRulesetContent(
      ["# proxy list", "DOMAIN-SUFFIX,dmm.com", "DOMAIN-SUFFIX,example.com"].join("\n"),
      [
        {
          category: "AV",
          type: "DOMAIN-SUFFIX",
          value: "dmm.com",
          policyGroup: "🇯🇵 日本节点",
          mode: "FILTER",
          enabled: true,
          priority: 0,
        },
      ],
    );

    expect(filtered).not.toContain("DOMAIN-SUFFIX,dmm.com");
    expect(filtered).toContain("DOMAIN-SUFFIX,example.com");
  });
});

describe("source payloads", () => {
  it("merges subscriptions and node links in order using the subconverter separator", () => {
    const sources: SourceInput[] = [
      { type: "NODE", value: "vmess://abc", enabled: true, sortOrder: 2 },
      { type: "SUBSCRIPTION", value: "https://airport.example/sub", enabled: true, sortOrder: 1 },
      { type: "BULK", value: "ss://one\n# comment\ntrojan://two", enabled: true, sortOrder: 3 },
    ];

    const payload = buildSourcePayload(sources);

    expect(payload.items).toEqual([
      "https://airport.example/sub",
      "vmess://abc",
      "ss://one",
      "trojan://two",
    ]);
    expect(payload.raw).toContain("|vmess://abc|");
    expect(payload.encoded).toContain("%7Cvmess%3A%2F%2Fabc%7C");
  });
});

describe("remote ruleset parse and dedupe", () => {
  it.each(["GEOIP,CN", "IP-CIDR,192.0.2.0/24", "IP-CIDR6,2001:db8::/32", "PROCESS-NAME,browser"])(
    "retains domain overrides if an earlier runtime rule %s might apply", earlier => {
      const refs = parseRulesetRefs("ruleset=DIRECT,a\nruleset=AI,b");
      const upstreamRules = [
        ...expandRulesetContent(refs[0], earlier),
        ...expandRulesetContent(refs[1], "DOMAIN-SUFFIX,example.com\nDOMAIN-KEYWORD,example"),
      ];
      const { rules: remoteRules } = parseRulesetLines(
        "DOMAIN,api.example.com\nDOMAIN-SUFFIX,example.com\nDOMAIN-KEYWORD,example", { policyGroup: "AI" });
      expect(dedupeRemoteRulesetRules({ remoteRules, existingRules: [], upstreamRules }).toApply).toEqual(remoteRules);
    },
  );

  it.each([
    ["IP-CIDR,192.0.2.0/25", "IP-CIDR,192.0.2.0/24"],
    ["IP-CIDR6,2001:db8::/49", "IP-CIDR6,2001:db8::/48"],
    ["GEOIP,CN", "IP-CIDR,192.0.2.0/24"],
    ["IP-CIDR6,2001:db8::/48", "GEOIP,CN"],
    ["DOMAIN,api.example.com", "IP-CIDR,192.0.2.0/24"],
    ["DOMAIN-SUFFIX,example.com", "IP-CIDR6,2001:db8::/32"],
    ["DOMAIN-KEYWORD,api", "GEOIP,CN"],
    ["PROCESS-NAME,browser", "IP-CIDR,192.0.2.0/24"],
    ["PROCESS-NAME,browser", "GEOIP,CN"],
    ["IP-CIDR,192.0.2.0/24", "PROCESS-NAME,browser"],
    ["DOMAIN,api.test", "PROCESS-NAME,browser"],
    ["FINAL", "PROCESS-NAME,browser"],
  ])("keeps %s from being shadowed by a later same-group %s", (earlier, target) => {
    const refs = parseRulesetRefs("ruleset=OTHER,a\nruleset=AI,b\nruleset=OTHER,c");
    const remoteRules = parseRulesetLines(target, { policyGroup: "AI" }).rules;
    const same = expandRulesetContent(refs[1], target);
    const check = (ref: typeof refs[number]) => dedupeRemoteRulesetRules({
      remoteRules, existingRules: [], upstreamRules: [...same, ...expandRulesetContent(ref, earlier)],
    });
    expect(check(refs[0]).toApply).toEqual(remoteRules);
    expect(check(refs[2]).skippedUpstream).toEqual(remoteRules);
  });

  it("only skips active same-group local rules that participate in output", () => {
    const remoteRules = parseRulesetLines("DOMAIN,example.com", { policyGroup: "AI" }).rules;
    const check = (changes: Partial<ManagedRule>) => dedupeRemoteRulesetRules({
      remoteRules, existingRules: [{ ...remoteRules[0], ...changes }], upstreamRules: [],
    });
    expect(check({ enabled: false }).toApply).toEqual(remoteRules);
    expect(check({ mode: "DIAGNOSE" }).toApply).toEqual(remoteRules);
    expect(check({ policyGroup: "OTHER" }).toApply).toEqual(remoteRules);
    expect(check({ mode: "FILTER" }).skippedLocal).toEqual(remoteRules);
  });

  it("validates remote CIDR address family and prefix bounds before synchronization", () => {
    const valid = ["IP-CIDR,0.0.0.0/0", "IP-CIDR,192.0.2.1/32", "IP-CIDR6,::/0", "IP-CIDR6,2001:db8::1/128"];
    const invalid = [
      "IP-CIDR,300.1.2.3/24", "IP-CIDR,192.0.2.0/33", "IP-CIDR6,::/129", "IP-CIDR6,::/-1",
      "IP-CIDR,::/24", "IP-CIDR6,192.0.2.0/24", "IP-CIDR,192.0.2.1", "IP-CIDR6,::/32/64",
    ];
    const result = parseRulesetLines([...valid, ...invalid].join("\n"), { policyGroup: "AI" });
    expect(result.rules).toHaveLength(valid.length);
    expect(result.errors.map(error => error.text)).toEqual(invalid);
  });

  it("keeps broad rules when only a subset is covered or an earlier subset has a different group", () => {
    const refs = parseRulesetRefs("ruleset=AI,a\nruleset=OTHER,b\nruleset=AI,c");
    const upstreamRules = [
      ...expandRulesetContent(refs[0], "DOMAIN,www.example.com\nDOMAIN,www.google.com\nDOMAIN,www.mixed.test"),
      ...expandRulesetContent(refs[1], "DOMAIN-SUFFIX,sub.mixed.test"),
      ...expandRulesetContent(refs[2], "DOMAIN-SUFFIX,mixed.test\nDOMAIN-SUFFIX,covered.test"),
    ];
    const { rules } = parseRulesetLines("DOMAIN-SUFFIX,example.com\nDOMAIN-KEYWORD,google\nDOMAIN-SUFFIX,mixed.test\nDOMAIN,api.covered.test", { policyGroup: "AI" });
    const result = dedupeRemoteRulesetRules({ remoteRules: rules, existingRules: [], upstreamRules });
    expect(result.toApply).toEqual(rules.slice(0, 3));
    expect(result.skippedUpstream).toEqual([rules[3]]);
    expect(result.overrideRequired).toEqual([rules[2]]);
  });

  it("distinguishes no-resolve when deduplicating and rejects unsupported remote options", () => {
    const { rules, errors } = parseRulesetLines("IP-CIDR,192.0.2.0/24\nIP-CIDR,192.0.2.0/24,no-resolve\nIP-CIDR,192.0.2.0/24,unknown", { policyGroup: "AI" });
    expect(errors).toMatchObject([{ line: 3 }]);
    const upstreamRules = expandRulesetContent(parseRulesetRefs("ruleset=AI,a")[0], "IP-CIDR,192.0.2.0/24");
    expect(dedupeRemoteRulesetRules({ remoteRules: rules, existingRules: [], upstreamRules }).toApply).toEqual([rules[1]]);
    expect(dedupeRemoteRulesetRules({ remoteRules: rules, existingRules: [rules[0]], upstreamRules: [] }).toApply).toEqual([rules[1]]);
  });

  it("parses ruleset lines without policy groups and keeps no-resolve", () => {
    const result = parseRulesetLines(
      `
# Anthropic
DOMAIN-SUFFIX,anthropic.com
DOMAIN,downloads.claude.ai
IP-CIDR,160.79.104.0/21,no-resolve
IP-CIDR6,2607:6bc0::/48,no-resolve
DOMAIN-SUFFIX,anthropic.com
`,
      {
        policyGroup: "💬 Ai平台",
        category: "AI",
        note: "远程同步: Claude",
        remoteRulesetId: "remote-1",
      },
    );

    expect(result.errors).toEqual([]);
    expect(result.rules).toHaveLength(5);
    expect(result.rules[0]).toMatchObject({
      type: "DOMAIN-SUFFIX",
      value: "anthropic.com",
      policyGroup: "💬 Ai平台",
      category: "AI",
      remoteRulesetId: "remote-1",
    });
    expect(result.rules[2]).toMatchObject({
      type: "IP-CIDR",
      value: "160.79.104.0/21",
      policyGroup: "💬 Ai平台",
      noResolve: true,
    });
    expect(result.rules[3].noResolve).toBe(true);
  });

  it("dedupes internal, local, and same-group upstream rules while keeping overrides", () => {
    const refs = parseRulesetRefs(
      [
        "ruleset=💬 Ai平台,https://example.com/AI.list",
        "ruleset=🚀 节点选择,https://example.com/ProxyGFWlist.list",
      ].join("\n"),
    );
    const upstream = [
      ...expandRulesetContent(refs[0], "DOMAIN-SUFFIX,claude.ai"),
      ...expandRulesetContent(refs[1], "DOMAIN-SUFFIX,storage.googleapis.com"),
    ];

    const remoteRules = parseRulesetLines(
      [
        "DOMAIN-SUFFIX,anthropic.com",
        "DOMAIN-SUFFIX,anthropic.com",
        "DOMAIN-SUFFIX,claude.ai",
        "DOMAIN-SUFFIX,chatgpt.com",
        "DOMAIN-SUFFIX,storage.googleapis.com",
      ].join("\n"),
      { policyGroup: "💬 Ai平台", category: "AI", remoteRulesetId: "remote-1" },
    ).rules;

    const existingRules: ManagedRule[] = [
      {
        id: "local-1",
        category: "AI",
        type: "DOMAIN-SUFFIX",
        value: "chatgpt.com",
        policyGroup: "💬 Ai平台",
        mode: "PIN",
        enabled: true,
        priority: 0,
        remoteRulesetId: null,
      },
      {
        id: "owned-1",
        category: "AI",
        type: "DOMAIN-SUFFIX",
        value: "anthropic.com",
        policyGroup: "💬 Ai平台",
        mode: "FILTER",
        enabled: false,
        priority: 1,
        remoteRulesetId: "remote-1",
        note: "用户改过",
      },
    ];

    const deduped = dedupeRemoteRulesetRules({
      remoteRules,
      existingRules,
      upstreamRules: upstream,
      remoteRulesetId: "remote-1",
    });

    expect(deduped.skippedInternal).toBe(1);
    expect(deduped.skippedLocal.map(ruleIdentityKey)).toEqual(["DOMAIN-SUFFIX|chatgpt.com"]);
    expect(deduped.skippedUpstream.map(ruleIdentityKey)).toEqual(["DOMAIN-SUFFIX|claude.ai"]);
    expect(deduped.overrideRequired.map(ruleIdentityKey)).toEqual(["DOMAIN-SUFFIX|storage.googleapis.com"]);
    expect(deduped.toApply.map(ruleIdentityKey)).toEqual([
      "DOMAIN-SUFFIX|anthropic.com",
      "DOMAIN-SUFFIX|storage.googleapis.com",
    ]);
  });

  it("keeps owned remote rules eligible for re-sync updates", () => {
    const remoteRules = parseRulesetLines("DOMAIN-SUFFIX,anthropic.com", {
      policyGroup: "💬 Ai平台",
      category: "AI",
      remoteRulesetId: "remote-1",
    }).rules;

    const existingRules: ManagedRule[] = [
      {
        id: "owned-1",
        category: "AI",
        type: "DOMAIN-SUFFIX",
        value: "anthropic.com",
        policyGroup: "💬 Ai平台",
        mode: "FILTER",
        enabled: false,
        priority: 1,
        remoteRulesetId: "remote-1",
      },
    ];

    const deduped = dedupeRemoteRulesetRules({
      remoteRules,
      existingRules,
      upstreamRules: [],
      remoteRulesetId: "remote-1",
    });

    expect(deduped.skippedLocal).toEqual([]);
    expect(deduped.toApply).toHaveLength(1);
    expect(ruleIdentityKey(deduped.toApply[0])).toBe("DOMAIN-SUFFIX|anthropic.com");
  });
});
