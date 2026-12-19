import { createHash } from 'node:crypto';
import { mkdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { getServerSession } from 'next-auth';
import { NextRequest } from 'next/server';
import { apiFetchResult } from '@/lib/api';
import { authOptions } from '@/lib/auth';
import {
  pruneReportExports, readExportFile, reportExportDirectory, reportExportJobDirectory, reportExportStatus,
  reportExportTtl, saveReportExportStatus, writeExportFile, type ReportExportJob,
} from '@/lib/report-export-store';
import { renderOfficialReportPdf, reportDocumentQuery, reportPdfConfiguration } from '@/lib/report-pdf-renderer';
import { reportZip } from '@/lib/report-zip';

export const runtime = 'nodejs';

type Roster = { reports: Array<{ id: string; studentId: string; updatedAt: string }> };
const active = new Set<string>();
let admission: Promise<unknown> = Promise.resolve();
let cleanup: ReturnType<typeof setInterval> | undefined;
const headers = { 'Cache-Control': 'private, no-store' };
// Re-render stored PDF parts and ZIPs when the printed document format changes.
const reportExportFormatVersion = 2;
const status = (job: ReportExportJob, id: string) => ({ id, state: job.state, complete: job.complete, total: job.total });
const reply = (message: string, status: number) => Response.json({ message }, { status, headers });

function serialize<T>(operation: () => Promise<T>) {
  const next = admission.then(operation);
  admission = next.catch(() => undefined);
  return next;
}

async function authorize(request: NextRequest) {
  const session = await getServerSession(authOptions);
  if (!session?.accessToken || !session.keycloakId) return { error: reply('Silakan masuk kembali.', 401) } as const;
  const input = request.nextUrl.searchParams;
  const classId = input.get('classId');
  const year = input.get('year');
  const semester = input.get('semester');
  if (!classId || !year || !semester || !reportDocumentQuery.uuid.test(classId) ||
      !reportDocumentQuery.year.test(year) || !['1', '2'].includes(semester)) {
    return { error: reply('Rombel dan periode tidak valid.', 400) } as const;
  }
  const actorId = session.keycloakId;
  const token = session.accessToken;
  const load = () => apiFetchResult<Roster>('/report-cards/export/roster', token, { classId, academicYear: year, semester });
  const hash = (roster: Roster) => createHash('sha256')
    .update(JSON.stringify([reportExportFormatVersion, actorId, classId, year, semester, roster.reports])).digest('hex');
  const roster = await load();
  if (roster.status !== 'success') return { error: reply('Ekspor belum tersedia. Periksa izin dan kelengkapan rombel.',
    roster.httpStatus ?? 503) } as const;
  const digest = hash(roster.data);
  const cookie = request.headers.get('cookie');
  if (!cookie) return { error: reply('Silakan masuk kembali.', 401) } as const;
  return { roster: roster.data.reports, digest, year, semester, cookie, verify: async () => {
    const current = await load();
    return current.status === 'success' && hash(current.data) === digest;
  } } as const;
}

type Authorized = Exclude<Awaited<ReturnType<typeof authorize>>, { error: Response }>;
const archiveFile = (folder: string) => join(folder, 'rombel.zip');
const partFile = (folder: string, index: number) => join(folder, `bagian-${index}.pdf`);

function start(folder: string, job: ReportExportJob, auth: Authorized) {
  active.add(folder);
  job.state = 'working';
  void render(folder, job, auth).catch(() => undefined).finally(() => active.delete(folder));
}

async function render(folder: string, job: ReportExportJob, auth: Authorized) {
  try {
    job.expires = Date.now() + reportExportTtl;
    await saveReportExportStatus(folder, job);
    const archiveExists = await stat(archiveFile(folder)).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false;
      throw error;
    });
    if (!archiveExists) {
      const pdfs: Buffer[] = [];
      let bytes = 0;
      for (const [index, row] of auth.roster.entries()) {
        const file = partFile(folder, index);
        const stored = await readExportFile(file);
        const pdf = stored ?? await renderOfficialReportPdf(new URLSearchParams({
          reportId: row.id, studentId: row.studentId, version: row.updatedAt, year: auth.year, semester: auth.semester,
        }), auth.cookie, { waitForZip: true });
        bytes += pdf.length;
        if (bytes > 48 * 1024 * 1024) throw new Error('Arsip melebihi batas ukuran');
        if (!stored) await writeExportFile(file, pdf);
        pdfs.push(pdf);
        job.complete = pdfs.length;
        job.expires = Date.now() + reportExportTtl;
        await saveReportExportStatus(folder, job);
      }
      if (!await auth.verify()) throw new Error('Versi atau mandat ekspor berubah');
      await writeExportFile(archiveFile(folder), reportZip(pdfs));
    } else if (!await auth.verify()) {
      throw new Error('Versi atau mandat ekspor berubah');
    }

    job.state = 'ready';
    job.complete = job.total;
    job.expires = Date.now() + reportExportTtl;
    await saveReportExportStatus(folder, job);
    await Promise.allSettled(auth.roster.map((_, index) => rm(partFile(folder, index), { force: true })));
  } catch {
    job.state = 'failed';
    job.expires = Date.now() + reportExportTtl;
    await saveReportExportStatus(folder, job);
  }
}

