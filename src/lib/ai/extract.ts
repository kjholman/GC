import JSZip from "jszip";
import ExcelJS from "exceljs";

/**
 * File types the platform accepts. PDFs and images go to the model natively
 * (it reads layout, charts and figures); Office formats are converted to text
 * server-side because the model API accepts PDF, image and text inputs.
 */
export const ACCEPTED = {
  "application/pdf": "pdf",
  "image/png": "image",
  "image/jpeg": "image",
  "image/webp": "image",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "text/csv": "text",
  "text/plain": "text",
  "text/markdown": "text",
} as const;

export type FileFamily = (typeof ACCEPTED)[keyof typeof ACCEPTED];

const EXTENSION_TYPES: Record<string, keyof typeof ACCEPTED> = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  csv: "text/csv",
  txt: "text/plain",
  md: "text/markdown",
};

/**
 * No app-imposed size limit beyond the model provider's own per-file ceiling
 * (Anthropic Files API: 500 MB). Large files are routed through the Files API.
 */
export const MAX_FILE_BYTES = 500 * 1024 * 1024;

export function resolveMimeType(filename: string, declared: string): keyof typeof ACCEPTED | null {
  if (declared in ACCEPTED) return declared as keyof typeof ACCEPTED;
  const ext = filename.split(".").pop()?.toLowerCase() ?? "";
  return EXTENSION_TYPES[ext] ?? null;
}

export function familyOf(mime: string): FileFamily | null {
  return (ACCEPTED as Record<string, FileFamily>)[mime] ?? null;
}

const decodeXml = (s: string) =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");

function textRuns(xml: string, tag: "a:t" | "w:t"): string[] {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "g");
  return [...xml.matchAll(re)].map((m) => decodeXml(m[1]));
}

/** A markdown table from rows of cells (the first row is the header). */
function mdTable(rows: string[][]): string {
  const width = Math.max(...rows.map((r) => r.length));
  const cell = (c: string | undefined) => (c ?? "").replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
  const line = (r: string[]) => `| ${Array.from({ length: width }, (_, i) => cell(r[i])).join(" | ")} |`;
  return [line(rows[0]), `|${" --- |".repeat(width)}`, ...rows.slice(1).map(line)].join("\n");
}

/** Rows of cell text from a DrawingML (PowerPoint) table. */
function pptTable(xml: string): string[][] {
  return [...xml.matchAll(/<a:tr\b[\s\S]*?<\/a:tr>/g)].map((tr) =>
    [...tr[0].matchAll(/<a:tc\b[\s\S]*?<\/a:tc>/g)].map((tc) => tc[0].split(/<\/a:p>/).map((p) => textRuns(p, "a:t").join("")).filter((t) => t.trim()).join(" ")),
  );
}

/**
 * The numbers behind a PowerPoint chart: each series with its categories and values.
 * Charts are pictures to a text reader, so without this their data would be lost.
 */
function chartData(xml: string): string | null {
  const title = (xml.match(/<c:title>[\s\S]*?<\/c:title>/)?.[0] ?? "").match(/<a:t>([\s\S]*?)<\/a:t>/g)?.map((t) => decodeXml(t.replace(/<\/?a:t>/g, ""))).join("") ?? "";
  const kind = xml.match(/<c:(bar|line|pie|area|scatter|doughnut|radar|bubble)Chart>/)?.[1] ?? "chart";
  const points = (block: string) =>
    [...block.matchAll(/<c:pt idx="(\d+)">\s*(?:<c:formatCode>[\s\S]*?<\/c:formatCode>\s*)?<c:v>([\s\S]*?)<\/c:v>/g)].map((m) => [Number(m[1]), decodeXml(m[2])] as const);
  const series = [...xml.matchAll(/<c:ser>([\s\S]*?)<\/c:ser>/g)].map((m) => {
    const ser = m[1];
    const name = (ser.match(/<c:tx>[\s\S]*?<\/c:tx>/)?.[0].match(/<c:v>([\s\S]*?)<\/c:v>/)?.[1] ?? "").trim();
    const cats = points(ser.match(/<c:(cat|xVal)>[\s\S]*?<\/c:(cat|xVal)>/)?.[0] ?? "");
    const vals = points(ser.match(/<c:(val|yVal)>[\s\S]*?<\/c:(val|yVal)>/)?.[0] ?? "");
    return { name: decodeXml(name), cats: new Map(cats), vals };
  });
  if (!series.length || !series.some((s) => s.vals.length)) return null;
  const catIdx = [...new Set(series.flatMap((s) => s.vals.map(([i]) => i)))].sort((a, b) => a - b);
  const rows = [["", ...series.map((s, n) => s.name || `Series ${n + 1}`)], ...catIdx.map((i) => [series[0].cats.get(i) ?? String(i + 1), ...series.map((s) => s.vals.find(([j]) => j === i)?.[1] ?? "")])];
  return `[Chart data: ${kind} chart${title ? `, "${title}"` : ""}]\n${mdTable(rows)}`;
}

