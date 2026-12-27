import { isIP } from "node:net";

import {
  type ClashRuleType,
  type ExpandedUpstreamRule,
  type ManagedRule,
  type ParsedRuleImport,
  type RemoteRulesetDedupeResult,
  type RuleDiagnosis,
  type RuleIdentity,
  type RuleMode,
  RULE_TYPES,
  type SourceInput,
  supportsNoResolve,
  type UpstreamRule,
  type UpstreamRulesetRef,
} from "./types";

const RULE_TYPE_SET = new Set<string>(RULE_TYPES);

const PRISMA_TO_CLASH_TYPE: Record<string, ClashRuleType> = {
  DOMAIN: "DOMAIN",
  DOMAIN_SUFFIX: "DOMAIN-SUFFIX",
  DOMAIN_KEYWORD: "DOMAIN-KEYWORD",
  IP_CIDR: "IP-CIDR",
  IP_CIDR6: "IP-CIDR6",
  PROCESS_NAME: "PROCESS-NAME",
  GEOIP: "GEOIP",
  FINAL: "FINAL",
  MATCH: "MATCH",
};

const CLASH_TO_PRISMA_TYPE: Record<ClashRuleType, string> = {
  DOMAIN: "DOMAIN",
  "DOMAIN-SUFFIX": "DOMAIN_SUFFIX",
  "DOMAIN-KEYWORD": "DOMAIN_KEYWORD",
  "IP-CIDR": "IP_CIDR",
  "IP-CIDR6": "IP_CIDR6",
  "PROCESS-NAME": "PROCESS_NAME",
  GEOIP: "GEOIP",
  FINAL: "FINAL",
  MATCH: "MATCH",
};

export function toClashType(type: string): ClashRuleType {
  const normalized = type.trim().toUpperCase().replaceAll("_", "-");
  if (RULE_TYPE_SET.has(normalized)) {
    return normalized as ClashRuleType;
  }
  const fromPrisma = PRISMA_TO_CLASH_TYPE[type.trim().toUpperCase()];
  if (fromPrisma) {
    return fromPrisma;
  }
  throw new Error(`Unsupported rule type: ${type}`);
}

export function toPrismaRuleType(type: ClashRuleType): string {
  return CLASH_TO_PRISMA_TYPE[type];
}

export function normalizeRuleValue(value: string): string {
  return value.trim().toLowerCase();
}

export function ruleIdentityKey(rule: RuleIdentity): string {
  return `${rule.type}|${normalizeRuleValue(rule.value)}${rule.noResolve ? "|no-resolve" : ""}`;
}

function parseRuleFields(line: string, remoteGroup?: string) {
  const parts = line.split(",").map(part => part.trim());
  const type = toClashType(parts[0]);
  const terminal = type === "FINAL" || type === "MATCH";
  if (terminal && remoteGroup !== undefined) throw new Error(`${type} 不支持远程同步`);
  const value = terminal ? "" : parts[1];
  if (!terminal && (!value || /^no-resolve$/i.test(value))) throw new Error("缺少规则值");
  if (remoteGroup !== undefined && (type === "IP-CIDR" || type === "IP-CIDR6")) {
    const cidr = /^([^/%]+)\/(0|[1-9]\d{0,2})$/.exec(value);
    const ipv4 = type === "IP-CIDR";
    if (!cidr || isIP(cidr[1]) !== (ipv4 ? 4 : 6) || Number(cidr[2]) > (ipv4 ? 32 : 128)) {
      throw new Error(`${type} 地址或前缀长度不合法`);
    }
  }
  const groupIndex = terminal ? 1 : 2;
  const policyGroup = remoteGroup ?? parts[groupIndex];
  if (!policyGroup || /^no-resolve$/i.test(policyGroup)) throw new Error("缺少策略组");
  const flags = parts.slice(groupIndex + (remoteGroup === undefined ? 1 : 0));
  if (flags.length && (flags.length !== 1 || !/^no-resolve$/i.test(flags[0]) || !supportsNoResolve(type))) {
    throw new Error(`${type} 不支持参数 ${flags.join(",")}`);
  }
  return { type, value, policyGroup, noResolve: flags.length === 1 };
}

