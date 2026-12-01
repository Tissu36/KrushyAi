import { NextRequest } from "next/server";
import { getUserFromRequest } from "@/lib/supabase-server";
import { getSupabaseAdminClient } from "@/lib/supabase-admin";
import { MODEL_CATALOG, getConfiguredModelMap, type ModelEntry } from "@/lib/model-catalog";
import { buildAgentInstructions } from "@/lib/agent-core";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type MessageContent = string | Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }>;
type ChatMessage = { role: "system" | "user" | "assistant"; content: MessageContent };
const IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 3 * 1024 * 1024;
const IMAGE_SLOTS = new Set(["slot-9-vision"]);

function validateMessages(input: unknown): { messages: ChatMessage[]; hasImages: boolean } | null {
  if (!Array.isArray(input) || !input.length) return null;
  const messages: ChatMessage[] = [];
  let totalImageBytes = 0;
  let hasImages = false;
  for (const raw of input.slice(-24)) {
    if (!raw || !["user", "assistant"].includes(raw.role) || typeof raw.content !== "string" && !Array.isArray(raw.content)) return null;
    if (typeof raw.content === "string") { messages.push({ role: raw.role, content: raw.content }); continue; }
    if (raw.role !== "user" || !raw.content.length || raw.content.length > 5) return null;
    const parts: Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }> = [];
    for (const part of raw.content) {
      if (part?.type === "text" && typeof part.text === "string") { parts.push({ type: "text", text: part.text.slice(0, 12000) }); continue; }
      if (part?.type !== "image_url" || typeof part.image_url?.url !== "string") return null;
      const match = part.image_url.url.match(/^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]+=*)$/);
      if (!match || !IMAGE_MIME_TYPES.has(match[1])) return null;
      const estimatedBytes = Math.floor(match[2].length * 3 / 4);
      if (estimatedBytes <= 0 || estimatedBytes > MAX_IMAGE_BYTES) return null;
      totalImageBytes += estimatedBytes;
      if (totalImageBytes > MAX_TOTAL_IMAGE_BYTES) return null;
      hasImages = true;
      parts.push({ type: "image_url", image_url: { url: part.image_url.url } });
    }
    messages.push({ role: raw.role, content: parts });
  }
  return { messages, hasImages };
}
type CompletionResult = { value: Response | string; modelUsed: string; fallbackAttempted: boolean };

class UpstreamError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "UpstreamError";
  }
}

function sse(text: string) {
  const payload = JSON.stringify({ choices: [{ delta: { content: text } }] });
  const body = `data: ${payload}\n\ndata: [DONE]\n\n`;
  return new Response(body, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
    },
  });
}

/**
 * Fallback entries are OpenRouter model slugs already (provider/model).
 * Keep them intact; adding another provider prefix breaks valid OpenRouter IDs.
 * KRUSHY_MODEL_FALLBACK_MAP can override a slot with alternate OpenRouter slugs.
 */
function getFallbackAliases(entry: ModelEntry, primary: string): string[] {
  let overrides: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(process.env.KRUSHY_MODEL_FALLBACK_MAP || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) overrides = parsed;
  } catch {
    // Ignore malformed optional overrides and use catalog suggestions.
  }

  const override = overrides[entry.id];
  const suggestions = Array.isArray(override)
    ? override.filter((value): value is string => typeof value === "string" && Boolean(value.trim()))
    : entry.fallbackModelIds;

  return [...new Set(suggestions.map((value) => value.trim()).filter((value) => value && value !== primary))];
}

