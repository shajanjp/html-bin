import listingTemplate from "./pages/listing.html";
import submitTemplate from "./pages/submit.html";
import promptTemplate from "./pages/prompt.html";
import iconSvg from "./pages/icon.svg";
import iconPng from "./pages/icon-512.png";
import icon192Png from "./pages/icon-192.png";
import appleTouchIcon from "./pages/apple-touch-icon.png";
import favicon32Png from "./pages/favicon-32.png";
import faviconIco from "./pages/favicon.ico";
import ogImagePng from "./pages/og-image.png";
import manifestJson from "./pages/manifest.webmanifest";
import { CREATE_SYSTEM_PROMPT, UPDATE_SYSTEM_PROMPT } from "./prompts";

export interface Env {
  HTML_BIN: KVNamespace;
  BASIC_AUTH_USERNAME: string;
  BASIC_AUTH_PASSWORD: string;
  DEEPSEEK_API_KEY: string;
  DEEPSEEK_MODEL?: string;
  // INR per USD used for displayed costs. Defaults to 88 when unset.
  USD_INR_RATE?: string;
}

// Helper: Validate the Basic auth header against Worker secrets
function isAuthorized(request: Request, env: Env): boolean {
  const header = request.headers.get("Authorization");
  if (!header || !header.startsWith("Basic ")) return false;

  if (!env.BASIC_AUTH_USERNAME || !env.BASIC_AUTH_PASSWORD) return false;

  let decoded: string;
  try {
    decoded = atob(header.slice(6).trim());
  } catch {
    return false;
  }

  const separator = decoded.indexOf(":");
  if (separator === -1) return false;

  const username = decoded.slice(0, separator);
  const password = decoded.slice(separator + 1);

  return (
    username === env.BASIC_AUTH_USERNAME &&
    password === env.BASIC_AUTH_PASSWORD
  );
}

// Helper: 401 response that triggers the browser's Basic auth prompt
function unauthorized(): Response {
  return new Response(JSON.stringify({ error: "Unauthorized" }), {
    status: 401,
    headers: {
      "Content-Type": "application/json",
      "WWW-Authenticate": 'Basic realm="html-bin", charset="UTF-8"',
    },
  });
}

interface PageMetadata {
  title: string;
  // publishedAt is kept for backwards compatibility with older listings/tools.
  publishedAt?: string;
  createdAt?: string;
  updatedAt?: string;
  tags?: string[];
  // Cumulative DeepSeek usage for pages generated or edited through /prompt.
  tokens?: number;
  costInr?: number;
}

interface PageEntry {
  key: string;
  title: string;
  publishedAt: string;
  createdAt: string;
  updatedAt: string;
  tags: string[];
  tokens: number;
  costInr: number;
}

const MAX_TAGS = 20;
const MAX_TAG_LENGTH = 32;
const MAX_PROMPT_CHARS = 2000;
// Roughly 100k tokens, which leaves room in the model's 1M token context.
const MAX_EXISTING_HTML_BYTES = 400 * 1024;
const MAX_OUTPUT_TOKENS = 16000;
const DEFAULT_DEEPSEEK_MODEL = "deepseek-flash";
const DEFAULT_USD_INR_RATE = 88;
const DEEPSEEK_URL = "https://api.deepseek.com/chat/completions";

// USD per 1M tokens. Off-peak is half the peak rate. Peak hours are
// 01:00-04:00 and 06:00-10:00 UTC, Monday through Friday. Chinese public
// holidays are not modelled, so holiday usage is estimated at peak rates.
const PRICING = {
  peak: { cacheHit: 0.006, cacheMiss: 0.3, output: 1.2 },
  offPeak: { cacheHit: 0.003, cacheMiss: 0.15, output: 0.6 },
} as const;
// Cloudflare KV serializes metadata into a 1024 byte field.
const MAX_METADATA_BYTES = 1024;

// Tags are trimmed and de-duplicated case-insensitively while keeping the
// casing the user typed for display.
function normalizeTags(value: unknown): { tags: string[] } | { error: string } {
  const raw = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(",")
      : null;

  if (!raw) return { error: "Tags must be an array of strings." };

  const tags: string[] = [];
  const seen = new Set<string>();

  for (const item of raw) {
    if (typeof item !== "string") {
      return { error: "Each tag must be a string." };
    }

    const tag = item.replace(/\s+/g, " ").trim();
    if (!tag) continue;

    if (tag.length > MAX_TAG_LENGTH) {
      return { error: `Tags must be ${MAX_TAG_LENGTH} characters or fewer.` };
    }

    const normalized = tag.toLowerCase();
    if (seen.has(normalized)) continue;

    seen.add(normalized);
    tags.push(tag);
  }

  if (tags.length > MAX_TAGS) {
    return { error: `A page can have at most ${MAX_TAGS} tags.` };
  }

  return { tags };
}

// Returns null when the header is absent so updates can keep existing tags.
function parseTagsHeader(
  header: string | null
): { tags: string[] } | { error: string } | null {
  if (header === null) return null;

  const value = header.trim();
  if (value === "") return { tags: [] };

  if (value.startsWith("[")) {
    try {
      return normalizeTags(JSON.parse(value));
    } catch {
      return { error: "X-Page-Tags must be a JSON array or a comma-separated list." };
    }
  }

  return normalizeTags(value);
}

