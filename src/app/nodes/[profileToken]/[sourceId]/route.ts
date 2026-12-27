import { prisma } from "@/lib/db";

export async function GET(_request: Request, context: { params: Promise<{ profileToken: string; sourceId: string }> }) {
  const { profileToken, sourceId } = await context.params;
  const source = await prisma.profileSource.findFirst({
    where: { id: sourceId, enabled: true, type: "SUBSCRIPTION", profile: { token: profileToken, deletedAt: null } },
    select: { nodeCache: true },
  });
  return new Response(source?.nodeCache ?? null, { status: source?.nodeCache ? 200 : 404, headers: { "Cache-Control": "no-store" } });
}
