import "server-only";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * PowerPoint and Word files as PDF, so the model sees every slide and page as an image
 * (pictures, diagrams, plots pasted as images, layout) as well as its text.
 *
 * Uses LibreOffice in headless mode on the server (`soffice`, or SOFFICE_PATH). Each
 * conversion runs with its own temporary profile so conversions can run in parallel,
 * is capped at 2 minutes, and its files are deleted afterwards. Results are cached in
 * memory by content hash. If LibreOffice is missing or a conversion fails, the caller
 * reads the file as text, exactly as before. OFFICE_TO_PDF=false switches this off.
 */

const TIMEOUT_MS = 120_000;
const MAX_INPUT_BYTES = 150 * 1024 * 1024;
const cache = new Map<string, Uint8Array>();
const CACHE_BYTES = 400 * 1024 * 1024;
let cacheSize = 0;

let available: Promise<boolean> | null = null;
const soffice = () => process.env.SOFFICE_PATH || "soffice";

export function officeToPdfEnabled(): Promise<boolean> {
  if ((process.env.OFFICE_TO_PDF ?? "true") === "false") return Promise.resolve(false);
  available ??= new Promise((resolve) => execFile(soffice(), ["--version"], { timeout: 20_000 }, (err) => resolve(!err)));
  return available;
}

/** Only one conversion per file content at a time, and a few at once in total. */
const inflight = new Map<string, Promise<Uint8Array | null>>();
let running = 0;
const queue: (() => void)[] = [];
const MAX_PARALLEL = 2;
async function slot<T>(fn: () => Promise<T>): Promise<T> {
  if (running >= MAX_PARALLEL) await new Promise<void>((r) => queue.push(r));
  running++;
  try {
    return await fn();
  } finally {
    running--;
    queue.shift()?.();
  }
}

/** The file converted to PDF, or null if it cannot be converted. */
export async function officeToPdf(data: Uint8Array, ext: "pptx" | "docx"): Promise<Uint8Array | null> {
  // Office files are zip archives; anything else would be converted as plain text.
  if (data.length < 4 || data[0] !== 0x50 || data[1] !== 0x4b) return null;
  if (data.length > MAX_INPUT_BYTES || !(await officeToPdfEnabled())) return null;
  const key = createHash("sha256").update(data).digest("hex");
  const hit = cache.get(key);
  if (hit) return hit;
  const pending = inflight.get(key);
  if (pending) return pending;
  const job = slot(() => convert(data, ext))
    .then((pdf) => {
      if (pdf) {
        cache.set(key, pdf);
        cacheSize += pdf.length;
        for (const [k, v] of cache) {
          if (cacheSize <= CACHE_BYTES) break;
          cache.delete(k);
          cacheSize -= v.length;
        }
      }
      return pdf;
    })
    .catch((err) => {
      console.warn(`[officepdf] conversion failed: ${err instanceof Error ? err.message.slice(0, 200) : String(err)}`);
      return null;
    })
    .finally(() => inflight.delete(key));
  inflight.set(key, job);
  return job;
}

async function convert(data: Uint8Array, ext: string): Promise<Uint8Array | null> {
  const dir = await mkdtemp(path.join(tmpdir(), "gaia-office-"));
  try {
    const input = path.join(dir, `in.${ext}`);
    await writeFile(input, data);
    const profile = `file://${path.join(dir, `profile-${randomUUID()}`)}`;
    await new Promise<void>((resolve, reject) =>
      execFile(
        soffice(),
        [`-env:UserInstallation=${profile}`, "--headless", "--norestore", "--nolockcheck", "--convert-to", "pdf", "--outdir", dir, input],
        { timeout: TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
        (err) => (err ? reject(err) : resolve()),
      ),
    );
    const pdf = await readFile(path.join(dir, "in.pdf")).catch(() => null);
    return pdf && pdf.length > 0 ? new Uint8Array(pdf) : null;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