function exceedsMetadataLimit(metadata: PageMetadata): boolean {
  const serialized = JSON.stringify(metadata);
  return new TextEncoder().encode(serialized).length > MAX_METADATA_BYTES;
}

// Remove comments and formatting whitespace so modifying prompts stay small.
// Content of pre/textarea/script/style is preserved byte for byte.
function minifyHtml(html: string): string {
  const preserved: string[] = [];
  const stash = (match: string): string => {
    preserved.push(match);
    return `\u0000${preserved.length - 1}\u0000`;
  };

  let output = html.replace(
    /<(pre|textarea|script|style)\b[^>]*>[\s\S]*?<\/\1>/gi,
    stash
  );

  output = output
    .replace(/<!--(?!\[if)[\s\S]*?-->/g, "")
    .replace(/^[ \t]+/gm, "")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{2,}/g, "\n")
    .trim();

  return output.replace(/\u0000(\d+)\u0000/g, (_, index) => preserved[Number(index)]);
}

function isPeakUtc(date: Date): boolean {
  const day = date.getUTCDay();
  if (day === 0 || day === 6) return false;
  const hour = date.getUTCHours();
  return (hour >= 1 && hour < 4) || (hour >= 6 && hour < 10);
}

interface DeepSeekUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_cache_hit_tokens?: number;
  prompt_cache_miss_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
  completion_tokens_details?: { reasoning_tokens?: number };
}

interface CostUsage {
  promptTokens: number;
  completionTokens: number;
  reasoningTokens?: number;
  cacheHitTokens: number;
  cacheMissTokens: number;
  peak: boolean;
  costUsd: number;
  costInr: number;
}

function usdToInrRate(env: Env): number {
  const configured = Number(env.USD_INR_RATE);
  return Number.isFinite(configured) && configured > 0
    ? configured
    : DEFAULT_USD_INR_RATE;
}

function estimateCost(
  raw: DeepSeekUsage | undefined,
  date: Date,
  usdInrRate: number
): CostUsage {
  const promptTokens = raw?.prompt_tokens ?? 0;
  const completionTokens = raw?.completion_tokens ?? 0;
  const cacheHitTokens =
    raw?.prompt_cache_hit_tokens ?? raw?.prompt_tokens_details?.cached_tokens ?? 0;
  const cacheMissTokens =
    raw?.prompt_cache_miss_tokens ?? Math.max(0, promptTokens - cacheHitTokens);

  const peak = isPeakUtc(date);
  const rates = peak ? PRICING.peak : PRICING.offPeak;
  const costUsd =
    (cacheHitTokens * rates.cacheHit +
      cacheMissTokens * rates.cacheMiss +
      completionTokens * rates.output) /
    1_000_000;

  const usage: CostUsage = {
    promptTokens,
    completionTokens,
    cacheHitTokens,
    cacheMissTokens,
    peak,
    costUsd: Math.round(costUsd * 1_000_000) / 1_000_000,
    costInr: Math.round(costUsd * usdInrRate * 1_000_000) / 1_000_000,
  };

  const reasoningTokens = raw?.completion_tokens_details?.reasoning_tokens;
  if (typeof reasoningTokens === "number") usage.reasoningTokens = reasoningTokens;

  return usage;
}

interface UsageTotals {
  tokens: number;
  costInr: number;
}

function existingUsage(metadata: PageMetadata | null | undefined): UsageTotals {
  return {
    tokens: typeof metadata?.tokens === "number" ? metadata.tokens : 0,
    costInr: typeof metadata?.costInr === "number" ? metadata.costInr : 0,
  };
}

// Prompt routes add to the page's lifetime totals; other writes keep them.
function addUsage(totals: UsageTotals, usage: CostUsage): UsageTotals {
  return {
    tokens: totals.tokens + usage.promptTokens + usage.completionTokens,
    costInr:
      Math.round((totals.costInr + usage.costInr) * 1_000_000) / 1_000_000,
  };
}

// Strip markdown fences and any prose around the document that models sometimes add.
function extractHtmlDocument(content: string): string {
  let text = content.trim();
  text = text.replace(/^```(?:html)?\s*/i, "").replace(/```\s*$/, "").trim();

  const start = text.search(/<!doctype html|<html[\s>]/i);
  if (start > 0) text = text.slice(start);

  const end = text.toLowerCase().lastIndexOf("</html>");
  if (end !== -1) text = text.slice(0, end + "</html>".length);

  return text.trim();
}

interface DeepSeekResult {
  html: string;
  usage: CostUsage;
}

// Coarse phase label shown in the UI. Never carries model output.
type ProgressReport = (message: string) => void;

function formatCharCount(chars: number): string {
  return chars >= 1000 ? `${(chars / 1000).toFixed(1)}k` : String(chars);
}

