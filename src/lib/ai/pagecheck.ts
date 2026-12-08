import "server-only";
import { lookup } from "node:dns/promises";
import net from "node:net";
import { extractText as pdfText, getDocumentProxy } from "unpdf";
import type { Memo } from "./schema";
import { quoteFound, type Issue } from "./verify";

/**
 * Checks web quotes against the pages themselves.
 *
 * The research notes are written by the model, so matching a memo's quote against
 * them proves only that the model was consistent, not that the source says it. Here
 * the server fetches every page the evidence ledger quotes and looks for the quote on
 * the page. A quote that is not there is reported, and a claim marked verified on the
 * strength of it is downgraded. Pages that cannot be fetched (paywalls, sites that
 * block automated requests) are counted, never treated as a failure of the memo.
 *
 * Safety: only public http(s) addresses on the standard ports are fetched; addresses
 * that resolve to private, loopback or link-local networks are refused, also after
 * each redirect. Responses are capped at 5 MB and 12 seconds. PAGE_CHECKS=false
 * switches this off.
 */

export function pageChecksEnabled() {
  return (process.env.PAGE_CHECKS ?? "true") !== "false";
}

const TIMEOUT_MS = 12_000;
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const MAX_PAGES = 40;
const CONCURRENCY = 4;
const UA = "Mozilla/5.0 (compatible; GAIA-analyst/1.0; source verification)";

export type PageResult = { ok: true; text: string } | { ok: false; reason: string };

export function privateIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v.startsWith("::ffff:")) return privateIp(v.slice(7));
  return v === "::" || v === "::1" || v.startsWith("fc") || v.startsWith("fd") || v.startsWith("fe8") || v.startsWith("fe9") || v.startsWith("fea") || v.startsWith("feb");
}

/** Refuses anything but a public http(s) address on the standard port. */
async function assertPublic(u: URL) {
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("not a web address");
  if (u.port && u.port !== "80" && u.port !== "443") throw new Error("non-standard port");
  if (u.username || u.password) throw new Error("credentials in address");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const addrs = net.isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
  if (!addrs.length || addrs.some((a) => privateIp(a.address))) throw new Error("not a public address");
}

const decode = (s: string) =>
  s
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));

export function htmlText(html: string): string {
  return decode(
    html
      .replace(/<(script|style|noscript|svg|template)[\s\S]*?<\/\1>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<br\s*\/?>|<\/(p|div|li|h[1-6]|tr|td|th|section|article)>/gi, "\n")
      .replace(/<[^>]+>/g, " "),
  ).replace(/[ \t]+/g, " ");
}

async function readCapped(res: Response): Promise<Uint8Array> {
  const reader = res.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_BYTES) {
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(Math.min(size, MAX_BYTES));
  let at = 0;
  for (const c of chunks) {
    out.set(c.subarray(0, out.length - at), at);
    at += c.length;
    if (at >= out.length) break;
  }
  return out;
}

const cache = new Map<string, { at: number; result: PageResult }>();
const CACHE_MS = 60 * 60 * 1000;

/** The readable text of a public web page or PDF, or why it could not be read. */
export async function fetchPage(url: string): Promise<PageResult> {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.result;
  const result = await fetchUncached(url).catch((err): PageResult => ({ ok: false, reason: err instanceof Error ? err.message.slice(0, 120) : "could not be read" }));
  if (cache.size > 500) cache.delete(cache.keys().next().value!);
  cache.set(url, { at: Date.now(), result });
  return result;
}

