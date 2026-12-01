export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || "";
  const supabaseAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "";
  const openRouterKey = process.env.OPENROUTER_API_KEY || "";
  const checks: Record<string, unknown> = {
    supabase: { configured: Boolean(supabaseUrl && supabaseAnon), adminConfigured: Boolean(process.env.SUPABASE_SERVICE_ROLE_KEY) },
    openrouter: { configured: Boolean(openRouterKey), authenticated: null as boolean | null, status: "not_checked" },
  };

  if (openRouterKey) {
    try {
      const response = await fetch("https://openrouter.ai/api/v1/auth/key", {
        headers: { Authorization: `Bearer ${openRouterKey}` },
        cache: "no-store",
        signal: AbortSignal.timeout(6000),
      });
      checks.openrouter = {
        configured: true,
        authenticated: response.ok,
        status: response.ok ? "connected" : response.status === 401 ? "invalid_key" : `provider_http_${response.status}`,
      };
    } catch {
      checks.openrouter = { configured: true, authenticated: false, status: "provider_unreachable" };
    }
  }

  return Response.json({ ok: true, app: "KRUSHYAI", checks }, {
    headers: { "Cache-Control": "no-store" },
  });
}
