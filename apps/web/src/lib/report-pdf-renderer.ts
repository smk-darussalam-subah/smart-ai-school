import 'server-only';
import { execFile } from 'node:child_process';
import { readFile, realpath, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);

// Next can load the PDF and ZIP handlers as separate route bundles in one process.
type RendererSlot = { busy: boolean; nextZip?: () => void };
const runtime = globalThis as typeof globalThis & { diisReportRenderer?: RendererSlot };
const renderer = runtime.diisReportRenderer ??= { busy: false };

export class ReportRendererBusy extends Error {}

async function acquireRenderer(waitForZip: boolean) {
  if (!renderer.busy) {
    renderer.busy = true;
    return;
  }
  if (!waitForZip || renderer.nextZip) throw new ReportRendererBusy();
  await new Promise<void>(resume => { renderer.nextZip = resume; });
}

function releaseRenderer() {
  const next = renderer.nextZip;
  renderer.nextZip = undefined;
  if (next) next();
  else renderer.busy = false;
}

export const reportDocumentQuery = {
  year: /^\d{4}\/\d{4}$/,
  uuid: /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i,
  version: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/,
};

export function reportPdfConfiguration() {
  const executable = process.env.DIIS_REPORT_CHROMIUM_PATH;
  const origin = process.env.DIIS_REPORT_WEB_ORIGIN;
  if (!executable || !origin) return null;
  try {
    const url = new URL(origin);
    return url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.origin === origin
      ? { executable, origin } : null;
  } catch {
    return null;
  }
}

export async function readOfficialPrintPage(params: URLSearchParams, cookie: string) {
  const configuration = reportPdfConfiguration();
  if (!configuration) throw new Error('Renderer PDF lokal belum dikonfigurasi');
  const request = await fetch(`${configuration.origin}/rapor/cetak?${params}`, {
    headers: { cookie, accept: 'text/html' }, cache: 'no-store', redirect: 'manual', signal: AbortSignal.timeout(12_000),
  });
  if (!request.ok) throw new Error('Versi atau cakupan rapor berubah');
  const page = await request.text();
  if (page.length > 3_000_000 ||
      !page.includes(`data-official-report="${params.get('reportId')}"`) ||
      !page.includes(`data-official-version="${params.get('version')}"`)) {
    throw new Error('Naskah resmi tidak cocok dengan permintaan');
  }
  return { configuration, page };
}

export async function renderOfficialReportPdf(
  params: URLSearchParams,
  cookie: string,
  options?: { waitForZip: boolean },
) {
  const { configuration, page } = await readOfficialPrintPage(params, cookie);
  await acquireRenderer(options?.waitForZip ?? false);
  try {
    return await printReportPdf(configuration, page);
  } finally {
    releaseRenderer();
  }
}

async function printReportPdf(configuration: { executable: string; origin: string }, page: string) {
  const root = await realpath(tmpdir());
  const directory = await mkdtemp(join(root, 'diis-report-pdf-'));
  try {
    const source = join(directory, 'rapor.html');
    const result = join(directory, 'rapor.pdf');
    const html = page.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
      .replace(/<head([^>]*)>/i, `<head$1><base href="${configuration.origin}/"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline' ${configuration.origin}; img-src data: ${configuration.origin}; font-src ${configuration.origin}">`);
    await writeFile(source, html, { mode: 0o600 });
    await run(configuration.executable, [
      '--headless', '--disable-gpu', '--disable-extensions', '--disable-background-networking',
      '--no-first-run', '--no-pdf-header-footer',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
      `--user-data-dir=${join(directory, 'profile')}`, `--print-to-pdf=${result}`, pathToFileURL(source).href,
    ], { windowsHide: true, timeout: 20_000, killSignal: 'SIGKILL' });
    const pdf = await readFile(result);
    if (pdf.length > 6_000_000 || !pdf.subarray(0, 8).toString().startsWith('%PDF-') ||
        !pdf.subarray(-24).toString().includes('%%EOF')) throw new Error('Hasil PDF tidak valid');
    const paper = [...pdf.toString('latin1').matchAll(/\/MediaBox\s*\[0\s+0\s+([0-9.]+)\s+([0-9.]+)\]/g)];
    if (paper.length === 0 || paper.some(box => Math.abs(Number(box[1]) - 595.28) > 2 ||
        Math.abs(Number(box[2]) - 841.89) > 2)) throw new Error('Ukuran halaman PDF tidak sesuai A4');
    return pdf;
  } finally {
    if (dirname(directory) === root) await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}