async function fetchUncached(url: string): Promise<PageResult> {
  let u = new URL(url);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await assertPublic(u);
    const res = await fetch(u, {
      redirect: "manual",
      headers: { "user-agent": UA, accept: "text/html,application/xhtml+xml,application/pdf,text/plain;q=0.9,*/*;q=0.5" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      u = new URL(res.headers.get("location")!, u);
      continue;
    }
    if (res.status === 401 || res.status === 402 || res.status === 403 || res.status === 429) return { ok: false, reason: `the site refused automated reading (${res.status})` };
    if (!res.ok) return { ok: false, reason: `the page answered ${res.status}` };
    const type = res.headers.get("content-type") ?? "";
    const body = await readCapped(res);
    if (/pdf/i.test(type) || (body[0] === 0x25 && body[1] === 0x50 && body[2] === 0x44 && body[3] === 0x46)) {
      const pdf = await getDocumentProxy(body);
      const { text } = await pdfText(pdf, { mergePages: true });
      return { ok: true, text: text as string };
    }
    const raw = new TextDecoder().decode(body);
    return { ok: true, text: /html|xml/i.test(type) || /<html|<body/i.test(raw.slice(0, 2000)) ? htmlText(raw) : raw };
  }
  return { ok: false, reason: "too many redirects" };
}

const URL_RE = /https?:\/\/[^\s"'<>)\]]+/;

export type PageCheck = { id: string; url: string; status: "found" | "not_found" | "unreachable"; reason?: string };
export type PageCheckSummary = { checked: number; found: number; notFound: number; unreachable: number };

/** Evidence items quoting a web page: the ones worth fetching. */
function webQuoted(memo: Memo) {
  return (memo.evidence ?? []).flatMap((e) => {
    const url = e.sourceRef.match(URL_RE)?.[0]?.replace(/[.,;]+$/, "");
    return url && e.quote && e.quote.trim().split(/\s+/).length >= 5 && e.status !== "INFERENCE" ? [{ e, url }] : [];
  });
}

async function pool<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

/** Whether one quote appears on its page. */
export async function quoteOnPage(url: string, quote: string): Promise<PageCheck["status"] | { status: "unreachable"; reason: string }> {
  const page = await fetchPage(url);
  if (!page.ok) return { status: "unreachable", reason: page.reason };
  // A page whose content is drawn by script arrives nearly empty: it cannot be judged.
  if (page.text.replace(/\s+/g, " ").trim().length < 400) return { status: "unreachable", reason: "the page has no readable text without a browser" };
  return quoteFound(quote, page.text) ? "found" : "not_found";
}

/**
 * Fetches the pages the memo quotes and checks each quote. Claims marked verified whose
 * quote is not on the page are downgraded to needing verification, and each missing
 * quote is reported as an issue.
 */
export async function checkQuotesOnPages(memo: Memo): Promise<{ memo: Memo; checks: PageCheck[]; issues: Issue[]; summary: PageCheckSummary }> {
  const items = webQuoted(memo).slice(0, MAX_PAGES);
  const checks = await pool(items, CONCURRENCY, async ({ e, url }): Promise<PageCheck> => {
    const r = await quoteOnPage(url, e.quote!);
    return typeof r === "string" ? { id: e.id, url, status: r } : { id: e.id, url, status: "unreachable", reason: r.reason };
  });
  const missing = new Map(checks.filter((c) => c.status === "not_found").map((c) => [c.id, c]));
  // A missing quote behind a score is serious (it forces a correction); elsewhere it is a warning.
  const behindScore = new Set((memo.scorecard ?? []).flatMap((s) => (s.evidenceIds ?? []).map((x) => x.replace(/[[\]\s]/g, "").toUpperCase())));
  const issues: Issue[] = [];
  const evidence = memo.evidence.map((e) => {
    const c = missing.get(e.id);
    if (!c) return e;
    issues.push({
      location: `evidence ${e.id}`,
      excerpt: (e.quote ?? "").slice(0, 300),
      problem: "MISQUOTED",
      severity: e.status === "VERIFIED_IN_SOURCE" && behindScore.has(e.id.trim().toUpperCase()) ? "HIGH" : "MEDIUM",
      explanation: `GAIA fetched ${c.url} and this quote is not on the page.`,
      correction: "Quote the page exactly, cite the page the quote actually comes from, or mark the claim NEEDS_VERIFICATION.",
      origin: "automated",
    });
    return e.status === "VERIFIED_IN_SOURCE" ? { ...e, status: "NEEDS_VERIFICATION" as const } : e;
  });
  return {
    memo: { ...memo, evidence },
    checks,
    issues,
    summary: {
      checked: checks.length,
      found: checks.filter((c) => c.status === "found").length,
      notFound: missing.size,
      unreachable: checks.filter((c) => c.status === "unreachable").length,
    },
  };
}