// Stream DeepSeek completions to measure progress, but only return the finished
// document. Deltas are consumed server-side so nothing is streamed to the UI.
async function generateHtml(
  env: Env,
  systemPrompt: string,
  userPrompt: string,
  report: ProgressReport
): Promise<DeepSeekResult | { error: string; status: number }> {
  if (!env.DEEPSEEK_API_KEY) {
    return { error: "DeepSeek is not configured (DEEPSEEK_API_KEY missing).", status: 500 };
  }

  report("Contacting DeepSeek\u2026");

  let response: Response;
  try {
    response = await fetch(DEEPSEEK_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        Authorization: `Bearer ${env.DEEPSEEK_API_KEY}`,
      },
      body: JSON.stringify({
        model: env.DEEPSEEK_MODEL || DEFAULT_DEEPSEEK_MODEL,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
        max_tokens: MAX_OUTPUT_TOKENS,
        thinking: { type: "disabled" },
        stream: true,
        stream_options: { include_usage: true },
      }),
    });
  } catch {
    return { error: "Could not reach the DeepSeek API.", status: 502 };
  }

  // Failures still come back as plain JSON when streaming was requested.
  if (!response.ok) {
    let detail = "";
    try {
      const payload = (await response.json()) as { error?: { message?: string } };
      if (typeof payload?.error?.message === "string") {
        detail = `: ${payload.error.message}`;
      }
    } catch {
      // Ignore unparseable error bodies.
    }
    return {
      error: `DeepSeek request failed with status ${response.status}${detail}`,
      status: 502,
    };
  }

  if (!response.body) {
    return { error: "DeepSeek returned an empty response.", status: 502 };
  }

  report("Thinking\u2026");

  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  let content = "";
  let usage: DeepSeekUsage | undefined;
  let lastUpdate = 0;

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;

      // SSE events are separated by a blank line.
      let separator: RegExpExecArray | null;
      while ((separator = /\r?\n\r?\n/.exec(buffer)) !== null) {
        const frame = buffer.slice(0, separator.index);
        buffer = buffer.slice(separator.index + separator[0].length);

        for (const line of frame.split(/\r?\n/)) {
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (data === "" || data === "[DONE]") continue;

          let chunk: any;
          try {
            chunk = JSON.parse(data);
          } catch {
            continue;
          }

          // The final chunk carries usage for the whole request.
          if (chunk?.usage) usage = chunk.usage as DeepSeekUsage;

          const delta = chunk?.choices?.[0]?.delta?.content;
          if (typeof delta !== "string" || delta === "") continue;

          const starting = content === "";
          content += delta;

          // Throttle updates so the status text stays readable.
          const now = Date.now();
          if (starting) {
            lastUpdate = now;
            report("Generating HTML\u2026");
          } else if (now - lastUpdate > 1000) {
            lastUpdate = now;
            report(`Generating HTML\u2026 ${formatCharCount(content.length)} chars`);
          }
        }
      }
    }
  } catch {
    return { error: "The DeepSeek stream was interrupted.", status: 502 };
  }

  if (content.trim() === "") {
    return { error: "DeepSeek returned an empty response.", status: 502 };
  }

  const html = extractHtmlDocument(content);
  if (!extractTitle(html)) {
    return { error: "DeepSeek response did not contain a valid <title> tag.", status: 502 };
  }

  return { html, usage: estimateCost(usage, new Date(), usdToInrRate(env)) };
}

interface PromptBody {
  prompt: string;
  tags: { tags: string[] } | null;
}

// Parse and validate a prompt request body. Tags are optional.
function parsePromptBody(
  body: unknown
): PromptBody | { error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { error: "Request body must be a JSON object." };
  }

  const { prompt, tags } = body as { prompt?: unknown; tags?: unknown };
  if (typeof prompt !== "string" || prompt.trim() === "") {
    return { error: '"prompt" must be a non-empty string.' };
  }

  if (prompt.length > MAX_PROMPT_CHARS) {
    return { error: `"prompt" must be ${MAX_PROMPT_CHARS} characters or fewer.` };
  }

  let parsedTags: { tags: string[] } | null = null;
  if (tags !== undefined) {
    const result = normalizeTags(tags);
    if ("error" in result) return { error: result.error };
    parsedTags = result;
  }

  return { prompt: prompt.trim(), tags: parsedTags };
}

function badRequest(message: string): Response {
  return new Response(JSON.stringify({ error: message }), {
    status: 400,
    headers: { "Content-Type": "application/json" },
  });
}

