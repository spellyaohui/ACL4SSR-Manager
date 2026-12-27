import { NextResponse } from "next/server";

import { apiOk, parseJson, requireApiAuth } from "@/lib/api";
import { prisma } from "@/lib/db";
import { toPrismaMode, toPrismaRuleEnum } from "@/lib/prisma-mappers";
import { importRulesFromText } from "@/lib/rules/engine";
import { RuleImportSchema } from "@/lib/schemas";

export async function POST(request: Request) {
  const auth = await requireApiAuth(request);
  if (auth) return auth;
  const body = await parseJson(request, RuleImportSchema);
  if (body instanceof NextResponse) return body;

  const parsed = importRulesFromText(body.text, { mode: body.mode });
  const created = await prisma.$transaction(async tx => {
    const { _max } = await tx.rule.aggregate({
      where: { profileId: body.profileId, deletedAt: null },
      _max: { priority: true },
    });
    const start = (_max.priority ?? -1) + 1;
    return tx.rule.createManyAndReturn({
      data: parsed.rules.map((rule, index) => ({
        profileId: body.profileId,
        category: rule.category,
        type: toPrismaRuleEnum(rule.type),
        value: rule.value,
        noResolve: rule.noResolve,
        policyGroup: rule.policyGroup,
        mode: toPrismaMode(rule.mode),
        enabled: true,
        priority: start + index,
        note: rule.note ?? null,
      })),
    });
  });
  created.sort((a, b) => a.priority - b.priority);

  return apiOk({ data: created, errors: parsed.errors }, { status: 201 });
}