async function pptxToText(buf: Buffer): Promise<string> {
  const zip = await JSZip.loadAsync(buf);
  const slideNo = (p: string) => Number(p.match(/(\d+)\.xml$/)?.[1] ?? 0);
  const slides = Object.keys(zip.files)
    .filter((p) => /^ppt\/slides\/slide\d+\.xml$/.test(p))
    .sort((a, b) => slideNo(a) - slideNo(b));
  const out: string[] = [];
  for (const path of slides) {
    const n = slideNo(path);
    const xml = await zip.file(path)!.async("string");
    // Tables are rendered as tables; the rest of the slide as paragraphs.
    const tables = [...xml.matchAll(/<a:tbl>[\s\S]*?<\/a:tbl>/g)].map((m) => pptTable(m[0])).filter((t) => t.length);
    const body = xml.replace(/<a:tbl>[\s\S]*?<\/a:tbl>/g, "");
    const paragraphs = body.split(/<\/a:p>/).map((p) => textRuns(p, "a:t").join("")).filter((t) => t.trim());
    // Charts on the slide, through its relationships file.
    const rels = (await zip.file(`ppt/slides/_rels/slide${n}.xml.rels`)?.async("string")) ?? "";
    const charts: string[] = [];
    for (const m of rels.matchAll(/Target="\.\.\/charts\/(chart\d+\.xml)"/g)) {
      const cx = await zip.file(`ppt/charts/${m[1]}`)?.async("string");
      const data = cx ? chartData(cx) : null;
      if (data) charts.push(data);
    }
    const notesFile = zip.file(`ppt/notesSlides/notesSlide${n}.xml`);
    const notes = notesFile ? textRuns(await notesFile.async("string"), "a:t").join(" ").trim() : "";
    out.push(
      [`--- Slide ${n} ---`, paragraphs.join("\n"), ...tables.map(mdTable), ...charts, notes ? `[Speaker notes] ${notes}` : ""].filter(Boolean).join("\n"),
    );
  }
  return out.join("\n\n");
}

async function docxToText(buf: Buffer): Promise<string> {
  const zip = await JSZip.loadAsync(buf);
  const xml = (await zip.file("word/document.xml")?.async("string")) ?? "";
  const para = (p: string) => textRuns(p, "w:t").join("");
  // Paragraphs and tables in document order; tables keep their rows and columns.
  const out: string[] = [];
  for (const m of xml.matchAll(/<w:tbl>[\s\S]*?<\/w:tbl>|<w:p[ >][\s\S]*?<\/w:p>/g)) {
    if (m[0].startsWith("<w:tbl>")) {
      const rows = [...m[0].matchAll(/<w:tr[ >][\s\S]*?<\/w:tr>/g)].map((tr) =>
        [...tr[0].matchAll(/<w:tc>[\s\S]*?<\/w:tc>/g)].map((tc) => tc[0].split(/<\/w:p>/).map(para).filter((t) => t.trim()).join(" ")),
      ).filter((r) => r.some((c) => c.trim()));
      if (rows.length) out.push(mdTable(rows));
    } else {
      const t = para(m[0]);
      if (t.trim()) out.push(t);
    }
  }
  return out.join("\n");
}

