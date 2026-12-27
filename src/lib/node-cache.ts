import { createHash, randomUUID } from "node:crypto";
import type { ProfileSource } from "@prisma/client";
import { dump, load } from "js-yaml";
import { prisma } from "./db";
import { env } from "./env";
import { parseSubscriptionUserInfo } from "./source-metadata";

const shared = globalThis as typeof globalThis & {
  nodeCandidates?: Map<string, string>;
  nodeRefreshes?: Map<string, Promise<void>>;
};
const candidates = shared.nodeCandidates ??= new Map<string, string>();
const refreshes = shared.nodeRefreshes ??= new Map<string, Promise<void>>();
export const callbackBase = (env.SUBCONVERTER_CALLBACK_URL || env.APP_BASE_URL).replace(/\/$/, "");
export const candidateBody = (key: string) => candidates.get(key);

export function clashProxies(body: string, requireRules = false) {
  const document = load(body) as { proxies?: unknown; rules?: unknown } | null;
  if (requireRules && (!Array.isArray(document?.rules) || !document.rules.length ||
    !document.rules.every(rule => typeof rule === "string" && rule.includes(",")))) {
    throw new Error("转换结果未包含有效的 Clash 规则");
  }
  if (!Array.isArray(document?.proxies)) throw new Error("订阅中没有节点列表");
  const proxies = document.proxies.filter((proxy) => proxy && typeof proxy.name === "string" &&
    typeof proxy.type === "string" && typeof proxy.server === "string" && proxy.server.trim() &&
    Number.isInteger(Number(proxy.port)) && Number(proxy.port) > 0 && Number(proxy.port) <= 65535);
  if (!proxies.length) throw new Error("订阅中没有有效节点");
  return proxies;
}

