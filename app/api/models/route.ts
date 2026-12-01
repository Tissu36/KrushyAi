import { MODEL_CATALOG, getConfiguredModelMap } from "@/lib/model-catalog";

export const dynamic = "force-dynamic";

export async function GET() {
  const map = getConfiguredModelMap();
  const connected = MODEL_CATALOG.map((entry) => ({
    id: entry.id,
    plan: entry.plan,
    name: entry.name,
    maker: entry.maker,
    note: entry.note,
    task: entry.task,
    category: entry.category,
    configured: Boolean(map[entry.id]),
    tag: entry.plan === "pro"
      ? (map[entry.id] ? "PREMIUM · READY" : "PREMIUM · COMING SOON")
      : (map[entry.id] ? "INCLUDED · READY" : "SETUP REQUIRED"),
  }));

  const chatCount = connected.filter((entry) =>
    (entry.category === "chat" || entry.category === "both") && entry.configured
  ).length;
  const codeCount = connected.filter((entry) =>
    (entry.category === "code" || entry.category === "both") && entry.configured
  ).length;
  const serverAccessReady = Boolean(process.env.OPENROUTER_API_KEY);

  return Response.json({
    models: connected,
    plans: {
      free: {
        dailyMessageLimit: 20,
        unlimitedMessages: false,
        modelCount: MODEL_CATALOG.filter((entry) => entry.plan === "free").length,
      },
      pro: {
        modelCount: MODEL_CATALOG.filter((entry) => entry.plan === "pro").length,
        unlimitedMessages: true,
        dailyMessageLimit: null,
      },
      accountLimitActive: true,
      accountLimitNote: "Signed-in free accounts are limited to 20 messages per day using persistent usage records.",
    },
    counts: { chat: chatCount, code: codeCount },
    maxReady: false,
    gatewayReady: serverAccessReady && (chatCount > 0 || codeCount > 0),
    engine: {
      configured: serverAccessReady,
      status: serverAccessReady ? "ready" : "setup_required",
    },
  }, { headers: { "Cache-Control": "no-store" } });
}
