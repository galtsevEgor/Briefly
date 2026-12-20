import { groqQuota } from "../../../server/groq";

export async function GET() {
  // Read only cached counters. Opening a page never spends a model request.
  return Response.json(await groqQuota(), { headers: { "Cache-Control": "no-store" } });
}