/** 解析无策略组的 ruleset 行（如 anthropic.list），并补上目标策略组 */
export function parseRulesetLines(
  text: string,
  options: {
    policyGroup: string;
    category?: string;
    mode?: RuleMode;
    note?: string | null;
    remoteRulesetId?: string | null;
  },
): ParsedRuleImport {
  const category = options.category ?? "AI";
  const mode = options.mode ?? "PIN";
  const rules: ManagedRule[] = [];
  const errors: ParsedRuleImport["errors"] = [];

  text.split(/\r?\n/).forEach((rawLine, index) => {
    const line = rawLine.trim().replace(/^-\s*/, "");
    if (!line || line.startsWith("#") || line.startsWith(";") || line === "payload:") {
      return;
    }

    try {
      rules.push({
        ...parseRuleFields(line, options.policyGroup),
        category,
        mode,
        enabled: true,
        priority: rules.length,
        note: options.note ?? null,
        remoteRulesetId: options.remoteRulesetId ?? null,
      });
    } catch (error) {
      errors.push({
        line: index + 1,
        text: rawLine,
        message: error instanceof Error ? error.message : "Invalid rule type",
      });
    }
  });

  return { rules, errors };
}

/**
 * 三层去重：
 * 1. 远程内部同 type+value 只留一条
 * 2. 与本地同策略组生效规则（排除本远程源）重复则跳过
 * 3. 上游已同策略覆盖则跳过；异组冲突仍导入
 */
export function dedupeRemoteRulesetRules(options: {
  remoteRules: ManagedRule[];
  existingRules: ManagedRule[];
  upstreamRules: ExpandedUpstreamRule[];
  remoteRulesetId?: string | null;
}): RemoteRulesetDedupeResult {
  const { remoteRules, existingRules, upstreamRules, remoteRulesetId } = options;

  let skippedInternal = 0;
  const uniqueRemote: ManagedRule[] = [];
  const seenRemote = new Set<string>();
  for (const rule of remoteRules) {
    const key = ruleIdentityKey(rule);
    if (seenRemote.has(key)) {
      skippedInternal += 1;
      continue;
    }
    seenRemote.add(key);
    uniqueRemote.push(rule);
  }

  const localKey = (rule: ManagedRule) => JSON.stringify([rule.policyGroup, ruleIdentityKey(rule)]);
  const localKeys = new Set(
    existingRules
      .filter(rule => rule.enabled && rule.mode !== "DIAGNOSE"
        && (!remoteRulesetId || rule.remoteRulesetId !== remoteRulesetId))
      .map(localKey),
  );

  const skippedLocal: ManagedRule[] = [];
  const skippedUpstream: ManagedRule[] = [];
  const overrideRequired: ManagedRule[] = [];
  const toApply: ManagedRule[] = [];

  const diagnose = createRuleDiagnoser(upstreamRules);
  for (const rule of uniqueRemote) {
    if (localKeys.has(localKey(rule))) {
      skippedLocal.push(rule);
      continue;
    }

    const diagnosis = diagnose(rule);
    if (diagnosis.status === "SAME_GROUP") {
      skippedUpstream.push(rule);
      continue;
    }

    if (diagnosis.status === "OVERRIDE_REQUIRED") {
      overrideRequired.push(rule);
    }

    toApply.push(rule);
  }

  return {
    toApply,
    skippedInternal,
    skippedLocal,
    skippedUpstream,
    overrideRequired,
  };
}

export function parseManagedRuleLine(
  line: string,
  category: string,
  defaults?: Partial<ManagedRule>,
): ManagedRule {
  return {
    ...parseRuleFields(line.trim().replace(/^-+\s*/, "")),
    category,
    mode: defaults?.mode ?? "PIN",
    enabled: defaults?.enabled ?? true,
    priority: defaults?.priority ?? 0,
    note: defaults?.note ?? null,
  };
}

