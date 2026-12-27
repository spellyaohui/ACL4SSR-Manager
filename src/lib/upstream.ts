import type { Profile } from "@prisma/client";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

import { callbackBase, refreshForSubscription } from "./node-cache";
import { env } from "./env";
import { prisma } from "./db";
import { ruleRecordToManaged } from "./prisma-mappers";
import {
  buildSourcePayload,
  expandRulesetContent,
  filterRulesetContent,
  formatInlineRuleset,
  parseRulesetRefs,
} from "./rules/engine";
import type { ExpandedUpstreamRule, ManagedRule, UpstreamRulesetRef } from "./rules/types";

const CACHE_TTL_MS = 1000 * 60 * 60 * 6;

export async function fetchTextWithTimeout(url: string, timeoutMs = 15000): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      cache: "no-store",
      signal: controller.signal,
      redirect: "follow",
      headers: { "User-Agent": "acl4ssr-rule-manager/0.1" },
    });
    if (!response.ok) {
      throw new Error(`上游请求失败（HTTP ${response.status}）`);
    }
    return await response.text();
  } finally {
    clearTimeout(timer);
  }
}

export async function getCachedText(url: string, ttlMs = CACHE_TTL_MS): Promise<string> {
  const cached = await prisma.upstreamCache.findUnique({ where: { url } });
  const now = Date.now();
  if (cached && now - cached.fetchedAt.getTime() < ttlMs) {
    return cached.content;
  }

  try {
    const content = await fetchTextWithTimeout(url);
    await prisma.upstreamCache.upsert({
      where: { url },
      create: { url, content, status: 200 },
      update: { content, status: 200, fetchedAt: new Date() },
    });
    return content;
  } catch (error) {
    if (cached) return cached.content;
    throw error;
  }
}

export async function getProfileByToken(token: string): Promise<Profile> {
  const profile = await prisma.profile.findFirst({
    where: { token, deletedAt: null },
  });
  if (!profile) {
    throw new Error("Profile not found");
  }
  return profile;
}

export async function getUpstreamConfig(profile: Pick<Profile, "upstreamConfigUrl">): Promise<string> {
  return getCachedText(profile.upstreamConfigUrl || env.ACL4SSR_BASE_CONFIG_URL);
}

export function makeRulesetSlug(ref: UpstreamRulesetRef): string {
  const name = ref.source.split("/").pop() || `ruleset-${ref.index}.list`;
  const safeName = name.replace(/[^a-zA-Z0-9._-]/g, "_");
  return `${String(ref.index).padStart(3, "0")}-${safeName}`;
}

export function parseRulesetSlug(slug: string): number {
  const match = slug.match(/^(\d+)-/);
  if (!match) throw new Error("Invalid ruleset name");
  return Number(match[1]);
}

export function makeCustomRulesetSlug(policyGroup: string): string {
  return `${Buffer.from(policyGroup, "utf8").toString("base64url")}.list`;
}

export function parseCustomRulesetSlug(slug: string): string {
  const normalized = slug.replace(/\.list$/, "");
  if (!normalized) throw new Error("Invalid custom ruleset name");
  return Buffer.from(normalized, "base64url").toString("utf8");
}

export async function getRulesForProfile(profileId: string): Promise<ManagedRule[]> {
  const rules = await prisma.rule.findMany({
    where: { profileId, deletedAt: null },
    orderBy: [{ priority: "asc" }, { createdAt: "asc" }, { id: "asc" }],
  });
  return rules.map(ruleRecordToManaged);
}

function isTerminal(rule: ManagedRule) {
  return rule.type === "FINAL" || rule.type === "MATCH";
}

export async function getOutputRules(profileId: string): Promise<ManagedRule[]> {
  const rules = await getRulesForProfile(profileId);
  const normal: ManagedRule[] = [];
  const terminal: ManagedRule[] = [];
  for (const rule of rules) {
    if (!rule.enabled || rule.mode === "DIAGNOSE") continue;
    (isTerminal(rule) ? terminal : normal).push(rule);
  }
  return normal.concat(terminal);
}

function customSegments(rules: ManagedRule[]) {
  const segments: { group: string; lines: string[] }[] = [];
  for (const rule of rules) {
    if (isTerminal(rule)) continue;
    // 只合并相邻同组规则，否则 A/B/A 会变为 A/A/B，改变首次命中。
    let segment = segments.at(-1);
    if (segment?.group !== rule.policyGroup) {
      segment = { group: rule.policyGroup, lines: [] };
      segments.push(segment);
    }
    segment.lines.push(`${rule.type},${rule.value}${rule.noResolve ? ",no-resolve" : ""}`);
  }
  return segments;
}

