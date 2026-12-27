import { apiError, apiOk, requireApiAuth } from "@/lib/api";
import { prisma } from "@/lib/db";
import { publicBaseUrl } from "@/lib/routes";
import { convertSubscription, describeClash } from "@/lib/subscription";
import { buildDynamicConfig, buildSubconverterRequest } from "@/lib/upstream";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const auth = await requireApiAuth(request);
  if (auth) return auth;
  const { id } = await context.params;
  const profile = await prisma.profile.findFirst({ where: { id, deletedAt: null } });
  if (!profile) return apiError("NOT_FOUND", "Profile not found", 404);

  const baseUrl = publicBaseUrl(request);
  const subscriptionUrl = `${baseUrl}/sub/${profile.token}?target=${encodeURIComponent(profile.defaultTarget)}`;
  const clashUrl = new URL(subscriptionUrl);
  clashUrl.searchParams.set("target", "clash");
  let config = "";
  let subconverterUrl = "";
  let sourceItems: string[] = [];
  let final: ReturnType<typeof describeClash> | null = null;
  let previewError: string | undefined;
  try {
    const built = await buildSubconverterRequest(profile, clashUrl, true);
    sourceItems = built.sourceItems;
    subconverterUrl = built.url;
    const result = await convertSubscription(profile, clashUrl, built);
    final = describeClash(result, built.rules);
  } catch (error) {
    previewError = error instanceof Error ? error.message : "Clash 预览失败";
  }
  try {
    config = await buildDynamicConfig(profile, baseUrl);
  } catch {
    previewError ??= "动态配置读取失败";
  }
  const rulePreview = final?.rules.slice(0, 100) ?? [];
  return apiOk({ data: { config, subscriptionUrl, subconverterUrl, sourceItems, rulePreview, final, previewError } });
}