export function importRulesFromText(
  text: string,
  defaults?: Partial<ManagedRule>,
): ParsedRuleImport {
  let category = defaults?.category ?? "General";
  const rules: ManagedRule[] = [];
  const errors: ParsedRuleImport["errors"] = [];

  text.split(/\r?\n/).forEach((rawLine, index) => {
    const line = rawLine.trim();
    if (!line) return;
    if (line.startsWith("#") || line.startsWith(";")) {
      const nextCategory = line.replace(/^[#;]+\s*/, "").trim();
      if (nextCategory) category = nextCategory;
      return;
    }
    try {
      rules.push(parseManagedRuleLine(line, category, defaults));
    } catch (error) {
      errors.push({
        line: index + 1,
        text: rawLine,
        message: error instanceof Error ? error.message : "Invalid rule",
      });
    }
  });

  return { rules, errors };
}

export function formatInlineRuleset(rule: ManagedRule): string {
  if (rule.type === "FINAL" || rule.type === "MATCH") {
    return `ruleset=${rule.policyGroup},[]${rule.type}`;
  }
  return `ruleset=${rule.policyGroup},[]${rule.type},${rule.value}${rule.noResolve ? ",no-resolve" : ""}`;
}

export function parseUpstreamRuleLine(line: string): UpstreamRule | null {
  const trimmed = line.trim().replace(/^-\s*/, "");
  if (!trimmed || trimmed.startsWith("#") || trimmed === "payload:") {
    return null;
  }
  const parts = trimmed.split(",").map((part) => part.trim());
  let type: ClashRuleType;
  try {
    type = toClashType(parts[0]);
  } catch {
    return null;
  }
  if (type === "FINAL" || type === "MATCH") {
    return { type, value: "", raw: trimmed };
  }
  if (!parts[1]) return null;
  const noResolve = supportsNoResolve(type) && parts.some(part => /^no-resolve$/i.test(part));
  return { type, value: parts[1], raw: trimmed, noResolve };
}

export function parseRulesetRefs(configText: string): UpstreamRulesetRef[] {
  let index = 0;
  return configText
    .split(/\r?\n/)
    .map((raw) => raw.trim())
    .filter((line) => line.startsWith("ruleset="))
    .map((line) => {
      index += 1;
      const body = line.slice("ruleset=".length);
      const comma = body.indexOf(",");
      return {
        index,
        group: comma >= 0 ? body.slice(0, comma) : "",
        source: comma >= 0 ? body.slice(comma + 1) : "",
        raw: line,
      };
    })
    .filter((ref) => ref.group && ref.source);
}

export function ruleCovers(managed: ManagedRule, upstream: UpstreamRule): boolean {
  const managedValue = normalizeRuleValue(managed.value);
  const upstreamValue = normalizeRuleValue(upstream.value);

  if (managed.type === "DOMAIN-KEYWORD") {
    return upstream.type.startsWith("DOMAIN") && upstreamValue.includes(managedValue);
  }

  if (managed.type === "DOMAIN-SUFFIX") {
    return (
      (upstream.type === "DOMAIN" || upstream.type === "DOMAIN-SUFFIX") &&
      (upstreamValue === managedValue || upstreamValue.endsWith(`.${managedValue}`))
    );
  }

  if (managed.type === "DOMAIN") {
    return upstream.type === "DOMAIN" && upstreamValue === managedValue;
  }

  if (managed.type === "FINAL" || managed.type === "MATCH") {
    return upstream.type === "FINAL" || upstream.type === "MATCH";
  }

  return managed.type === upstream.type && upstreamValue === managedValue
    && !!managed.noResolve === !!upstream.noResolve;
}

function* domainSuffixes(value: string) {
  for (let start = 0; start < value.length;) {
    yield value.slice(start);
    const dot = value.indexOf(".", start);
    if (dot === -1) break;
    start = dot + 1;
  }
}

// 按规则集顺序稳定排序一次，同一文件内仍以行号先后为准。
export function createRuleDiagnoser(expandedRules: ExpandedUpstreamRule[]) {
  const ordered = [...expandedRules].sort((a, b) => a.index - b.index);
  const values = ordered.map(rule => normalizeRuleValue(rule.value));
  const first = new Map<string, number>();
  const children = new Map<string, number[]>();
  const keywords: number[] = [];
  const domains: number[] = [];
  const beforeDomain: number[] = [];
  const beforeProcess: number[] = [];
  const beforeIPv4: number[] = [];
  const beforeIPv6: number[] = [];
  // 任意目标策略组只需查首条和首条不同组的候选规则。
  function remember(indices: number[], i: number) {
    if (!indices.length || (indices.length === 1 && ordered[indices[0]].group !== ordered[i].group)) indices.push(i);
  }
  ordered.forEach((rule, i) => {
    const type = rule.type === "FINAL" ? "MATCH" : rule.type;
    const value = values[i];
    const key = `${type}|${value}`;
    // 同一连接可同时匹配域名、进程和 IP。仅排除已单独处理或确定互斥的类型。
    if (!type.startsWith("DOMAIN")) remember(beforeDomain, i);
    if (type !== "PROCESS-NAME") remember(beforeProcess, i);
    if (type !== "IP-CIDR6") remember(beforeIPv4, i);
    if (type !== "IP-CIDR") remember(beforeIPv6, i);
    if (first.has(key)) return;
    first.set(key, i);
    if (type === "DOMAIN-KEYWORD") keywords.push(i);
    if (type !== "DOMAIN" && type !== "DOMAIN-SUFFIX") return;
    domains.push(i);
    for (const suffix of domainSuffixes(value)) {
      if (type === "DOMAIN-SUFFIX" && suffix === value) continue;
      const subset = children.get(suffix);
      if (!subset) children.set(suffix, [i]);
      else remember(subset, i);
    }
  });

  return (rule: ManagedRule): RuleDiagnosis => {
    const type = rule.type === "FINAL" ? "MATCH" : rule.type;
    const value = normalizeRuleValue(rule.value);
    let match = first.get(`${type}|${value}`) ?? Infinity;
    if (type === "DOMAIN" || type === "DOMAIN-SUFFIX") {
      for (const suffix of domainSuffixes(value)) {
        match = Math.min(match, first.get(`DOMAIN-SUFFIX|${suffix}`) ?? Infinity);
      }
    }
    let uncertain = false;
    if (type.startsWith("DOMAIN")) {
      for (const i of keywords) {
        if (i >= match) break;
        if (value.includes(values[i])) {
          match = i;
          break;
        }
        // 其它关键词仍有可能命中部分子域，不能据后面的同组规则去重。
        if (type !== "DOMAIN" && ordered[i].group !== rule.policyGroup) uncertain = true;
      }
    }
    const conflicts = (i: number) => i < match && ordered[i].group !== rule.policyGroup;
    if (type.startsWith("DOMAIN") && beforeDomain.some(conflicts)) uncertain = true;
    if (type === "PROCESS-NAME" && beforeProcess.some(conflicts)) uncertain = true;
    if ((type === "IP-CIDR" || type === "GEOIP" || type === "MATCH") && beforeIPv4.some(conflicts)) uncertain = true;
    if ((type === "IP-CIDR6" || type === "GEOIP" || type === "MATCH") && beforeIPv6.some(conflicts)) uncertain = true;
    if (type === "DOMAIN-SUFFIX") {
      match = children.get(value)?.find(conflicts) ?? match;
    } else if (type === "DOMAIN-KEYWORD") {
      for (const i of domains) {
        if (i >= match) break;
        if (!conflicts(i)) continue;
        if (values[i].includes(value)) {
          match = i;
          break;
        }
        if (ordered[i].type === "DOMAIN-SUFFIX") uncertain = true;
      }
    }
    const firstMatch = ordered[match];
    if (firstMatch && firstMatch.group !== rule.policyGroup) {
      return { rule, status: "OVERRIDE_REQUIRED", firstMatch, recommendation: "PIN" };
    }
    if (!firstMatch || uncertain || !!firstMatch.noResolve !== !!rule.noResolve) {
      return { rule, status: "NO_UPSTREAM_MATCH", recommendation: "PIN" };
    }
    return { rule, status: "SAME_GROUP", firstMatch, recommendation: "DIAGNOSE" };
  };
}

export function diagnoseRule(rule: ManagedRule, expandedRules: ExpandedUpstreamRule[]): RuleDiagnosis {
  return createRuleDiagnoser(expandedRules)(rule);
}

export function filterRulesetContent(content: string, filters: ManagedRule[]): string {
  const activeFilters = filters.filter((rule) => rule.enabled && rule.mode === "FILTER");
  if (!activeFilters.length) return content;

  return content
    .split(/\r?\n/)
    .filter((line) => {
      const parsed = parseUpstreamRuleLine(line);
      if (!parsed) return true;
      return !activeFilters.some((rule) => ruleCovers(rule, parsed));
    })
    .join("\n");
}

export function expandRulesetContent(
  ref: UpstreamRulesetRef,
  content: string,
): ExpandedUpstreamRule[] {
  return content
    .split(/\r?\n/)
    .map(parseUpstreamRuleLine)
    .filter((rule): rule is UpstreamRule => Boolean(rule))
    .map((rule) => ({
      ...rule,
      index: ref.index,
      group: ref.group,
      source: ref.source,
    }));
}

export function buildSourcePayload(sources: SourceInput[]): {
  raw: string;
  encoded: string;
  items: string[];
} {
  const items = sources
    .filter((source) => source.enabled)
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .flatMap((source) => {
      const values =
        source.type === "BULK"
          ? source.value
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter((line) => line && !line.startsWith("#"))
          : [source.value.trim()].filter(Boolean);

      return values.map((value) => (source.tag ? `tag:${source.tag},${value}` : value));
    });
  const raw = items.join("|");
  return { raw, encoded: encodeURIComponent(raw), items };
}
