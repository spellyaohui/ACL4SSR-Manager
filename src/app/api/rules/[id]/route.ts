import { NextResponse } from "next/server";

import { apiError, apiOk, parseJson, requireApiAuth } from "@/lib/api";
import { prisma } from "@/lib/db";
import { toPrismaMode, toPrismaRuleEnum } from "@/lib/prisma-mappers";
import { toClashType } from "@/lib/rules/engine";
import { supportsNoResolve } from "@/lib/rules/types";
import { RuleUpdateSchema } from "@/lib/schemas";

export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  const auth = await requireApiAuth(request);
  if (auth) return auth;
  const body = await parseJson(request, RuleUpdateSchema);
  if (body instanceof NextResponse) return body;
  const { id } = await context.params;
  if (body.noResolve && !body.type) {
    const existing = await prisma.rule.findUnique({ where: { id }, select: { type: true } });
    if (!existing) return apiError("NOT_FOUND", "Rule not found", 404);
    if (!supportsNoResolve(toClashType(existing.type))) {
      return apiError("VALIDATION_ERROR", "当前规则类型不支持 no-resolve", 422);
    }
  }

  const rule = await prisma.rule.update({
    where: { id },
    data: {
      category: body.category,
      type: body.type ? toPrismaRuleEnum(body.type) : undefined,
      value: body.value,
      noResolve: body.type && !supportsNoResolve(body.type) ? false : body.noResolve,
      policyGroup: body.policyGroup,
      mode: body.mode ? toPrismaMode(body.mode) : undefined,
      enabled: body.enabled,
      priority: body.priority,
      note: body.note,
    },
  });
  return apiOk({ data: rule });
}

export async function DELETE(request: Request, context: { params: Promise<{ id: string }> }) {
  const auth = await requireApiAuth(request);
  if (auth) return auth;
  const { id } = await context.params;
  await prisma.rule.update({
    where: { id },
    data: { deletedAt: new Date(), enabled: false },
  });
  return apiOk({ ok: true });
}
