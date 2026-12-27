import { apiError, apiOk, requireApiAuth } from "@/lib/api";
import { prisma } from "@/lib/db";
import { refreshNodeCache } from "@/lib/node-cache";

export async function POST(request: Request, context: { params: Promise<{ id: string; sourceId: string }> }) {
  const auth = await requireApiAuth(request);
  if (auth) return auth;
  const { id, sourceId } = await context.params;
  const source = await prisma.profileSource.findFirst({ where: { id: sourceId, profileId: id, type: "SUBSCRIPTION",
    enabled: true, profile: { deletedAt: null } }, omit: { nodeCache: true },
    include: { profile: { select: { nodeExcludeRegex: true } } } });
  if (!source) return apiError("NOT_FOUND", "未找到启用的机场订阅", 404);
  try {
    await refreshNodeCache(source, source.profile.nodeExcludeRegex);
    return apiOk({ ok: true });
  } catch (error) {
    return apiError("UPSTREAM_ERROR", error instanceof Error ? error.message : "更新失败", 502);
  }
}
