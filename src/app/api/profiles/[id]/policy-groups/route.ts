import { apiError, apiOk, requireApiAuth } from "@/lib/api";
import { DEFAULT_POLICY_GROUPS } from "@/lib/constants";
import { prisma } from "@/lib/db";
import { parseRulesetRefs } from "@/lib/rules/engine";
import { getUpstreamConfig } from "@/lib/upstream";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const auth = await requireApiAuth(request);
  if (auth) return auth;
  const { id } = await context.params;

  const profile = await prisma.profile.findFirst({
    where: { id, deletedAt: null },
  });
  if (!profile) return apiError("NOT_FOUND", "Profile not found", 404);

  try {
    const config = await getUpstreamConfig(profile);
    const groups = [...new Set(parseRulesetRefs(config).map((ref) => ref.group).filter(Boolean))];
    const merged = [...new Set([...groups, ...DEFAULT_POLICY_GROUPS])];
    return apiOk({ data: merged });
  } catch (error) {
    return apiOk({
      data: DEFAULT_POLICY_GROUPS,
      warning: error instanceof Error ? error.message : "无法读取上游策略组，已回退默认列表",
    });
  }
}
