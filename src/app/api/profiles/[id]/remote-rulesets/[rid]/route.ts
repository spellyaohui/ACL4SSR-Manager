import { NextResponse } from "next/server";

import { apiError, apiOk, parseJson, requireApiAuth } from "@/lib/api";
import { prisma } from "@/lib/db";
import { RemoteRulesetUpdateSchema } from "@/lib/schemas";

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string; rid: string }> },
) {
  const auth = await requireApiAuth(request);
  if (auth) return auth;
  const body = await parseJson(request, RemoteRulesetUpdateSchema);
  if (body instanceof NextResponse) return body;
  const { id, rid } = await context.params;

  const existing = await prisma.remoteRuleset.findFirst({
    where: { id: rid, profileId: id },
  });
  if (!existing) return apiError("NOT_FOUND", "Remote ruleset not found", 404);

  const remoteRuleset = await prisma.remoteRuleset.update({
    where: { id: rid },
    data: {
      name: body.name,
      url: body.url,
      policyGroup: body.policyGroup,
      category: body.category,
      enabled: body.enabled,
      syncIntervalHours: body.syncIntervalHours,
    },
  });
  return apiOk({ data: remoteRuleset });
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string; rid: string }> },
) {
  const auth = await requireApiAuth(request);
  if (auth) return auth;
  const { id, rid } = await context.params;

  const existing = await prisma.remoteRuleset.findFirst({
    where: { id: rid, profileId: id },
  });
  if (!existing) return apiError("NOT_FOUND", "Remote ruleset not found", 404);

  await prisma.$transaction([
    prisma.rule.updateMany({
      where: { remoteRulesetId: rid, deletedAt: null },
      data: { deletedAt: new Date() },
    }),
    prisma.remoteRuleset.delete({ where: { id: rid } }),
  ]);

  return apiOk({ ok: true });
}
