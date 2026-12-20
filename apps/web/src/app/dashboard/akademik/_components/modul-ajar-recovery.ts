import { z } from 'zod';

export const RETIRED_WEB_VERSION = 'DIIS_WEB_VERSION_RETIRED';
const STORAGE_KEY = 'diis:modul-ajar-version-recovery';
const MAX_AGE = 30 * 60 * 1000;

const text = z.string().optional();
const optionalNumber = z.number().nullish();
const recoverySchema = z.object({
  version: z.literal(1),
  viewerId: z.string().min(1),
  academicYear: z.string().min(1),
  semester: z.number().int().min(1).max(2),
  expiresAt: z.number(),
  target: z.object({ id: z.string().uuid(), updatedAt: z.string().nullable() }).nullable(),
  requestId: z.string().uuid().optional(),
  title: z.string(),
  subject: z.string(),
  classId: z.string(),
  step: z.number().int().min(1).max(11),
  body: z.object({
    fase: text, pengembang: text, jpAllocation: optionalNumber, kktp: optionalNumber,
    cp: text, kompetensiAwal: text, tp: z.array(z.string()).optional(), atpUraian: text,
    atp: z.array(z.object({ tpRef: text, indikator: text })).optional(),
    profilDimensi: z.array(z.string()).optional(), profilUraian: text, sarana: text, target: text, model: text,
    kegiatan: z.array(z.object({
      pertemuan: text, deskripsi: text, pendahuluan: text, inti: text, penutup: text, diferensiasi: text,
    })).optional(),
    asesmen: text, asesmenDiagnostik: text, asesmenFormatif: text, asesmenSumatif: text,
    pengayaan: text, remedial: text, refleksi: text, refleksiGuru: text, refleksiSiswa: text,
    lampiran: text, lampiranUrl: text, durasiMenit: optionalNumber,
  }),
});

export type ModulAjarRecovery = z.infer<typeof recoverySchema>;
type Scope = Pick<ModulAjarRecovery, 'viewerId' | 'academicYear' | 'semester'>;
type Draft = Omit<ModulAjarRecovery, keyof Scope | 'version' | 'expiresAt'>;

export function isRetiredWebVersion(error: unknown): boolean {
  return error instanceof Error && error.message === RETIRED_WEB_VERSION;
}

export function storeModulAjarRecovery(scope: Scope, draft: Draft): boolean {
  try {
    const snapshot = recoverySchema.parse({ ...draft, ...scope, version: 1, expiresAt: Date.now() + MAX_AGE });
    const serialized = JSON.stringify(snapshot);
    const storage = window.sessionStorage;
    storage.setItem(STORAGE_KEY, serialized);
    return storage.getItem(STORAGE_KEY) === serialized;
  } catch {
    return false;
  }
}

export function readModulAjarRecovery(scope: Scope): ModulAjarRecovery | null {
  try {
    const storage = window.sessionStorage;
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const result = recoverySchema.safeParse(JSON.parse(raw));
    if (!result.success || result.data.expiresAt <= Date.now() || result.data.viewerId !== scope.viewerId) {
      storage.removeItem(STORAGE_KEY);
      return null;
    }
    if (result.data.academicYear !== scope.academicYear || result.data.semester !== scope.semester) return null;
    return result.data;
  } catch {
    clearModulAjarRecovery();
    return null;
  }
}

export function clearModulAjarRecovery(): void {
  try {
    window.sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // Storage can be disabled after a successful save.
  }
}
