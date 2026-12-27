import type { ProfileSource } from "@prisma/client";

import { prisma } from "./db";

const METADATA_TTL_MS = 1000 * 60 * 10;

export type SubscriptionUserInfo = {
  upload: number;
  download: number;
  total: number;
  expire: number | null;
};

export type SourceStatus = {
  ok: boolean;
  checkedAt: string;
  userInfo?: SubscriptionUserInfo;
  message?: string;
};

export function parseSubscriptionUserInfo(header: string | null): SubscriptionUserInfo | null {
  if (!header) return null;
  const parts = new Map(
    header
      .split(";")
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const [key, ...valueParts] = part.split("=");
        return [key.trim().toLowerCase(), valueParts.join("=").trim()] as const;
      }),
  );
  const upload = Number(parts.get("upload"));
  const download = Number(parts.get("download"));
  const total = Number(parts.get("total"));
  const expireRaw = parts.get("expire");
  const expire = expireRaw ? Number(expireRaw) : null;

  if (!Number.isFinite(upload) || !Number.isFinite(download) || !Number.isFinite(total)) {
    return null;
  }
  return {
    upload,
    download,
    total,
    expire: expire !== null && Number.isFinite(expire) ? expire : null,
  };
}

function parseStoredSourceStatus(value: string | null): SourceStatus | null {
  if (!value) return null;
  try {
    return JSON.parse(value) as SourceStatus;
  } catch {
    return null;
  }
}

export function buildSubscriptionUserInfoHeader(sources: Pick<ProfileSource, "lastStatus">[]): string | null {
  const infos = sources
    .map((source) => parseStoredSourceStatus(source.lastStatus)?.userInfo)
    .filter((info): info is SubscriptionUserInfo => Boolean(info));

  if (!infos.length) return null;

  const upload = infos.reduce((sum, info) => sum + info.upload, 0);
  const download = infos.reduce((sum, info) => sum + info.download, 0);
  const total = infos.reduce((sum, info) => sum + info.total, 0);
  const expires = infos
    .map((info) => info.expire)
    .filter((expire): expire is number => typeof expire === "number" && Number.isFinite(expire));
  const expire = expires.length ? Math.min(...expires) : null;

  return [
    `upload=${Math.max(0, Math.trunc(upload))}`,
    `download=${Math.max(0, Math.trunc(download))}`,
    `total=${Math.max(0, Math.trunc(total))}`,
    expire === null ? null : `expire=${Math.trunc(expire)}`,
  ].filter(Boolean).join("; ");
}

function shouldRefreshSource(source: Omit<ProfileSource, "nodeCache">, force: boolean): boolean {
  if (source.manualUpdate || source.type !== "SUBSCRIPTION" || !source.enabled) return false;
  if (!/^https?:\/\//i.test(source.value.trim())) return false;
  if (force || !source.lastCheckedAt) return true;
  return Date.now() - source.lastCheckedAt.getTime() > METADATA_TTL_MS;
}

async function fetchSubscriptionStatus(source: Omit<ProfileSource, "nodeCache">): Promise<SourceStatus> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7000);
  try {
    const response = await fetch(source.value.trim(), {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: {
        "User-Agent": "acl4ssr-rule-manager/0.1",
        "Range": "bytes=0-0",
      },
    });
    const userInfo = parseSubscriptionUserInfo(response.headers.get("subscription-userinfo"));
    return {
      ok: response.ok,
      checkedAt: new Date().toISOString(),
      userInfo: userInfo ?? undefined,
      message: userInfo ? undefined : `未发现 subscription-userinfo 响应头，HTTP ${response.status}`,
    };
  } catch (error) {
    return {
      ok: false,
      checkedAt: new Date().toISOString(),
      message: error instanceof Error ? error.message : "订阅源元信息读取失败",
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function refreshSourceMetadata(sources: Omit<ProfileSource, "nodeCache">[], force = false): Promise<void> {
  const targets = sources.filter((source) => shouldRefreshSource(source, force));
  await Promise.all(targets.map(async (source) => {
    const status = await fetchSubscriptionStatus(source);
    const previous = parseStoredSourceStatus(source.lastStatus)?.userInfo;
    if (!status.userInfo && previous) status.userInfo = previous;
    await prisma.profileSource.updateMany({
      where: { id: source.id, value: source.value, manualUpdate: false, lastCheckedAt: source.lastCheckedAt },
      data: {
        lastStatus: JSON.stringify(status),
        lastCheckedAt: new Date(status.checkedAt),
      },
    });
  }));
}

export async function getProfileSubscriptionUserInfoHeader(profileId: string): Promise<string | null> {
  const profile = await prisma.profile.findUnique({
    where: { id: profileId },
    select: { subscriptionInfoSourceId: true },
  });
  const refreshedSources = await prisma.profileSource.findMany({
    select: { lastStatus: true },
    where: {
      profileId,
      type: "SUBSCRIPTION",
      enabled: true,
      ...(profile?.subscriptionInfoSourceId ? { id: profile.subscriptionInfoSourceId } : {}),
    },
  });

  return buildSubscriptionUserInfoHeader(refreshedSources);
}