function versionOf(data: unknown) {
  return createHash("sha256").update(JSON.stringify(data)).digest("base64url");
}

export async function getExpandedUpstreamRules(profile: Profile): Promise<ExpandedUpstreamRule[]> {
  const config = await getUpstreamConfig(profile);
  const refs = parseRulesetRefs(config);
  const expanded: ExpandedUpstreamRule[] = [];
  for (const ref of refs) {
    const content = ref.source.startsWith("[]")
      ? ref.source.slice(2)
      : ref.source.startsWith("http")
        ? await getCachedText(ref.source)
        : "";
    if (content) {
      expanded.push(...expandRulesetContent(ref, content));
    }
  }
  return expanded;
}

export async function buildDynamicConfig(profile: Profile, publicBaseUrl: string): Promise<string> {
  const config = await getUpstreamConfig(profile);
  const rules = await getOutputRules(profile.id);
  const filters = rules.filter(rule => rule.mode === "FILTER").map(rule => [rule.type, rule.value, !!rule.noResolve]);
  const filterVersion = filters.length ? versionOf(filters) : null;
  const refs = parseRulesetRefs(config);
  const refByRaw = new Map(refs.map((ref) => [ref.raw, ref]));
  const customLines = [
    ...customSegments(rules).map(({ group, lines }, index) => (
      `ruleset=${group},${publicBaseUrl}/custom-rulesets/${profile.token}/${makeCustomRulesetSlug(group)}?part=${index}&v=${versionOf(lines)}`
    )),
    ...rules.filter(isTerminal).map(formatInlineRuleset),
  ];
  let inserted = false;

  const output = config.split(/\r?\n/).map((line) => {
    const trimmed = line.trim();
    if (profile.nodeExcludeRegex?.trim() && trimmed.startsWith("exclude_remarks=")) {
      return `exclude_remarks=${profile.nodeExcludeRegex.trim()}`;
    }
    const ref = refByRaw.get(trimmed);
    const outputLine = ref && filterVersion && ref.source.startsWith("http")
      ? `ruleset=${ref.group},${publicBaseUrl}/rulesets/${profile.token}/${makeRulesetSlug(ref)}?v=${versionOf([ref.source, filterVersion])}`
      : line;
    if (!inserted && trimmed.startsWith("ruleset=")) {
      inserted = true;
      return [...customLines, outputLine].join("\n");
    }
    return outputLine;
  });

  if (!inserted && customLines.length) {
    output.push(...customLines);
  }

  if (profile.nodeExcludeRegex?.trim() && !output.some((line) => line.trim().startsWith("exclude_remarks="))) {
    output.unshift(`exclude_remarks=${profile.nodeExcludeRegex.trim()}`);
  }

  return output.join("\n");
}

export async function getFilteredRuleset(profile: Profile, slug: string): Promise<string> {
  const config = await getUpstreamConfig(profile);
  const refs = parseRulesetRefs(config);
  const ref = refs.find((item) => item.index === parseRulesetSlug(slug));
  if (!ref || !ref.source.startsWith("http")) {
    throw new Error("Ruleset not found");
  }

  const content = await getCachedText(ref.source);
  const rules = await getRulesForProfile(profile.id);
  return filterRulesetContent(content, rules);
}

export async function getCustomRuleset(profile: Profile, slug: string, part: string | null = null): Promise<string> {
  const policyGroup = parseCustomRulesetSlug(slug);
  const segments = customSegments(await getOutputRules(profile.id));
  if (part === null) {
    return segments.filter(s => s.group === policyGroup).flatMap(s => s.lines).join("\n");
  }
  const segment = segments[Number(part)];
  if (!/^\d+$/.test(part) || segment?.group !== policyGroup) throw new Error("Ruleset segment not found");
  return segment.lines.join("\n");
}

export function applyProfileNodeFilters(
  params: URLSearchParams,
  profile: Pick<Profile, "nodeExcludeRegex">,
): URLSearchParams {
  const next = new URLSearchParams(params);
  const explicitExcludeRemarks = next.get("exclude_remarks")?.trim();
  if (!next.has("exclude") && explicitExcludeRemarks) {
    next.set("exclude", explicitExcludeRemarks);
  }
  if (profile.nodeExcludeRegex?.trim() && !next.has("exclude")) {
    next.set("exclude", profile.nodeExcludeRegex.trim());
  }
  return next;
}

