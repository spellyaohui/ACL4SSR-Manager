import { apiError } from "@/lib/api";
import { getProfileSubscriptionUserInfoHeader } from "@/lib/source-metadata";
import { convertSubscription } from "@/lib/subscription";
import { buildSubconverterRequest, getProfileByToken } from "@/lib/upstream";

export async function GET(request: Request, context: { params: Promise<{ profileToken: string }> }) {
  const { profileToken } = await context.params;
  try {
    const profile = await getProfileByToken(profileToken);
    const url = new URL(request.url);
    const built = await buildSubconverterRequest(profile, url, true);
    const result = await convertSubscription(profile, url, built);
    const headers = new Headers({
      "Content-Type": result.clash ? "text/yaml; charset=utf-8" : "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
    });
    const usage = await getProfileSubscriptionUserInfoHeader(profile.id);
    if (usage) headers.set("Subscription-Userinfo", usage);
    if (result.stale) headers.set("X-Subscription-Cache", "stale");
    return new Response(result.body, { headers });
  } catch (error) {
    return apiError("UPSTREAM_ERROR", error instanceof Error ? error.message : "订阅生成失败", 502);
  }
}
