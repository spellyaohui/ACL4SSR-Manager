import { candidateBody } from "@/lib/node-cache";

export async function GET(_request: Request, context: { params: Promise<{ key: string }> }) {
  const body = candidateBody((await context.params).key);
  return new Response(body ?? null, { status: body ? 200 : 404, headers: { "Cache-Control": "no-store" } });
}
