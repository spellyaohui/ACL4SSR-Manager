import { NextResponse } from "next/server";

import { apiError, apiOk, parseJson, requireApiAuth } from "@/lib/api";
import {
  DEFAULT_CLAUDE_REMOTE_RULESET_URL,
  DEFAULT_REMOTE_RULESET_CATEGORY,
  DEFAULT_REMOTE_RULESET_POLICY_GROUP,
} from "@/lib/constants";
import { prisma } from "@/lib/db";
import { RemoteRulesetCreateSchema } from "@/lib/schemas";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const auth = await requireApiAuth(request);
  if (auth) return auth;
  const { id } = await context.params;

  const profile = await prisma.profile.findFirst({
    where: { id, deletedAt: null },
  });
  if (!profile) return apiError("NOT_FOUND", "Profile not found", 404);

  const remoteRulesets = await prisma.remoteRuleset.findMany({
    where: { profileId: id },
    orderBy: [{ createdAt: "asc" }],
  });
  return apiOk({
    data: remoteRulesets,
    defaults: {
      name: "Anthropic / Claude",
      url: DEFAULT_CLAUDE_REMOTE_RULESET_URL,
      policyGroup: DEFAULT_REMOTE_RULESET_POLICY_GROUP,
      category: DEFAULT_REMOTE_RULESET_CATEGORY,
    },
  });
}

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const auth = await requireApiAuth(request);
  if (auth) return auth;
  const body = await parseJson(request, RemoteRulesetCreateSchema);
  if (body instanceof NextResponse) return body;
  const { id } = await context.params;

  const profile = await prisma.profile.findFirst({
    where: { id, deletedAt: null },
  });
  if (!profile) return apiError("NOT_FOUND", "Profile not found", 404);

  const remoteRuleset = await prisma.remoteRuleset.create({
    data: {
      profileId: id,
      name: body.name,
      url: body.url,
      policyGroup: body.policyGroup,
      category: body.category,
      enabled: body.enabled,
      syncIntervalHours: body.syncIntervalHours,
    },
  });
  return apiOk({ data: remoteRuleset }, { status: 201 });
}
