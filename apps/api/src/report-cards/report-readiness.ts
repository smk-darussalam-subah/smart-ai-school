import { isDeepStrictEqual } from 'node:util';
import type { Prisma } from '@prisma/client';
import { reportDescriptions } from './report-descriptions';
import { reportAttendanceForRead } from './report-jp-annex';

type ReportIdentity = Parameters<typeof reportAttendanceForRead>[1];
type Json = Prisma.JsonValue;
const asObject = (value: Json | undefined): Prisma.JsonObject | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? value : null;
const isCount = (value: Json | undefined): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isScore = (value: Json | undefined): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;

export const REPORT_DOCUMENT_VERSION = 1;
export const reportSchoolSelect = {
  name: true, address: true, email: true, phone: true, website: true, logoUrl: true, headmasterName: true,
} as const;

export type ReportFinding = {
  code: string;
  severity: 'block' | 'warning';
  title: string;
  detail: string;
  owner: string;
  action: string;
};
export type ReportSourceIdentity = {
  name: string;
  nis: string;
  nisn?: string | null;
  nisnRevision?: number;
  className: string;
  homeroom: string | null;
};

export function blockingFinding(code: string, title: string, detail: string, owner: string, action: string): ReportFinding {
  return { code, severity: 'block', title, detail, owner, action };
}

export function reportJpSummary(value: Json, identity: ReportIdentity) {
  const annex = asObject(asObject(reportAttendanceForRead(value, identity))?.jp);
  const totals = asObject(annex?.totals);
  if (annex?.version !== 1 || annex.unit !== 'student_session_jp' || !Array.isArray(annex.sessions) || !totals) return null;
  const { expected, recorded, unknown, hadir, izin, sakit, alpha } = totals;
  if (![expected, recorded, unknown, hadir, izin, sakit, alpha].every(isCount)) return null;
  if (!isCount(expected) || !isCount(recorded) || !isCount(unknown) || !isCount(hadir) ||
      !isCount(izin) || !isCount(sakit) || !isCount(alpha) ||
      recorded !== hadir + izin + sakit + alpha || expected !== recorded + unknown) return null;
  return { expected, recorded, unknown, hadir, izin, sakit, alpha };
}

export function reportDocument(value: Json) {
  const document = asObject(asObject(value)?.document);
  const school = asObject(document?.school);
  if (document?.version !== REPORT_DOCUMENT_VERSION) return null;
  const text = (source: Json | undefined) => typeof source === 'string' && source.trim() ? source.trim() : null;
  const cocurricular = asObject(document.cocurricular);
  return {
    parentName: text(document.parentName),
    signingPlace: text(document.signingPlace),
    nisn: typeof document.nisn === 'string' && /^\d{10}$/.test(document.nisn) ? document.nisn : null,
    cocurricular: isScore(cocurricular?.score)
      ? { score: cocurricular.score, description: text(cocurricular.description) } : null,
    school: school ? {
      name: text(school.name), address: text(school.address), email: text(school.email),
      phone: text(school.phone), website: text(school.website), logoUrl: text(school.logoUrl),
      headmasterName: text(school.headmasterName),
    } : null,
  };
}

function completedJp(annex: Prisma.JsonObject, now: Date) {
  if (!Array.isArray(annex.sessions)) return [];
  return annex.sessions.flatMap((row) => {
    const session = asObject(row);
    if (!session || !Array.isArray(session.slots)) return [];
    const slots = session.slots.filter((slot) => {
      const endAt = asObject(slot)?.endAt;
      return typeof endAt === 'string' && Date.parse(endAt) <= now.getTime();
    });
    return slots.length ? [{ id: session.id, date: session.date, subject: session.subject,
      teacher: session.teacher, className: session.className, slots }] : [];
  });
}

