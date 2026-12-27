import { createHash } from "node:crypto";
import type { Profile } from "@prisma/client";
import { load } from "js-yaml";

import { prisma } from "./db";
import { clashProxies } from "./node-cache";
import type { ManagedRule } from "./rules/types";
import { buildSubconverterRequest, fetchTextWithTimeout, isEmptyNodeConverterOutput } from "./upstream";

type Conversion = Awaited<ReturnType<typeof buildSubconverterRequest>>;

export async function convertSubscription(profile: Profile, url: URL, built: Conversion) {
  if (!built.sourceItems.length) throw new Error("没有可用节点，请在订阅源页获取节点");
  const target = new URL(built.url).searchParams.get("target");
  const clash = target === "clash" || target === "clashr";
  const cacheable = clash && [...url.searchParams.keys()].every(k => k === "target");
  const signature = cacheable ? createHash("sha256").update(JSON.stringify([
    target, built.configVersion, built.sources.map(s => [s.id, s.type, s.value, s.tag, s.sortOrder]),
  ])).digest("hex") : null;
  const profileId = profile.id;
  let body: string;
  try {
    body = await fetchTextWithTimeout(built.url, 30000);
    if (isEmptyNodeConverterOutput(body)) throw new Error("转换器未返回节点");
    if (clash) clashProxies(body, cacheable);
  } catch {
    const saved = signature && await prisma.subscriptionSnapshot.findFirst({ where: { profileId, signature } });
    if (!saved) throw new Error(signature ? "转换失败，没有与当前设置匹配的成品缓存" : "订阅转换失败");
    return { body: saved.body, generatedAt: saved.generatedAt, clash, stale: true };
  }

  const generatedAt = new Date();
  if (signature) {
    const data = { signature, body, generatedAt };
    try {
      await prisma.subscriptionSnapshot.upsert({ where: { profileId }, create: { profileId, ...data }, update: data });
    } catch {
      console.warn("订阅已生成，但保存成品缓存失败");
    }
  }
  return { body, generatedAt, clash, stale: false };
}

// 转换器可能跳过或重写规则，仅按输出顺序归属一次，后续同名上游规则不重复标注。
export function describeClash(result: Awaited<ReturnType<typeof convertSubscription>>, managed: ManagedRule[]) {
  const doc = load(result.body) as { rules?: unknown; proxies?: unknown[] };
  if (!Array.isArray(doc.rules) || !doc.rules.every(r => typeof r === "string")) {
    throw new Error("转换结果未包含 Clash 规则");
  }
  const rules: string[] = doc.rules;
  const origins = rules.map(() => "上游规则");
  const positions = new Map<string, number[]>();
  const key = (line: string) => line.split(",").map(x => x.trim()).join(",").replace(/^FINAL,/, "MATCH,");
  for (let i = rules.length - 1; i >= 0; i--) {
    const identity = key(rules[i]);
    const matches = positions.get(identity) ?? [];
    matches.push(i);
    positions.set(identity, matches);
  }
  for (const rule of managed) {
    const terminal = rule.type === "MATCH" || rule.type === "FINAL";
    const parts = [rule.type, terminal ? "" : rule.value, rule.policyGroup, rule.noResolve ? "no-resolve" : ""];
    const index = positions.get(key(parts.filter(Boolean).join(",")))?.pop();
    if (index !== undefined) origins[index] = rule.remoteRulesetId ? "远程同步" : "本地自定义";
  }
  return {
    rules, origins, ruleCount: rules.length, nodeCount: doc.proxies?.length ?? 0,
    generatedAt: result.generatedAt?.toISOString() ?? "", stale: result.stale,
  };
}