/** Spreadsheet column letters: 1 -> A, 27 -> AA. */
const colLetter = (n: number) => {
  let s = "";
  for (let x = n; x > 0; x = Math.floor((x - 1) / 26)) s = String.fromCharCode(65 + ((x - 1) % 26)) + s;
  return s;
};

/** Rows per sheet sent in full; the rest are summarised, so one large export can't crowd out the deck. */
const MAX_SHEET_ROWS = 1500;

async function xlsxToText(buf: Buffer): Promise<string> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as unknown as ArrayBuffer);
  const out: string[] = [];
  const show = (cell: ExcelJS.Cell): string => {
    const v = cell.value as unknown;
    const fmt = cell.numFmt ?? "";
    const num = (n: number) => (/%/.test(fmt) ? `${+(n * 100).toFixed(2)}%` : /[$€£]/.test(fmt) ? `${fmt.match(/[$€£]/)![0]}${n.toLocaleString("en-US")}` : String(n));
    if (v && typeof v === "object" && "formula" in (v as object)) {
      const f = v as { formula: string; result?: unknown };
      return `${typeof f.result === "number" ? num(f.result) : (f.result ?? "")} {=${f.formula}}`;
    }
    if (v && typeof v === "object" && "sharedFormula" in (v as object)) {
      const f = v as { result?: unknown };
      return typeof f.result === "number" ? num(f.result) : String(f.result ?? "");
    }
    if (v instanceof Date) return v.toISOString().slice(0, 10);
    if (v && typeof v === "object" && "richText" in (v as object)) return (v as { richText: { text: string }[] }).richText.map((r) => r.text).join("");
    if (v && typeof v === "object" && "text" in (v as object)) return String((v as { text: unknown }).text);
    if (typeof v === "number") return num(v);
    return v == null ? "" : String(v);
  };
  wb.eachSheet((sheet) => {
    const rows: { n: number; cells: string[] }[] = [];
    let width = 0;
    sheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
      const cells: string[] = [];
      row.eachCell({ includeEmpty: true }, (cell, col) => {
        cells[col - 1] = show(cell);
      });
      if (cells.some((c) => c?.trim())) {
        rows.push({ n: rowNumber, cells });
        width = Math.max(width, cells.length);
      }
    });
    const hidden = sheet.state && sheet.state !== "visible" ? " (hidden sheet)" : "";
    if (!rows.length) {
      out.push(`--- Sheet: ${sheet.name}${hidden} (empty) ---`);
      return;
    }
    // Columns that are empty throughout are dropped; the rest keep their spreadsheet letters.
    const used = Array.from({ length: width }, (_, i) => i).filter((i) => rows.some((r) => r.cells[i]?.trim()));
    const shown = rows.slice(0, MAX_SHEET_ROWS);
    out.push(
      `--- Sheet: ${sheet.name}${hidden}: ${rows.length} rows, columns ${used.map((i) => colLetter(i + 1)).join(", ")} ---`,
      mdTable([["Row", ...used.map((i) => colLetter(i + 1))], ...shown.map((r) => [String(r.n), ...used.map((i) => r.cells[i] ?? "")])]),
      ...(rows.length > shown.length ? [`(${rows.length - shown.length} further rows not shown, rows ${rows[shown.length].n} to ${rows[rows.length - 1].n}.)`] : []),
    );
    const merges = (sheet.model as { merges?: string[] }).merges ?? [];
    if (merges.length) out.push(`Merged cells: ${merges.slice(0, 40).join(", ")}`);
  });
  return out.join("\n");
}

/** Returns extracted text for non-native formats, or null for PDF/images. */
export async function extractText(buf: Buffer, mime: string): Promise<string | null> {
  switch (familyOf(mime)) {
    case "pptx":
      return pptxToText(buf);
    case "docx":
      return docxToText(buf);
    case "xlsx":
      return xlsxToText(buf);
    case "text":
      return buf.toString("utf8");
    default:
      return null;
  }
}