export function inspectReport(input: ReportIdentity & {
  studentNameSnapshot: string | null;
  studentNisSnapshot: string | null;
  classNameSnapshot: string | null;
  homeroomTeacherNameSnapshot: string | null;
  grades: Json;
  attendance: Json;
  notes: string | null;
}, current: { grades?: Json; jp?: Json; now: Date; identity: ReportSourceIdentity; assignedSubjects: string[] }): ReportFinding[] {
  const findings: ReportFinding[] = [];
  const wali = 'Wali Kelas';
  const source = 'Selesaikan di Gradebook, lalu minta Wali Kelas memperbarui draf.';
  const grades = Array.isArray(input.grades) ? input.grades.map(asObject) : [];
  const unique = new Set(grades.map((grade) => grade?.subject));
  if (!grades.length) {
    findings.push(blockingFinding('GRADES_EMPTY', 'Nilai rapor belum tersedia', 'Draf belum memuat nilai akhir mata pelajaran.', 'Guru Mapel', source));
  } else if (unique.size !== grades.length || grades.some(grade =>
    !grade || typeof grade.subject !== 'string' || !grade.subject.trim() || !isScore(grade.average) ||
    !isCount(grade.count) || grade.count === 0 || !asObject(grade.byType) ||
    !Object.keys(asObject(grade.byType)!).length || !Object.values(asObject(grade.byType)!).every(isScore) ||
    !isScore(grade.kktp) || !['module', 'config', 'system_default'].includes(String(grade.kktpProvenance)))) {
    findings.push(blockingFinding('GRADES_INVALID', 'Nilai atau KKTP perlu diperiksa', 'Mapel, skala nilai, atau KKTP pada draf belum konsisten.', 'Guru Mapel dan Waka', source));
  }
  if (current.grades !== undefined && !isDeepStrictEqual(input.grades, current.grades)) {
    findings.push(blockingFinding('GRADES_CHANGED', 'Nilai atau aturan KKTP berubah', 'Hasil terkini berbeda dari data yang ada pada rapor.', wali, 'Perbarui draf menggunakan nilai sumber terkini, lalu ulangi pemeriksaan.'));
  }
  if (grades.length) {
    const described = new Set(reportDescriptions(input.attendance).map(entry => entry.subject));
    const missing = grades.filter(grade => grade && !described.has(String(grade.subject))).length;
    if (missing) findings.push({ code: 'DESCRIPTIONS_MISSING', severity: 'warning', title: 'Deskripsi capaian perlu ditinjau',
      detail: `${missing} mata pelajaran bernilai belum memiliki deskripsi capaian.`, owner: 'Guru Mapel dan Waka',
      action: 'Buka Editor deskripsi di detail rapor dan lengkapi sesuai bukti belajar.' });
  }
  const missingSubjects = current.assignedSubjects.filter(subject => !unique.has(subject));
  if (grades.length && missingSubjects.length) {
    findings.push({ code: 'SUBJECT_COVERAGE', severity: 'warning', title: 'Cakupan mata pelajaran perlu ditinjau',
      detail: `${missingSubjects.length} mapel dari penugasan kelas belum memuat nilai, termasuk ${missingSubjects.slice(0, 3).join(', ')}.`,
      owner: 'Guru Mapel dan Waka', action: 'Cocokkan mapel yang berlaku untuk siswa dan periksa kelengkapan nilai di Gradebook.' });
  }
  if ([input.studentNameSnapshot, input.studentNisSnapshot, input.classNameSnapshot, input.homeroomTeacherNameSnapshot].some(value => !value?.trim())) {
    findings.push(blockingFinding('IDENTITY_INCOMPLETE', 'Identitas rapor belum lengkap', 'Nama, NIS, rombel dan Wali Kelas harus tersedia.', wali, 'Cocokkan identitas pada Data Siswa dan pengaturan rombel, lalu perbarui draf.'));
  } else if (input.studentNameSnapshot !== current.identity.name || input.studentNisSnapshot !== current.identity.nis ||
             input.classNameSnapshot !== current.identity.className || input.homeroomTeacherNameSnapshot !== current.identity.homeroom) {
    findings.push(blockingFinding('IDENTITY_CHANGED', 'Identitas atau penempatan rombel berubah', 'Data siswa, rombel atau Wali Kelas pada draf berbeda dari sumber.', wali, 'Rekonsiliasi Data Siswa atau rombel, lalu perbarui draf.'));
  }
  const jp = reportJpSummary(input.attendance, input);
  const stored = asObject(asObject(input.attendance)?.jp);
  const live = asObject(current.jp);
  if (!jp || !stored || !live) {
    findings.push(blockingFinding('ATTENDANCE_UNVERIFIED', 'Lampiran JP belum dapat diverifikasi', 'Rapor untuk periode ini membutuhkan sumber kehadiran per JP yang valid.', wali, 'Periksa kalender, sesi dan presensi. Perbarui draf agar lampiran dimuat kembali.'));
  } else {
    const actual = completedJp(live, current.now);
    if (!isDeepStrictEqual(completedJp(stored, current.now), actual)) {
      findings.push(blockingFinding('ATTENDANCE_CHANGED', 'Sumber kehadiran berubah', 'Ada perbedaan sesi atau pencatatan pada lampiran draf.', wali, 'Perbarui draf setelah presensi diperiksa.'));
    }
    const cells = new Map<string, string | null>();
    for (const session of actual) {
      for (const slot of session.slots) {
        const entry = asObject(slot);
        const key = session.date + ':' + entry?.jp;
        const status = typeof entry?.status === 'string' ? entry.status : null;
        if (!cells.has(key)) cells.set(key, status);
        else if (cells.get(key) !== status) cells.set(key, null);
      }
    }
    const missing = [...cells.values()].filter(status => status === null).length;
    if (missing) {
      findings.push(blockingFinding('ATTENDANCE_MISSING', 'Kehadiran JP belum lengkap', `${missing} JP yang sudah berakhir belum tercatat atau belum konsisten.`, wali, 'Cocokkan Presensi Kelas dengan jurnal dan jadwal. Rekonsiliasi JP kosong sebelum terbit.'));
    }
  }
  const document = reportDocument(input.attendance);
  const storedIdentity = asObject(asObject(input.attendance)?.document);
  if (current.identity.nisnRevision !== undefined &&
      ((storedIdentity?.nisnRevision ?? 0) !== current.identity.nisnRevision ||
       (document?.nisn ?? null) !== current.identity.nisn)) {
    findings.push(blockingFinding('NISN_CHANGED', 'NISN pada rapor perlu diperbarui',
      'Versi identitas pada draf berbeda dari Data Siswa.', wali, 'Perbarui draf rapor dan ulangi telaah.'));
  } else if (current.identity.nisn === null) {
    findings.push({ code: 'NISN_MISSING', severity: 'warning', title: 'NISN belum tercatat',
      detail: 'Naskah menampilkan NISN belum tersedia.', owner: 'Wali Kelas dan Tata Usaha',
      action: 'Cocokkan NISN dengan data resmi dan ajukan pembaruan jika tersedia.' });
  }
  if (!document?.school?.name) {
    findings.push(blockingFinding('PRINT_IDENTITY', 'Kop cetak belum siap', 'Identitas sekolah belum tersedia pada data rapor.', 'Tata Usaha', 'Lengkapi Profil Sekolah dan minta Wali Kelas memperbarui draf.'));
  } else if (![document.school.address, document.school.email || document.school.phone].every(Boolean)) {
    findings.push({ code:'PRINT_CONTACT', severity:'warning', title:'Kontak sekolah perlu ditinjau', detail:'Alamat atau kontak pada kop cetak belum lengkap.', owner:'Tata Usaha', action:'Periksa Profil Sekolah dan pratinjau cetak.' });
  }
  if (!input.notes?.trim()) {
    findings.push({ code:'NOTES_EMPTY', severity:'warning', title:'Catatan Wali Kelas belum diisi', detail:'Catatan dapat membantu keluarga memahami tindak lanjut belajar.', owner:wali, action:'Tinjau draf dan tambahkan catatan jika diperlukan.' });
  }
  return findings;
}

