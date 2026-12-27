import type { Prisma, RemoteRuleset } from "@prisma/client";

import { REMOTE_SYNC_HOURS } from "./constants";
import { prisma } from "./db";
import { toPrismaMode, toPrismaRuleEnum, ruleRecordToManaged } from "./prisma-mappers";
import {
  dedupeRemoteRulesetRules,
  parseRulesetLines,
  ruleIdentityKey,
} from "./rules/engine";
import { supportsNoResolve } from "./rules/types";
import { fetchTextWithTimeout, getExpandedUpstreamRules } from "./upstream";

export type RemoteRulesetSyncResult = {
  remoteRuleset: RemoteRuleset;
  created: number;
  updated: number;
  removed: number;
  skippedInternal: number;
  skippedLocal: number;
  skippedUpstream: number;
  overrideRequired: number;
  parseErrors: Array<{ line: number; text: string; message: string }>;
};

const shared = globalThis as typeof globalThis & { remoteSyncs?: Map<string, Promise<RemoteRulesetSyncResult>> };
const running = shared.remoteSyncs ??= new Map();

export function syncRemoteRuleset(id: string, expectedVersion?: Date) {
  const current = running.get(id);
  if (current) return current;
  const task = runSync(id, expectedVersion).finally(() => running.delete(id));
  running.set(id, task);
  return task;
}

export async function refreshDueRemoteRulesets() {
  const now = Date.now();
  const due = await prisma.remoteRuleset.findMany({
    where: { enabled: true, profile: { deletedAt: null }, OR: REMOTE_SYNC_HOURS.filter(h => h > 0).map(hours => ({
      syncIntervalHours: hours,
      OR: [{ lastSyncedAt: null }, { lastSyncedAt: { lte: new Date(now - hours * 3600000) } }],
    })) },
    select: { id: true, updatedAt: true },
  });
  for (const entry of due) {
    // A manual sync or schedule edit may have completed while earlier entries ran.
    await syncRemoteRuleset(entry.id, entry.updatedAt).catch(() => {});
  }
}

async function runSync(remoteRulesetId: string, expectedVersion?: Date): Promise<RemoteRulesetSyncResult> {
  const remoteRuleset = await prisma.remoteRuleset.findUnique({
    where: { id: remoteRulesetId, updatedAt: expectedVersion },
  });
  if (!remoteRuleset) {
    throw new Error("Remote ruleset not found");
  }

  if (!remoteRuleset.enabled) throw new Error("远程规则集已停用");
  try {
    return await applyRules(remoteRuleset);
  } catch (error) {
    const message = error instanceof Error ? error.message : "同步失败";
    await prisma.remoteRuleset.updateMany({
      where: { id: remoteRuleset.id, updatedAt: remoteRuleset.updatedAt },
      data: { lastSyncedAt: new Date(), lastStatus: `同步失败：${message}` },
    });
    throw error;
  }
}