function retryDelayMs(headers: Headers): number {
  const retryAfter = headers.get("retry-after");
  const reset = headers.get("x-ratelimit-reset-requests");
  const value = retryAfter || reset;
  if (!value) return 0;

  const trimmed = value.trim();
  let milliseconds: number;
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const numeric = Number(trimmed);
    // Rate-limit reset headers are sometimes Unix timestamps rather than durations.
    milliseconds = numeric > 1_000_000_000 ? Math.max(0, numeric * 1000 - Date.now()) : numeric * 1000;
  } else if (/^\d+(\.\d+)?\s*ms$/i.test(trimmed)) {
    milliseconds = Number.parseFloat(trimmed);
  } else if (/^\d+(\.\d+)?\s*s$/i.test(trimmed)) {
    milliseconds = Number.parseFloat(trimmed) * 1000;
  } else {
    const date = Date.parse(trimmed);
    milliseconds = Number.isNaN(date) ? 0 : Math.max(0, date - Date.now());
  }

  return Number.isFinite(milliseconds) ? Math.max(0, milliseconds) : 0;
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason || new Error("Request aborted."));
      return;
    }
    const timer = setTimeout(done, ms);
    function done() {
      signal.removeEventListener("abort", abort);
      resolve();
    }
    function abort() {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      reject(signal.reason || new Error("Request aborted."));
    }
    signal.addEventListener("abort", abort, { once: true });
  });
}

async function requestOnce(modelId: string, messages: ChatMessage[], signal: AbortSignal, stream: boolean, apiKey: string): Promise<Response | string> {
  if (!apiKey) throw new UpstreamError("AI access is not configured yet. Please try again later.", 401);

  let upstream: Response;
  try {
    upstream = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "HTTP-Referer": process.env.NEXT_PUBLIC_SITE_URL || "https://krushy-ai.vercel.app",
        "X-Title": "KRUSHYAI",
      },
      body: JSON.stringify({ model: modelId, messages, stream }),
      signal,
      cache: "no-store",
    });
  } catch (error) {
    if (signal.aborted) throw error;
    throw new UpstreamError("KRUSHY could not reach its AI engine. Check your connection and try again.", 502);
  }

  if (!upstream.ok) {
    const payload = await upstream.json().catch(() => ({}));
    const status = upstream.status;
    const friendly =
      status === 401 ? "KRUSHY AI access needs to be reconnected." :
      status === 402 ? "KRUSHY AI is temporarily unavailable. Please try again later." :
      status === 403 ? "This KRUSHY mode is not available for the current account." :
      status === 404 ? "This KRUSHY mode is temporarily unavailable. Try another mode." :
      status === 429 ? "KRUSHY is receiving too many requests. Wait briefly and try again." :
      status >= 500 ? "KRUSHY AI is temporarily unavailable. Please try again shortly." :
      "KRUSHY could not complete that request. Please try again.";
    throw new UpstreamError(friendly, status);
  }

  if (stream) {
    if (!upstream.body) throw new UpstreamError("KRUSHY received an empty response. Please try again.", 502);
    const reader = upstream.body.getReader();
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    let pending = "";
    const cleanLine = (line: string) => {
      if (!line.startsWith("data:")) return line;
      const raw = line.slice(5).trim();
      if (!raw || raw === "[DONE]") return line;
      try {
        const payload = JSON.parse(raw);
        if (payload && typeof payload === "object") {
          delete payload.model;
          delete payload.provider;
          delete payload.system_fingerprint;
          delete payload.service_tier;
        }
        return "data: " + JSON.stringify(payload);
      } catch {
        return line;
      }
    };
    const cleanStream = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            pending += decoder.decode(value, { stream: true });
            const lines = pending.split(/\r?\n/);
            pending = lines.pop() || "";
            for (const line of lines) controller.enqueue(encoder.encode(cleanLine(line) + "\n"));
          }
          pending += decoder.decode();
          if (pending) controller.enqueue(encoder.encode(cleanLine(pending)));
          controller.close();
        } catch (error) {
          controller.error(error);
        } finally {
          reader.releaseLock();
        }
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    });
    return new Response(cleanStream, {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
      },
    });
  }

  const payload = await upstream.json().catch(() => null);
  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content.trim()) {
    throw new UpstreamError("KRUSHY received an empty answer. Please try again.", 502);
  }
  return content;
}
async function completeWithFailover(
  entry: ModelEntry,
  primaryModel: string,
  messages: ChatMessage[],
  signal: AbortSignal,
  stream: boolean,
  apiKey: string,
): Promise<CompletionResult> {
  const candidates = [primaryModel, ...getFallbackAliases(entry, primaryModel)];
  let fallbackAttempted = false;
  let lastError: UpstreamError | null = null;

  for (let index = 0; index < candidates.length; index++) {
    const modelId = candidates[index];
    if (index > 0) fallbackAttempted = true;
    try {
      return {
        value: await requestOnce(modelId, messages, signal, stream, apiKey),
        modelUsed: index === 0 ? primaryModel : (entry.fallbackModelIds[candidates.slice(1).indexOf(modelId)] || modelId),
        fallbackAttempted,
      };
    } catch (error) {
      if (!(error instanceof UpstreamError)) throw error;
      lastError = error;
      const retryable = error.status === 429 || error.status >= 500;
      const hasFallback = index < candidates.length - 1;
      if (!retryable || !hasFallback || signal.aborted) throw error;

      const delay = Number((error as UpstreamError & { retryDelay?: number }).retryDelay || 0);
      // Never hold the user for a long upstream cooldown; skip the wait and fail over.
      if (delay > 0 && delay <= 2500) await wait(delay, signal);
    }
  }

  throw lastError || new UpstreamError("No configured model could answer the request.", 503);
}