async function getFolder(id: string) {
  const root = await reportExportDirectory();
  if (!root) return null;
  cleanup ??= setInterval(() => {
    void serialize(() => pruneReportExports(root, active)).catch(() => undefined);
  }, 60_000).unref();
  return { root, folder: reportExportJobDirectory(root, id) };
}

export async function POST(request: NextRequest) {
  if (!reportPdfConfiguration()) return reply('Renderer ekspor rombel belum tersedia.', 503);
  const auth = await authorize(request);
  if ('error' in auth) return auth.error;
  const retryId = request.nextUrl.searchParams.get('id');
  if (retryId !== null && retryId !== auth.digest) {
    return reply('Daftar atau versi rapor berubah. Mulai ekspor baru.', 409);
  }
  try {
    const location = await getFolder(auth.digest);
    if (!location) return reply('Penyimpanan ekspor rombel belum tersedia.', 503);
    return await serialize(async () => {
      const available = await pruneReportExports(location.root, active);
      const current = await reportExportStatus(location.folder);
      if (retryId !== null && !current) {
        return reply('Masa simpan ekspor berakhir. Mulai ekspor baru.', 409);
      }
      if (current?.state === 'ready' || (current && active.has(location.folder))) {
        return Response.json(status(current, auth.digest), { headers });
      }
      if (active.size || (available.length >= 4 && !current)) {
        return reply('Ekspor lain sedang diproses. Coba lagi sebentar.', 429);
      }
      const job: ReportExportJob = current ?? { state: 'queued', complete: 0, total: auth.roster.length,
        expires: Date.now() + reportExportTtl };
      await mkdir(location.folder, { recursive: true, mode: 0o700 });
      await saveReportExportStatus(location.folder, job);
      start(location.folder, job, auth);
      return Response.json(status(job, auth.digest), { status: 202, headers });
    });
  } catch {
    return reply('Penyimpanan ekspor sementara tidak tersedia.', 503);
  }
}

export async function GET(request: NextRequest) {
  const auth = await authorize(request);
  if ('error' in auth) return auth.error;
  const requestedId = request.nextUrl.searchParams.get('id');
  const download = request.nextUrl.searchParams.has('download');
  if (requestedId !== auth.digest && (requestedId !== null || download)) {
    return reply('Daftar atau versi rapor berubah. Mulai ekspor baru.', 409);
  }
  try {
    const location = await getFolder(auth.digest);
    if (!location) return reply('Penyimpanan ekspor rombel belum tersedia.', 503);
    return await serialize(async () => {
      const job = await reportExportStatus(location.folder);
      if (!job || (job.expires < Date.now() && !active.has(location.folder))) {
        return requestedId === null ? Response.json(null, { headers })
          : reply('Masa simpan ekspor berakhir. Mulai ulang berdasarkan daftar terbaru.', 409);
      }
      if (download) {
        if (job.state !== 'ready') return reply('ZIP belum siap.', 409);
        const zip = await readExportFile(archiveFile(location.folder));
        if (!zip) return reply('Berkas ZIP sementara tidak tersedia.', 503);
        return new Response(new Uint8Array(zip), { headers: { ...headers, 'Content-Type': 'application/zip',
          'Content-Disposition': 'attachment; filename="Rapor-rombel.zip"' } });
      }
      if ((job.state === 'queued' || job.state === 'working') && !active.size && reportPdfConfiguration()) {
        start(location.folder, job, auth);
      }
      return Response.json(status(job, auth.digest), { headers });
    });
  } catch {
    return reply('Penyimpanan ekspor sementara tidak tersedia.', 503);
  }
}
