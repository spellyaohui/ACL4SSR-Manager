import { apiError, apiOk, requireApiAuth } from "@/lib/api";
import { prisma } from "@/lib/db";
import { syncRemoteRuleset } from "@/lib/remote-rulesets";

export async function POST(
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
  if (!existing.enabled) {
    return apiError("VALIDATION_ERROR", "远程规则集已停用，请先启用后再同步", 422);
  }

  try {
    const result = await syncRemoteRuleset(rid);
    return apiOk({ data: result });
  } catch (error) {
    const message = error instanceof Error ? error.message : "远程规则同步失败";
    return apiError("UPSTREAM_ERROR", message, 502);
  }
}
