import { NextResponse } from "next/server";

import { apiError, apiOk, parseJson, requireApiAuth } from "@/lib/api";
import { prisma } from "@/lib/db";
import { SourceUpdateSchema } from "@/lib/schemas";

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string; sourceId: string }> },
) {
  const auth = await requireApiAuth(request);
  if (auth) return auth;
  const body = await parseJson(request, SourceUpdateSchema);
  if (body instanceof NextResponse) return body;
  const { id, sourceId } = await context.params;

  const source = await prisma.$transaction(async tx => {
    const where = { id: sourceId, profileId: id };
    const old = await tx.profileSource.findFirst({ where, select: { value: true, type: true } });
    if (!old) return null;
    const changed = (body.value !== undefined && body.value !== old.value) || (body.type && body.type !== old.type);
    if (old.type === "SUBSCRIPTION" && body.type && body.type !== old.type) {
      await tx.profile.updateMany({ where: { id, subscriptionInfoSourceId: sourceId }, data: { subscriptionInfoSourceId: null } });
    }
    return tx.profileSource.update({ where, omit: { nodeCache: true }, data: { ...body,
      ...(changed ? { nodeCache: null, nodeVersion: null, nodeCount: 0, nodeError: null, nodeAttemptAt: null,
        nodeCachedAt: null, lastStatus: null, lastCheckedAt: null } : {}),
    } });
  });
  if (!source) return apiError("NOT_FOUND", "订阅源不存在", 404);
  return apiOk({ data: source });
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string; sourceId: string }> },
) {
  const auth = await requireApiAuth(request);
  if (auth) return auth;
  const { id, sourceId } = await context.params;
  const [, removed] = await prisma.$transaction([
    prisma.profile.updateMany({ where: { id, subscriptionInfoSourceId: sourceId }, data: { subscriptionInfoSourceId: null } }),
    prisma.profileSource.deleteMany({ where: { id: sourceId, profileId: id } }),
  ]);
  if (!removed.count) return apiError("NOT_FOUND", "订阅源不存在", 404);
  return apiOk({ ok: true });
}