export function managedNodeSourceUrl(publicBaseUrl: string, token: string): string {
  return `${publicBaseUrl.replace(/\/$/, "")}/nodes/${token}`;
}

export function isEmptyNodeConverterOutput(content: string): boolean {
  const trimmed = content.trim();
  return !trimmed || trimmed === "No nodes were found!";
}

export function decodeSubscriptionBody(content: string): string {
  const trimmed = content.trim();
  if (!trimmed) return trimmed;

  const firstLine = trimmed.split(/\r?\n/)[0]?.trim() ?? "";
  if (/^([a-z][a-z0-9+.-]*:|\/\/)/i.test(firstLine)) {
    return trimmed;
  }

  try {
    const decoded = Buffer.from(trimmed, "base64").toString("utf8");
    if (decoded.includes("://")) {
      return decoded;
    }
  } catch {
    // 非 base64 订阅原样返回
  }

  return trimmed;
}

export function isClashSubscriptionContent(content: string): boolean {
  const trimmed = content.trim();
  return /^port\s*:/m.test(trimmed) || /(^|\n)proxies\s*:/m.test(trimmed);
}

export function countNodeLinks(content: string): number {
  const decoded = decodeSubscriptionBody(content);
  return decoded.split(/\r?\n/).filter((line) => {
    const normalized = line.trim();
    return normalized && !normalized.startsWith("#") && /^[a-z][a-z0-9+.-]*:\/\//i.test(normalized);
  }).length;
}

function sourceCacheUrl(token: string, source: { id: string; nodeVersion: string | null }) {
  return `${managedNodeSourceUrl(callbackBase, token)}/${source.id}?v=${source.nodeVersion ?? 0}`;
}

export async function buildSubconverterRequest(
  profile: Profile, requestUrl: URL, refresh = false,
) {
  const query = { where: { profileId: profile.id, enabled: true }, omit: { nodeCache: true } as const,
    orderBy: [{ sortOrder: "asc" as const }, { createdAt: "asc" as const }] };
  let sources = await prisma.profileSource.findMany(query);
  if (refresh && await refreshForSubscription(sources, profile.nodeExcludeRegex)) {
    sources = await prisma.profileSource.findMany(query);
  }
  const inputs = sources.filter(s => s.type !== "SUBSCRIPTION" || s.nodeCachedAt || !refresh);
  const payload = buildSourcePayload(inputs.map(s => ({
    ...s, value: s.type === "SUBSCRIPTION"
      ? sourceCacheUrl(profile.token, s) : s.value,
  })));
  const params = applyProfileNodeFilters(requestUrl.searchParams, profile);
  params.set("target", params.get("target") || profile.defaultTarget || "clash");
  params.set("url", payload.raw);
  const rules = await getOutputRules(profile.id);
  const configVersion = versionOf([profile.updatedAt, rules.map(r => [r.type, r.value, r.policyGroup, r.mode, !!r.noResolve])]);
  params.set("config", `${callbackBase}/config/${profile.token}.ini?v=${configVersion}`);
  const url = new URL("/sub", env.SUBCONVERTER_URL);
  url.search = params.toString();
  return { url: url.toString(), sourceItems: payload.items, sources, configVersion, rules };
}

export async function fetchProfileNodeSource(profile: Profile): Promise<string> {
  const built = await buildSubconverterRequest(profile, new URL("http://localhost/?target=mixed"), true);
  if (!built.sourceItems.length) throw new Error("没有可用的节点缓存");
  const sources = await prisma.profileSource.findMany({
    where: { profileId: profile.id, enabled: true }, orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
  });
  const bodies = await Promise.all(sources.map(async source => {
    if (source.type !== "SUBSCRIPTION") return source.value;
    if (!source.nodeCache) return "";
    if (!isClashSubscriptionContent(source.nodeCache)) return decodeSubscriptionBody(source.nodeCache);
    const url = new URL(built.url);
    url.searchParams.set("url", sourceCacheUrl(profile.token, source));
    const converted = await fetchTextWithTimeout(url.toString(), 30000);
    if (!countNodeLinks(converted)) throw new Error("未生成可用节点");
    return decodeSubscriptionBody(converted);
  }));
  return bodies.filter(Boolean).join("\n");
}