export function subscriptionPayload(text: string): string {
  const body = text.trim().replace(/^(?:(?:#|;|\/\/)[^\r\n]*(?:\r?\n|$)\s*)+/, "");
  // Keep converter-supported structured formats intact until validation.
  if (body.startsWith("{") || body.startsWith("[")) {
    if (/^\[Proxy\]/im.test(body)) return body;
    const data = JSON.parse(body);
    if (Array.isArray(data?.outbounds) || Array.isArray(data?.configs) || Array.isArray(data)) return body;
  }
  if (/^proxies\s*:/m.test(body) || body.startsWith("{")) {
    return dump({ proxies: clashProxies(body) });
  }
  const decoded = body.includes("://") ? body : Buffer.from(body, "base64").toString("utf8");
  const links = decoded.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith("#"));
  if (!links.length || !links.every(line => /^[a-z][\w+.-]*:\/\/[^\s#]+(?:#.*)?$/i.test(line))) {
    throw new Error("机场返回空订阅或无法识别的格式");
  }
  return Buffer.from(links.map(line => line.replace(/ /g, "%20")).join("\n")).toString("base64");
}

async function readBody(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("响应为空");
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > 16 * 1024 * 1024) {
      await reader.cancel();
      throw new Error("订阅超过 16 MiB");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

type CacheSource = Pick<ProfileSource, "id" | "value" | "manualUpdate" | "nodeCachedAt" | "nodeVersion">;
async function convertCandidates(url: URL) {
  const check = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(30000) });
  if (!check.ok) {
    await check.body?.cancel();
    throw new Error("节点转换失败");
  }
  return clashProxies(await readBody(check));
}

async function updateCache(source: CacheSource, exclude: string | null) {
  const where = { id: source.id, value: source.value, enabled: true, type: "SUBSCRIPTION" as const,
    manualUpdate: source.manualUpdate, nodeCachedAt: source.nodeCachedAt };
  const key = randomUUID();
  let message = "机场或转换器请求失败";
  try {
    const url = new URL(source.value.trim());
    if (!["http:", "https:"].includes(url.protocol)) throw new Error("无效机场网址");
    const response = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(15000),
      headers: { "User-Agent": "acl4ssr-rule-manager/0.1" } });
    if (!response.ok) {
      await response.body?.cancel();
      message = response.status === 403 ? "机场拒绝更新（HTTP 403），请检查网站的订阅更新开关" : `机场返回 HTTP ${response.status}`;
      throw new Error(message);
    }
    message = "机场返回空订阅或节点格式异常";
    const body = subscriptionPayload(await readBody(response));
    const structured = /^[{\[]/.test(body);
    const version = createHash("sha256").update(JSON.stringify(structured ? [body, exclude, "unfiltered"] : [body, exclude])).digest("hex");
    let snapshot = {};
    if (version !== source.nodeVersion) {
      candidates.set(key, body);
      const converter = new URL("/sub", env.SUBCONVERTER_URL);
      converter.search = new URLSearchParams({ target: "clash", list: "true", url: `${callbackBase}/node-candidates/${key}` }).toString();
      if (exclude) converter.searchParams.set("exclude", exclude);
      message = "转换校验失败或过滤后没有节点";
      const proxies = await convertCandidates(converter);
      if (proxies.every(p => /^(?:0\.0\.0\.0|127\.0\.0\.1|localhost|::1)$/i.test(p.server) ||
        /订阅(?:已)?(?:失效|过期)|套餐已到期|请开启订阅更新|流量已用完/i.test(p.name))) throw new Error(message);
      // 结构化订阅只存节点，保留被排除的节点以便日后放宽过滤，无需再次访问机场。
      let cacheBody = body;
      if (structured) {
        converter.searchParams.delete("exclude");
        cacheBody = dump({ proxies: exclude ? await convertCandidates(converter) : proxies });
      }
      snapshot = { nodeCache: cacheBody, nodeVersion: version, nodeCount: proxies.length };
    }
    const now = new Date();
    const userInfo = parseSubscriptionUserInfo(response.headers.get("subscription-userinfo"));
    const saved = await prisma.profileSource.updateMany({ where, data: { ...snapshot, nodeCachedAt: now,
      nodeAttemptAt: now, nodeError: null,
      ...(userInfo ? { lastCheckedAt: now, lastStatus: JSON.stringify({ ok: true, checkedAt: now, userInfo }) } : {}),
    } });
    if (!saved.count) {
      message = "获取期间订阅源已变更，请重新获取";
      throw new Error(message);
    }
  } catch {
    await prisma.profileSource.updateMany({ where, data: { nodeAttemptAt: new Date(), nodeError: message } });
    throw new Error(message);
  } finally {
    candidates.delete(key);
  }
}

export function refreshNodeCache(source: CacheSource, exclude: string | null) {
  const key = JSON.stringify([source.id, source.value, source.manualUpdate, exclude, source.nodeCachedAt]);
  const active = refreshes.get(key);
  if (active) return active;
  const task = updateCache(source, exclude).finally(() => refreshes.delete(key));
  refreshes.set(key, task);
  return task;
}

export async function refreshForSubscription(
  sources: (CacheSource & Pick<ProfileSource, "type" | "nodeAttemptAt">)[], exclude: string | null,
) {
  const now = Date.now();
  const coldStarts: Promise<void>[] = [];
  for (const source of sources) {
    if (source.type !== "SUBSCRIPTION" || source.manualUpdate) continue;
    if (source.nodeCachedAt && now - source.nodeCachedAt.getTime() < 60 * 60_000) continue;
    if (source.nodeAttemptAt && now - source.nodeAttemptAt.getTime() < 15 * 60_000) continue;
    // 已有快照可以直接用于本次转换，只等待还没有节点的源。
    const refresh = refreshNodeCache(source, exclude).catch(() => {});
    if (!source.nodeCachedAt) coldStarts.push(refresh);
  }
  await Promise.all(coldStarts);
  return coldStarts.length > 0;
}

export async function refreshDueSources() {
  const where = { type: "SUBSCRIPTION" as const, enabled: true,
    manualUpdate: false, profile: { deletedAt: null },
    OR: [{ nodeAttemptAt: null }, { nodeAttemptAt: { lt: new Date(Date.now() - 86400000) } }] };
  const due = await prisma.profileSource.findMany({ where, select: { id: true } });
  for (const { id } of due) {
    // 前面的机场可能耗时数十秒，开始前重新确认仍允许自动更新。
    const source = await prisma.profileSource.findFirst({ where: { ...where, id }, omit: { nodeCache: true },
      include: { profile: { select: { nodeExcludeRegex: true } } } });
    if (source) await refreshNodeCache(source, source.profile.nodeExcludeRegex).catch(() => {});
  }
}
