import 'server-only';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, parse, relative, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';

export const reportExportTtl = 15 * 60_000;
const jobId = /^[a-f0-9]{64}$/;
const schema = z.object({
  state: z.enum(['queued', 'working', 'ready', 'failed']),
  total: z.number().int().min(1).max(1000),
  complete: z.number().int().min(0).max(1000),
  expires: z.number().int().positive(),
});
export type ReportExportJob = z.infer<typeof schema>;

export async function reportExportDirectory() {
  const configured = process.env.DIIS_REPORT_EXPORT_DIR;
  if (!configured || !isAbsolute(configured) || configured === parse(configured).root) return null;
  await mkdir(configured, { recursive: true, mode: 0o700 });
  const root = await realpath(configured);
  const fromApp = relative(await realpath(process.cwd()), root);
  if (!fromApp || (!isAbsolute(fromApp) && fromApp !== '..' && !fromApp.startsWith('..' + sep))) return null;
  const folder = await stat(root);
  if (root === parse(root).root || !folder.isDirectory() ||
      (process.platform !== 'win32' && (folder.mode & 0o077) !== 0)) return null;
  return root;
}

export async function readExportFile(path: string) {
  try {
    return await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export async function writeExportFile(path: string, body: string | Buffer) {
  const temporary = join(dirname(path), randomUUID() + '.tmp');
  try {
    await writeFile(temporary, body, { flag: 'wx', mode: 0o600 });
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(temporary, path);
        break;
      } catch (error) {
        // Windows can briefly hold the old manifest open during a simultaneous status read.
        const code = (error as NodeJS.ErrnoException).code;
        if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EBUSY') || attempt >= 3) throw error;
        await delay(25 * (attempt + 1));
      }
    }
  } finally {
    await rm(temporary, { force: true });
  }
}

export function reportExportJobDirectory(root: string, id: string) {
  if (!jobId.test(id)) throw new Error('ID ekspor tidak valid');
  return join(root, id);
}

export async function reportExportStatus(folder: string) {
  const manifest = await readExportFile(join(folder, 'job.json'));
  return manifest ? schema.parse(JSON.parse(manifest.toString('utf8'))) : null;
}

export function saveReportExportStatus(folder: string, job: ReportExportJob) {
  return writeExportFile(join(folder, 'job.json'), JSON.stringify(job));
}

export async function pruneReportExports(root: string, active: ReadonlySet<string>) {
  const entries = await readdir(root, { withFileTypes: true });
  return (await Promise.all(entries.filter(entry => entry.isDirectory() && jobId.test(entry.name)).map(async entry => {
    const folder = reportExportJobDirectory(root, entry.name);
    if (active.has(folder)) return entry.name;
    const job = await reportExportStatus(folder);
    const expires = job ? job.expires : (await stat(folder)).mtimeMs + reportExportTtl;
    if (expires > Date.now()) return entry.name;
    await rm(folder, { force: true, recursive: true });
    return null;
  }))).filter(id => id !== null);
}