function jsonError(message: string, status: number): Response {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

type StreamOutcome =
  | { ok: true; payload: Record<string, unknown> }
  | { ok: false; message: string };

// Stream phase updates and the final result as newline-delimited JSON so the
// browser can show progress while DeepSeek works. The HTTP status is decided
// before streaming starts, so anything that fails later arrives as an error event.
function progressStream(
  task: (report: ProgressReport) => Promise<StreamOutcome>
): Response {
  const encoder = new TextEncoder();

  const body = new ReadableStream({
    async start(controller) {
      const send = (event: unknown) => {
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        } catch {
          // The client disconnected, so further updates have nowhere to go.
        }
      };

      try {
        const outcome = await task((message) => send({ type: "progress", message }));
        if (outcome.ok) {
          send({ type: "done", ...outcome.payload });
        } else {
          send({ type: "error", message: outcome.message });
        }
      } catch {
        send({ type: "error", message: "Unexpected error while generating the page." });
      } finally {
        try {
          controller.close();
        } catch {
          // Already closed because the request was aborted.
        }
      }
    },
  });

  return new Response(body, {
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function notFound(): Response {
  return jsonError("Not Found", 404);
}

// KV metadata is serialized into an HTTP header, so keep the stored title ASCII-only.
function toAsciiTitle(title: string): string {
  return title
    .replace(/[^\x20-\x7E]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

// Helper: Extract <title> without a DOM (Workers have no DOM API)
function extractTitle(html: string): string | null {
  const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return match ? match[1].trim() : null;
}

// Add home-screen and browser icon links to published pages. Pages that
// already declare a given link are left untouched.
function injectIconLinks(html: string, origin: string): string {
  const links = html.match(/<link\b[^>]*>/gi) ?? [];
  const hasAppleTouchIcon = links.some((tag) => /apple-touch-icon/i.test(tag));
  const hasFavicon = links.some((tag) =>
    /rel\s*=\s*["']?(?:shortcut\s+)?icon\b/i.test(tag)
  );

  const tags: string[] = [];
  if (!hasAppleTouchIcon) {
    tags.push(
      `<link rel="apple-touch-icon" sizes="180x180" href="${origin}/apple-touch-icon.png" />`
    );
    // Older Safari probes this path when no link tag is present.
    tags.push(
      `<link rel="apple-touch-icon-precomposed" href="${origin}/apple-touch-icon.png" />`
    );
  }
  if (!hasFavicon) {
    tags.push(
      `<link rel="icon" type="image/png" sizes="32x32" href="${origin}/favicon-32.png" />`
    );
    tags.push(`<link rel="icon" href="${origin}/favicon.ico" sizes="any" />`);
  }

  if (tags.length === 0) return html;

  const block = tags.join("\n");
  if (/<\/head\s*>/i.test(html)) {
    return html.replace(/<\/head\s*>/i, (match) => `${block}\n${match}`);
  }
  if (/<head\b[^>]*>/i.test(html)) {
    return html.replace(/<head\b[^>]*>/i, (match) => `${match}\n${block}`);
  }
  if (/<html\b[^>]*>/i.test(html)) {
    return html.replace(
      /<html\b[^>]*>/i,
      (match) => `${match}\n<head>${block}</head>`
    );
  }
  return `${block}\n${html}`;
}

// Helper: Convert title into a URL-safe KV key
function slugifyTitle(title: string): string {
  return title
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, "")
    .replace(/[\s_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

// Helper: Escape user-provided strings before injecting into HTML
function escapeHtml(str: string): string {
  return str.replace(/[&<>"']/g, (c) => {
    const map: Record<string, string> = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    };
    return map[c]!;
  });
}

// Fetch every key from KV (handles pagination automatically)
async function listAllPages(env: Env): Promise<PageEntry[]> {
  const entries: PageEntry[] = [];
  let cursor: string | undefined;

  while (true) {
    const page = await env.HTML_BIN.list<PageMetadata>({ cursor, limit: 1000 });
    for (const k of page.keys) {
      const publishedAt = k.metadata?.publishedAt ?? "";
      entries.push({
        key: k.name,
        title: k.metadata?.title || k.name,
        publishedAt,
        createdAt: k.metadata?.createdAt ?? "",
        // Legacy entries only have publishedAt, which already tracks the last write.
        updatedAt: k.metadata?.updatedAt ?? publishedAt,
        tags: Array.isArray(k.metadata?.tags) ? k.metadata.tags : [],
        tokens: typeof k.metadata?.tokens === "number" ? k.metadata.tokens : 0,
        costInr: typeof k.metadata?.costInr === "number" ? k.metadata.costInr : 0,
      });
    }
    if (page.list_complete) break;
    cursor = page.cursor;
  }

  entries.sort((a, b) => a.title.localeCompare(b.title));
  return entries;
}

const MONTHS = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

// Stable server-side fallback; the browser re-formats it for the local timezone.
function formatDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${day} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}

function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    const value = tokens / 1_000_000;
    return `${value >= 10 ? Math.round(value) : value.toFixed(1).replace(/\.0$/, "")}m`;
  }
  if (tokens >= 1_000) {
    const value = tokens / 1_000;
    return `${value >= 10 ? Math.round(value) : value.toFixed(1).replace(/\.0$/, "")}k`;
  }
  return String(tokens);
}

function formatRupees(amount: number): string {
  const decimals = amount >= 1 ? 2 : 4;
  return `₹${amount.toFixed(decimals)}`;
}

// Render the HTML listing page
async function renderListing(env: Env, origin: string): Promise<Response> {
  const pages = await listAllPages(env);

  const rows = pages
    .map((p) => {
      const displayDate = p.updatedAt || p.createdAt;
      const dateLabel =
        p.createdAt && p.updatedAt && p.createdAt !== p.updatedAt
          ? `Created ${formatDate(p.createdAt)} · Updated ${formatDate(p.updatedAt)}`
          : `Updated ${formatDate(displayDate)}`;

      const date = displayDate
        ? `<span class="date" title="${escapeHtml(dateLabel)}"><time datetime="${escapeHtml(
            displayDate
          )}" data-date>${escapeHtml(formatDate(displayDate))}</time></span>`
        : "";

      const pageUrl = `${origin}/${encodeURIComponent(p.key)}`;
      const tags = Array.isArray(p.tags) ? p.tags : [];
      const tagsHtml = tags
        .map((tag) => `<span class="tag">${escapeHtml(tag)}</span>`)
        .join("");

      const usageHtml =
        p.tokens > 0
          ? `<button type="button" class="usage-info" aria-label="Cumulative DeepSeek usage: ${escapeHtml(
              formatRupees(p.costInr)
            )}, ${escapeHtml(formatTokens(p.tokens))} tokens">
              <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><path d="M12 8h.01"/></svg>
              <span class="usage-tip" aria-hidden="true"><span class="usage-tip-label">DeepSeek usage</span>${escapeHtml(
                formatRupees(p.costInr)
              )} · ${escapeHtml(formatTokens(p.tokens))} tokens</span>
            </button>`
          : "";

      return `
        <li class="row" data-row data-title="${escapeHtml(
          p.title
        )}" data-slug="${escapeHtml(p.key)}" data-tags="${escapeHtml(
          JSON.stringify(tags)
        )}">
          <a class="row-link" href="${pageUrl}" target="_blank" rel="noopener noreferrer">
            <span class="meta">
              <span class="title">${escapeHtml(p.title)}</span>
              <span class="slug">/${escapeHtml(p.key)}</span>
              <span class="tags" data-tags-container${tags.length ? "" : " hidden"}>${tagsHtml}</span>
            </span>
          </a>
          <div class="row-foot">
            <span class="row-end">
              ${date}
              <svg class="chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>
            </span>
            <div class="row-actions" role="group" aria-label="Actions for ${escapeHtml(
                p.title
              )}">
              ${usageHtml}
              <a class="action action-edit" href="${origin}/${encodeURIComponent(
                p.key
              )}/prompt" aria-label="Edit ${escapeHtml(
                p.title
              )} with AI" title="Edit with AI">
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1"/></svg>
              </a>
              <button type="button" class="action action-tag" data-edit-tags aria-label="Edit tags for ${escapeHtml(
                p.title
              )}" title="Edit tags">
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.59 13.41 12 22l-9-9V4h9l8.59 8.59a2 2 0 0 1 0 2.82Z"/><circle cx="7.5" cy="7.5" r="1"/></svg>
              </button>
              <button type="button" class="action action-copy" data-copy data-url="${escapeHtml(
                pageUrl
              )}" aria-label="Copy link to ${escapeHtml(p.title)}" title="Copy link">
                <svg class="icon-copy" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>
                <svg class="icon-check" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>
              </button>
              <button type="button" class="action action-delete" data-delete data-key="${escapeHtml(
                p.key
              )}" data-title="${escapeHtml(p.title)}" aria-label="Delete ${escapeHtml(
                p.title
              )}" title="Delete">
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>
              </button>
            </div>
          </div>
        </li>`;
    })
    .join("");

  const list = pages.length
    ? `<ul id="list">${rows}</ul><div id="empty" class="empty" hidden>No pages published yet. POST some HTML to get started.</div>`
    : `<ul id="list" hidden></ul><div id="empty" class="empty">No pages published yet. POST some HTML to get started.</div>`;

  const html = listingTemplate
    .replaceAll("{{count}}", String(pages.length))
    .replaceAll("{{pagesLabel}}", pages.length === 1 ? "page" : "pages")
    .replaceAll("{{origin}}", origin)
    .replaceAll("{{list}}", list);

  return new Response(html, {
    headers: { "Content-Type": "text/html;charset=UTF-8" },
  });
}

// Render the manual HTML submission form
function renderSubmitPage(origin: string): Response {
  const html = submitTemplate.replaceAll("{{origin}}", origin);
  return new Response(html, {
    headers: {
      "Content-Type": "text/html;charset=UTF-8",
      "Cache-Control": "no-store",
    },
  });
}

// Render the AI prompt form. With a page it becomes the AI edit form for
// POST /<key>/prompt, prefilled with the current title and tags.
function renderPromptPage(
  origin: string,
  page?: { key: string; title: string; tags: string[] }
): Response {
  const action = page ? `/${encodeURIComponent(page.key)}/prompt` : "/prompt";
  const values: Record<string, string> = {
    "{{origin}}": origin,
    "{{mode}}": page ? "edit" : "create",
    "{{formAction}}": action,
    "{{canonicalUrl}}": page ? `${origin}${action}` : `${origin}/prompt`,
    "{{pageKey}}": page ? escapeHtml(page.key) : "",
    "{{pageUrl}}": page ? `${origin}/${encodeURIComponent(page.key)}` : "",
    "{{docTitle}}": page ? `Edit ${page.title} - HTML Bin` : "Generate with AI - HTML Bin",
    "{{heading}}": page ? "Edit with AI" : "Generate with AI",
    "{{subheading}}": page
      ? `Describe the change to ${page.title}. DeepSeek rewrites the page in place and the URL stays the same unless the title changes.`
      : "Describe the page you want and DeepSeek writes it. The generated &lt;title&gt; sets the URL, and generating the same title updates the existing page.",
    "{{promptPlaceholder}}": page
      ? "Make the middle tier highlighted and add an FAQ section"
      : "A pricing page for a small SaaS with three tiers and a monthly/yearly toggle",
    "{{actionLabel}}": page ? "Update page" : "Generate with AI",
    "{{loadingLabel}}": page ? "Updating…" : "Generating…",
    "{{tagsValue}}": page ? escapeHtml(page.tags.join(", ")) : "",
  };

  let html = promptTemplate;
  for (const [token, value] of Object.entries(values)) {
    html = html.replaceAll(token, value);
  }

  return new Response(html, {
    headers: {
      "Content-Type": "text/html;charset=UTF-8",
      "Cache-Control": "no-store",
    },
  });
}

const ICON_CACHE = "public, max-age=604800, immutable";

// Static binary assets served straight from the Worker bundle.
const STATIC_ASSETS: Record<
  string,
  { body: ArrayBuffer | string; contentType: string; cacheControl: string }
> = {
  "/icon.svg": {
    body: iconSvg,
    contentType: "image/svg+xml",
    cacheControl: ICON_CACHE,
  },
  "/icon.png": {
    body: iconPng,
    contentType: "image/png",
    cacheControl: ICON_CACHE,
  },
  "/icon-512.png": {
    body: iconPng,
    contentType: "image/png",
    cacheControl: ICON_CACHE,
  },
  "/icon-192.png": {
    body: icon192Png,
    contentType: "image/png",
    cacheControl: ICON_CACHE,
  },
  "/apple-touch-icon.png": {
    body: appleTouchIcon,
    contentType: "image/png",
    cacheControl: ICON_CACHE,
  },
  "/apple-touch-icon-precomposed.png": {
    body: appleTouchIcon,
    contentType: "image/png",
    cacheControl: ICON_CACHE,
  },
  "/favicon.ico": {
    body: faviconIco,
    contentType: "image/x-icon",
    cacheControl: ICON_CACHE,
  },
  "/favicon-32.png": {
    body: favicon32Png,
    contentType: "image/png",
    cacheControl: ICON_CACHE,
  },
  "/og-image.png": {
    body: ogImagePng,
    contentType: "image/png",
    cacheControl: ICON_CACHE,
  },
  "/manifest.webmanifest": {
    body: manifestJson,
    contentType: "application/manifest+json",
    cacheControl: "public, max-age=3600",
  },
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // --- Static icons, manifest, and social preview image ---
    if (request.method === "GET") {
      const asset = STATIC_ASSETS[url.pathname];
      if (asset) {
        return new Response(asset.body, {
          headers: {
            "Content-Type": asset.contentType,
            "Cache-Control": asset.cacheControl,
          },
        });
      }
    }

    // --- GET /:pageid/prompt: AI edit form for an existing page ---
    const editPromptMatch = url.pathname.match(/^\/([^/]+)\/prompt$/);
    if (request.method === "GET" && editPromptMatch) {
      // Behind Basic auth so the browser caches credentials for the POST.
      if (!isAuthorized(request, env)) return unauthorized();

      let key: string;
      try {
        key = decodeURIComponent(editPromptMatch[1]);
      } catch {
        return badRequest("Page key is not valid URL encoding.");
      }

      const existing = await env.HTML_BIN.getWithMetadata<PageMetadata>(key);
      if (existing.value === null) return notFound();

      const title =
        existing.metadata?.title || extractTitle(existing.value) || key;
      const tags = Array.isArray(existing.metadata?.tags)
        ? existing.metadata.tags
        : [];

      return renderPromptPage(url.origin, { key, title, tags });
    }

    // --- POST /prompt: Generate a new page from a prompt ---
    // --- POST /:pageid/prompt: Modify an existing page from a prompt ---
    const updatePromptMatch = url.pathname.match(/^\/([^/]+)\/prompt$/);
    if (request.method === "POST" && (url.pathname === "/prompt" || updatePromptMatch)) {
      if (!isAuthorized(request, env)) return unauthorized();

      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return badRequest("Request body must be valid JSON.");
      }

      const parsed = parsePromptBody(body);
      if ("error" in parsed) return badRequest(parsed.error);

      // --- Create ---
      if (url.pathname === "/prompt") {
        return progressStream(async (report) => {
          const generated = await generateHtml(
            env,
            CREATE_SYSTEM_PROMPT,
            parsed.prompt,
            report
          );
          if ("error" in generated) return { ok: false, message: generated.error };

          const rawTitle = extractTitle(generated.html)!;
          const key = slugifyTitle(rawTitle);
          if (!key) {
            return {
              ok: false,
              message: "Generated title could not be converted to a valid URL key.",
            };
          }

          report("Checking existing pages\u2026");
          const existing = await env.HTML_BIN.getWithMetadata<PageMetadata>(key);
          const isNew = existing.value === null;
          const now = new Date().toISOString();
          const createdAt =
            existing.metadata?.createdAt || existing.metadata?.publishedAt || now;
          const existingTags = Array.isArray(existing.metadata?.tags)
            ? existing.metadata.tags
            : [];
          const tags = parsed.tags === null ? existingTags : parsed.tags.tags;
          const totals = addUsage(existingUsage(existing.metadata), generated.usage);

          const metadata: PageMetadata = {
            title: toAsciiTitle(rawTitle),
            createdAt,
            updatedAt: now,
            publishedAt: now,
            tags,
            tokens: totals.tokens,
            costInr: totals.costInr,
          };

          if (exceedsMetadataLimit(metadata)) {
            return { ok: false, message: "Page metadata exceeds the 1024 byte KV limit." };
          }

          report("Writing to database\u2026");
          await env.HTML_BIN.put(key, generated.html, { metadata });

          return {
            ok: true,
            payload: {
              url: `${url.origin}/${key}`,
              key,
              title: rawTitle,
              tags,
              isNew,
              usage: generated.usage,
            },
          };
        });
      }

      // --- Update ---
      let key: string;
      try {
        key = decodeURIComponent(updatePromptMatch![1]);
      } catch {
        return badRequest("Page key is not valid URL encoding.");
      }
      if (!key) return badRequest("A page key is required.");

      const existing = await env.HTML_BIN.getWithMetadata<PageMetadata>(key);
      if (existing.value === null) return notFound();

      // Sending the minified document keeps the modification prompt small.
      const minified = minifyHtml(existing.value);
      const minifiedBytes = new TextEncoder().encode(minified).length;
      if (minifiedBytes > MAX_EXISTING_HTML_BYTES) {
        return jsonError(
          `Existing page HTML is ${minifiedBytes} bytes after minification, above the ${MAX_EXISTING_HTML_BYTES} byte limit for prompt updates.`,
          413
        );
      }

      const userPrompt = [
        "Instruction:",
        parsed.prompt,
        "",
        "Current HTML:",
        minified,
      ].join("\n");

      return progressStream(async (report) => {
        const generated = await generateHtml(env, UPDATE_SYSTEM_PROMPT, userPrompt, report);
        if ("error" in generated) return { ok: false, message: generated.error };

        const rawTitle = extractTitle(generated.html)!;
        const title = toAsciiTitle(rawTitle);
        const newKey = slugifyTitle(title);
        if (!newKey) {
          return {
            ok: false,
            message: "Generated title could not be converted to a valid URL key.",
          };
        }

        if (newKey !== key) {
          report("Checking existing pages\u2026");
          const collision = await env.HTML_BIN.get(newKey);
          if (collision !== null) {
            return {
              ok: false,
              message: `A page with the key "${newKey}" already exists.`,
            };
          }
        }

        const now = new Date().toISOString();
        const createdAt =
          existing.metadata?.createdAt || existing.metadata?.publishedAt || now;
        const existingTags = Array.isArray(existing.metadata?.tags)
          ? existing.metadata.tags!
          : [];

        const metadata: PageMetadata = {
          title,
          createdAt,
          updatedAt: now,
          publishedAt: now,
          tags: parsed.tags === null ? existingTags : parsed.tags.tags,
          ...addUsage(existingUsage(existing.metadata), generated.usage),
        };

        if (exceedsMetadataLimit(metadata)) {
          return { ok: false, message: "Page metadata exceeds the 1024 byte KV limit." };
        }

        report("Writing to database\u2026");
        await env.HTML_BIN.put(newKey, generated.html, { metadata });
        if (newKey !== key) await env.HTML_BIN.delete(key);

        return {
          ok: true,
          payload: {
            key: newKey,
            url: `${url.origin}/${newKey}`,
            title,
            tags: metadata.tags,
            updatedAt: now,
            renamed: newKey !== key,
            usage: generated.usage,
          },
        };
      });
    }

    // --- POST: Store HTML (Create or Overwrite) ---
    if (request.method === "POST" && url.pathname === "/") {
      if (!isAuthorized(request, env)) return unauthorized();

      const htmlContent = await request.text();

      if (!htmlContent || htmlContent.trim() === "") {
        return new Response(
          JSON.stringify({ error: "HTML content cannot be empty." }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        );
      }

      const rawTitle = extractTitle(htmlContent);
      if (!rawTitle) {
        return new Response(
          JSON.stringify({
            error: "HTML must contain a valid <title> tag to use as an identifier.",
          }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        );
      }

      const key = slugifyTitle(rawTitle);
      if (!key) {
        return new Response(
          JSON.stringify({ error: "Title could not be converted to a valid URL key." }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        );
      }

      const tagHeader = request.headers.get("X-Page-Tags");
      const parsedTags = parseTagsHeader(
        tagHeader !== null ? tagHeader : url.searchParams.get("tags")
      );
      if (parsedTags && "error" in parsedTags) {
        return badRequest(parsedTags.error);
      }

      // Check if this is a new page or an overwrite, and preserve the original
      // creation time and tags when a page is replaced without new tags.
      const existing = await env.HTML_BIN.getWithMetadata<PageMetadata>(key);
      const isNew = existing.value === null;
      const now = new Date().toISOString();
      const createdAt =
        existing.metadata?.createdAt || existing.metadata?.publishedAt || now;
      const existingTags = Array.isArray(existing.metadata?.tags)
        ? existing.metadata.tags
        : [];
      const tags = parsedTags === null ? existingTags : parsedTags.tags;
      const totals = existingUsage(existing.metadata);

      const metadata: PageMetadata = {
        title: toAsciiTitle(rawTitle),
        createdAt,
        updatedAt: now,
        publishedAt: now,
        tags,
        ...(totals.tokens > 0
          ? { tokens: totals.tokens, costInr: totals.costInr }
          : {}),
      };

      if (exceedsMetadataLimit(metadata)) {
        return badRequest("Page metadata exceeds the 1024 byte KV limit.");
      }

      // KV put() overwrites if the key exists — this gives us
      // "replace on same title" behavior automatically.
      await env.HTML_BIN.put(key, htmlContent, { metadata });

      const publicUrl = `${url.origin}/${key}`;
      return new Response(
        JSON.stringify({
          url: publicUrl,
          key,
          title: rawTitle,
          tags,
          isNew,
        }),
        { status: isNew ? 201 : 200, headers: { "Content-Type": "application/json" } }
      );
    }

    // --- PATCH: Update an existing page's HTML, title, or tags ---
    if (request.method === "PATCH") {
      if (!isAuthorized(request, env)) return unauthorized();

      const key = url.pathname.slice(1);
      if (!key) return badRequest("A page key is required.");

      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return badRequest("Request body must be valid JSON.");
      }

      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return badRequest("Request body must be a JSON object.");
      }

      const patch = body as { html?: unknown; title?: unknown; tags?: unknown };
      const hasHtml = "html" in patch;
      const hasTitle = "title" in patch;
      const hasTags = "tags" in patch;

      if (!hasHtml && !hasTitle && !hasTags) {
        return badRequest('Provide at least one of "html", "title", or "tags".');
      }

      if (hasHtml && (typeof patch.html !== "string" || patch.html.trim() === "")) {
        return badRequest('"html" must be a non-empty string.');
      }

      if (hasTitle && (typeof patch.title !== "string" || patch.title.trim() === "")) {
        return badRequest('"title" must be a non-empty string.');
      }

      const parsedTags = hasTags ? normalizeTags(patch.tags) : null;
      if (parsedTags && "error" in parsedTags) return badRequest(parsedTags.error);

      const existing = await env.HTML_BIN.getWithMetadata<PageMetadata>(key);
      if (existing.value === null) {
        return new Response(JSON.stringify({ error: "Not Found" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        });
      }

      const html = hasHtml ? (patch.html as string) : existing.value;

      // Title precedence: explicit title, then the incoming HTML's <title>,
      // then whatever title is already stored.
      const rawTitle =
        (hasTitle ? (patch.title as string) : null) ??
        (hasHtml ? extractTitle(html) : null) ??
        existing.metadata?.title ??
        extractTitle(html) ??
        key;

      const title = toAsciiTitle(rawTitle);
      const newKey = slugifyTitle(title);
      if (!newKey) {
        return badRequest("Title could not be converted to a valid URL key.");
      }

      // A title change renames the page, so the new key must be free.
      if (newKey !== key) {
        const collision = await env.HTML_BIN.get(newKey);
        if (collision !== null) {
          return new Response(
            JSON.stringify({
              error: `A page with the key "${newKey}" already exists.`,
            }),
            { status: 409, headers: { "Content-Type": "application/json" } }
          );
        }
      }

      const now = new Date().toISOString();
      const createdAt =
        existing.metadata?.createdAt || existing.metadata?.publishedAt || now;
      const existingTags = Array.isArray(existing.metadata?.tags)
        ? existing.metadata.tags!
        : [];

      const totals = existingUsage(existing.metadata);
      const metadata: PageMetadata = {
        title,
        createdAt,
        updatedAt: now,
        publishedAt: now,
        tags: parsedTags === null ? existingTags : parsedTags.tags,
        ...(totals.tokens > 0
          ? { tokens: totals.tokens, costInr: totals.costInr }
          : {}),
      };      if (exceedsMetadataLimit(metadata)) {
        return badRequest("Page metadata exceeds the 1024 byte KV limit.");
      }

      await env.HTML_BIN.put(newKey, html, { metadata });
      if (newKey !== key) await env.HTML_BIN.delete(key);

      return new Response(
        JSON.stringify({
          key: newKey,
          url: `${url.origin}/${newKey}`,
          title,
          tags: metadata.tags,
          updatedAt: now,
          renamed: newKey !== key,
        }),
        { headers: { "Content-Type": "application/json" } }
      );
    }

    // --- GET: Serve HTML by slug, or show the protected listing at root ---
    if (request.method === "GET") {
      const key = url.pathname.slice(1);

      // Root path → listing page (HTML or JSON via ?format=json)
      if (key === "") {
        // The listing exposes every stored page, so keep it behind Basic auth.
        // The browser caches these credentials and reuses them for DELETE.
        if (!isAuthorized(request, env)) return unauthorized();

        if (url.searchParams.get("format") === "json") {
          const pages = await listAllPages(env);
          return new Response(JSON.stringify({ count: pages.length, pages }), {
            headers: { "Content-Type": "application/json" },
          });
        }
        return renderListing(env, url.origin);
      }

      // Submission forms
      if (key === "submit") {
        return renderSubmitPage(url.origin);
      }

      if (key === "prompt") {
        return renderPromptPage(url.origin);
      }

      const htmlContent = await env.HTML_BIN.get(key);

      if (htmlContent) {
        return new Response(injectIconLinks(htmlContent, url.origin), {
          headers: {
            "Content-Type": "text/html;charset=UTF-8",
            "Cache-Control": "public, max-age=3600",
          },
        });
      }
    }

    // --- DELETE: Remove a page by slug ---
    if (request.method === "DELETE") {
      if (!isAuthorized(request, env)) return unauthorized();

      const key = url.pathname.slice(1);
      if (!key) {
        return new Response(
          JSON.stringify({ error: "A page key is required." }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        );
      }

      const existing = await env.HTML_BIN.get(key);
      if (existing === null) {
        return new Response(JSON.stringify({ error: "Not Found" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        });
      }

      await env.HTML_BIN.delete(key);
      return new Response(JSON.stringify({ deleted: true, key }), {
        headers: { "Content-Type": "application/json" },
      });
    }

    return new Response("Not Found", { status: 404 });
  },
};