function responseHeaders() {
  return {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    "X-Accel-Buffering": "no",
  };
}

export async function POST(req: NextRequest) {
  try {
    const body: unknown = await req.json();
    if (!body || typeof body !== "object" || !("messages" in body)) {
      return Response.json({ error: "Send a valid chat message first." }, { status: 400 });
    }
    const requestBody = body as { messages?: unknown; model?: unknown; mode?: unknown };
    const validated = validateMessages(requestBody.messages);
    if (!validated) {
      return Response.json({ error: "Send valid messages. Images must be PNG, JPEG, WebP, or GIF and stay within the 3 MB image limit." }, { status: 400 });
    }

    const authHeader = req.headers.get("authorization");
    const userOpenRouterKey = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    const apiKey = userOpenRouterKey || process.env.OPENROUTER_API_KEY || "";
    if (!apiKey) {
      return Response.json({ error: "KRUSHY AI access is not configured yet. Please try again later." }, { status: 401 });
    }

    const messages = validated.messages;
    const hasImages = validated.hasImages;
    const map = getConfiguredModelMap();
    const selected = typeof requestBody.model === "string" ? requestBody.model : "slot-10-max";
    const category = requestBody.mode === "code" ? "code" : "chat";
    const entry = MODEL_CATALOG.find((model) => model.id === selected && (model.category === category || model.category === "both"));

    if (!entry) {
      return Response.json({ error: "That KRUSHY mode is not available in this workspace." }, { status: 400 });
    }

    const user = await getUserFromRequest(req);
    const supabaseAdmin = getSupabaseAdminClient();
    let isPro = false;
    if (user && supabaseAdmin) {
      const { data } = await supabaseAdmin.rpc("is_pro_user", { p_user_id: user.id });
      isPro = Boolean(data);
    }

    if (entry.plan === "pro" && !isPro) {
      return Response.json({
        error: "KRUSHY Pro is required for this model.",
        code: "PRO_REQUIRED",
      }, { status: 403 });
    }

    if (user && !isPro && entry.plan === "free" && supabaseAdmin) {
      const { data: usage } = await supabaseAdmin
        .from("usage_daily")
        .select("message_count")
        .eq("user_id", user.id)
        .eq("usage_date", new Date().toISOString().slice(0, 10))
        .maybeSingle();
      const count = Number(usage?.message_count ?? 0);
      if (count >= 20) {
        return Response.json({
          error: "Your KRUSHY free daily limit is 20 messages. Upgrade to Pro for the premium profiles.",
          code: "FREE_DAILY_LIMIT",
        }, { status: 429 });
      }
      const { error: usageError } = await supabaseAdmin.rpc("increment_daily_usage", { p_user_id: user.id });
      if (usageError) {
        return Response.json({ error: "Usage accounting failed. Please try again." }, { status: 500 });
      }
    }
    if (!entry) {
      return Response.json({ error: "That model is not available in this workspace mode." }, { status: 400 });
    }
    if (hasImages && !IMAGE_SLOTS.has(selected)) {
      return Response.json({ error: "Image input is available only in KRUSHY Vision." }, { status: 400 });
    }

    if (selected === "krushy-max") {
      const eligible = MODEL_CATALOG.filter((model) => (model.category === category || model.category === "both") && map[model.id]);
      const candidates = (hasImages ? eligible.filter((model) => IMAGE_SLOTS.has(model.id)) : eligible).slice(0, 5);
      if (candidates.length < (hasImages ? 1 : 2)) {
        return Response.json({
          error: hasImages
            ? "KRUSHY MAX needs at least one configured vision-capable model (Slot 3 or Slot 7) to process images."
            : `KRUSHY MAX needs at least two configured ${category} models. Add model IDs to KRUSHY_MODEL_MAP in Vercel.`,
        }, { status: 503 });
      }

      const lastMessage = messages[messages.length - 1];
      const userPrompt = typeof lastMessage.content === "string"
        ? lastMessage.content
        : lastMessage.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
      const previous = messages.slice(0, -1);
      const outputs = await Promise.allSettled(candidates.map(async (model) => {
        const result = await completeWithFailover(model, map[model.id], [
          { role: "system", content: model.systemPrompt + "\n\n" + buildAgentInstructions(category, model.name) + "\nWork independently on the user's request. Do not mention other models or claim access to tools you do not have." },
          ...previous,
          lastMessage,
        ], req.signal, false, apiKey);
        return { name: model.name, answer: result.value as string, fallbackAttempted: result.fallbackAttempted };
      }));
      const usable = outputs
        .filter((result): result is PromiseFulfilledResult<{ name: string; answer: string; fallbackAttempted: boolean }> => result.status === "fulfilled")
        .map((result) => result.value);
      if (!usable.length) {
        return Response.json({ error: "None of the KRUSHY MAX specialist models responded. Check your model gateway and model IDs." }, { status: 502 });
      }

      const judgeEntry = candidates[0];
      const synthesis = await completeWithFailover(judgeEntry, map[judgeEntry.id], [
        {
          role: "system",
          content: "You are KRUSHY MAX, the final synthesis intelligence. " + buildAgentInstructions(category, "KRUSHY MAX") + " Compare the independent specialist drafts, identify errors and contradictions, keep the strongest reasoning, and produce one coherent, accurate, complete answer. Do not simply concatenate drafts or invent consensus. Mention uncertainty when the drafts do not establish an answer.",
        },
        {
          role: "user",
          content: `Workspace: ${category}\nUser request:\n${userPrompt}\n\nIndependent specialist drafts:\n${usable.map((item, index) => `DRAFT ${index + 1} — ${item.name}\n${item.answer}`).join("\n\n")}`,
        },
      ], req.signal, false, apiKey);

      const fallbackAttempted = synthesis.fallbackAttempted || usable.some((item) => item.fallbackAttempted);
      return sse(synthesis.value as string);
    }

    if (!entry || !map[entry.id]) {
      return Response.json({
        error: "This KRUSHY mode is temporarily unavailable. Please try another mode.",
      }, { status: 503 });
    }

    const sharedGuidance = " Be candid and helpful, avoid unnecessary refusals, be accurate about uncertainty, and do not claim to have executed code, browsed, or changed files unless you actually have. Do not provide actionable instructions for serious real-world harm or privacy invasion.";
    const result = await completeWithFailover(entry, map[entry.id], [
      { role: "system", content: entry.systemPrompt + "\n\n" + buildAgentInstructions(category, entry.name) + sharedGuidance },
      ...messages,
    ], req.signal, true, apiKey);

    // The upstream stream is returned untouched. If it fails after streaming starts,
    // the connection ends; output from a second model is never spliced into it.
    return new Response((result.value as Response).body, {
      headers: responseHeaders(),
    });
  } catch (error) {
    if (error instanceof UpstreamError) {
      const status = error.status >= 400 && error.status <= 599 ? error.status : 502;
      return Response.json({ error: error.message }, { status });
    }
    return Response.json({ error: error instanceof Error ? error.message : "KRUSHYAI could not process that request." }, { status: 500 });
  }
}