async function applyRules(remoteRuleset: RemoteRuleset): Promise<RemoteRulesetSyncResult> {
  const profile = await prisma.profile.findFirst({
    where: { id: remoteRuleset.profileId, deletedAt: null },
  });
  if (!profile) {
    throw new Error("Profile not found");
  }

  const content = await fetchTextWithTimeout(remoteRuleset.url);
  const parsed = parseRulesetLines(content, {
    policyGroup: remoteRuleset.policyGroup,
    category: remoteRuleset.category,
    mode: "PIN",
    note: `远程同步: ${remoteRuleset.name}`,
    remoteRulesetId: remoteRuleset.id,
  });

  if (!parsed.rules.length || parsed.errors.length) {
    const error = parsed.errors[0];
    const reason = error ? `第 ${error.line} 行：${error.message}` : "远程列表为空";
    throw new Error(`${reason}，已保留原有规则`);
  }
  const upstreamRules = await getExpandedUpstreamRules(profile);

  let created = 0;
  let updated = 0;
  let removed = 0;

  const { updatedRemote, deduped } = await prisma.$transaction(async (tx) => {
    // 上游临时覆盖后恢复原记录，避免重建时丢失用户的停用状态、模式、备注和顺序。
    const all = await tx.rule.findMany({
      where: { profileId: profile.id, OR: [{ deletedAt: null }, { remoteRulesetId: remoteRuleset.id }] },
      orderBy: [{ deletedAt: "desc" }, { updatedAt: "asc" }],
    });
    const deduped = dedupeRemoteRulesetRules({
      remoteRules: parsed.rules,
      existingRules: all.filter(r => !r.deletedAt).map(ruleRecordToManaged),
      upstreamRules,
      remoteRulesetId: remoteRuleset.id,
    });
    const ownedRules = all.filter(rule => rule.remoteRulesetId === remoteRuleset.id);
    const ownedByKey = new Map(ownedRules.map(rule => [ruleIdentityKey(ruleRecordToManaged(rule)), rule]));
    const incomingKeys = new Set(deduped.toApply.map(ruleIdentityKey));
    const nextPriority = all.reduce((max, rule) => Math.max(max, rule.priority), -1) + 1;
    const additions: Prisma.RuleCreateManyInput[] = [];
    for (const rule of deduped.toApply) {
      let key = ruleIdentityKey(rule);
      // 远端仅切换 no-resolve 时仍保留原记录及用户设置，两个版本共存时分别匹配。
      if (!ownedByKey.has(key) && supportsNoResolve(rule.type)) {
        const previous = ruleIdentityKey({ ...rule, noResolve: !rule.noResolve });
        if (!incomingKeys.has(previous)) key = previous;
      }
      const existing = ownedByKey.get(key);
      if (existing) {
        ownedByKey.delete(key);
        // Keep unchanged rule timestamps so the router can reuse its last good subscription.
        if (!existing.deletedAt && existing.category === remoteRuleset.category && existing.policyGroup === remoteRuleset.policyGroup
          && existing.noResolve === rule.noResolve) continue;
        await tx.rule.update({
          where: { id: existing.id },
          data: {
            category: remoteRuleset.category,
            policyGroup: remoteRuleset.policyGroup,
            noResolve: rule.noResolve,
            // 保留用户改过的 mode / enabled / note
            deletedAt: null,
          },
        });
        updated += 1;
        continue;
      }

      additions.push({
        profileId: profile.id,
        remoteRulesetId: remoteRuleset.id,
        category: remoteRuleset.category,
        type: toPrismaRuleEnum(rule.type),
        value: rule.value,
        noResolve: rule.noResolve,
        policyGroup: remoteRuleset.policyGroup,
        mode: toPrismaMode(rule.mode),
        enabled: true,
        priority: nextPriority + additions.length,
        note: rule.note ?? `远程同步: ${remoteRuleset.name}`,
      });
    }
    if (additions.length) created = (await tx.rule.createMany({ data: additions })).count;

    const ids = [...ownedByKey.values()].filter(rule => !rule.deletedAt).map(rule => rule.id);
    if (ids.length) {
      const result = await tx.rule.updateMany({ where: { id: { in: ids } }, data: { deletedAt: new Date() } });
      removed = result.count;
    }

    const statusSummary = [
      `新增 ${created}`,
      `更新 ${updated}`,
      `移除 ${removed}`,
      `本地去重 ${deduped.skippedLocal.length}`,
      `上游同组去重 ${deduped.skippedUpstream.length}`,
      `异组冲突 ${deduped.overrideRequired.length}`,
      parsed.errors.length ? `解析错误 ${parsed.errors.length}` : null,
    ]
      .filter(Boolean)
      .join("，");

    const updatedRemote = await tx.remoteRuleset.update({
      where: { id: remoteRuleset.id, updatedAt: remoteRuleset.updatedAt, enabled: true, profile: { deletedAt: null } },
      data: {
        lastSyncedAt: new Date(),
        lastStatus: statusSummary,
      },
    });
    return { updatedRemote, deduped };
  });

  return {
    remoteRuleset: updatedRemote,
    created,
    updated,
    removed,
    skippedInternal: deduped.skippedInternal,
    skippedLocal: deduped.skippedLocal.length,
    skippedUpstream: deduped.skippedUpstream.length,
    overrideRequired: deduped.overrideRequired.length,
    parseErrors: parsed.errors,
  };
}
