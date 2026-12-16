import { z } from 'zod';
import type { DashboardAuthority } from './dashboard-authority';
import { apiFetchResult } from './api';
import { wibTodayISO } from './bell-times';
import { loadTeacherHome } from './teacher-home-server';
import { dailyTeachingFollowUps, followUpRange, summarizeReportFollowUp } from './teaching-follow-up';
import { JpOverviewSchema, validSessionDate } from './session-attendance';
import { teacherHomeSessionHref } from './teacher-home';

const activePeriodSchema = z.object({
  number: z.union([z.literal(1), z.literal(2)]),
  academicYear: z.object({ code: z.string().regex(/^\d{4}\/\d{4}$/) }),
  startDate: z.string().datetime().transform(value => value.slice(0, 10)),
  endDate: z.string().datetime().transform(value => value.slice(0, 10)),
});
export type FollowUpPeriod = {
  academicYear: string;
  semester: 1 | 2;
  startDate: string;
  endDate: string;
};

export async function readFollowUpPeriod(token: string): Promise<FollowUpPeriod | null> {
  const response = await apiFetchResult<unknown>('/school/semesters/active', token);
  const parsed = activePeriodSchema.safeParse(response.status === 'success' ? response.data : null);
  return parsed.success && parsed.data.startDate <= parsed.data.endDate ? {
    academicYear: parsed.data.academicYear.code, semester: parsed.data.number,
    startDate: parsed.data.startDate, endDate: parsed.data.endDate,
  } : null;
}

export async function readDailyTeachingFollowUp(
  token: string,
  authority: DashboardAuthority,
  period: FollowUpPeriod,
) {
  const day = wibTodayISO();
  const can = {
    start: authority.can('academic.class-session.manage'),
    attendance: authority.can('academic.attendance.create'),
  };
  const home = await loadTeacherHome(token, day, period, authority.can, true);
  const generatedAt = new Date();
  const staleDay = day !== wibTodayISO();
  const partial = staleDay || home.sessions.state !== 'ready' ||
    (can.attendance && (home.attendance.state !== 'ready' || home.attendance.data.unverified > 0));
  const items = staleDay ? [] : dailyTeachingFollowUps(home, generatedAt.getTime(), can);
  return { items, day, generatedAt: generatedAt.toISOString(), partial };
}

export async function readAttendanceFollowUp(
  token: string,
  period: FollowUpPeriod,
  range: { from: string; to: string },
  pending = false,
) {
  const { from, to } = range;
  const query = new URLSearchParams({ academicYear: period.academicYear, semester: String(period.semester), scope: 'own', from, to });
  if (pending) query.set('pending', 'attendance');
  const response = await apiFetchResult<unknown>(`/attendance/student-sessions/overview?${query}`, token);
  const parsed = JpOverviewSchema.safeParse(response.status === 'success' ? response.data : null);
  if (!parsed.success || parsed.data.scope !== 'own' || parsed.data.from !== from || parsed.data.to !== to ||
    Boolean(parsed.data.pending) !== pending || parsed.data.academicYear !== period.academicYear ||
    parsed.data.semester !== period.semester) return null;
  return parsed.data;
}

export function attendanceRecapRange(period: FollowUpPeriod, kind: 'weekly' | 'monthly' | 'custom', inputFrom?: string, inputTo?: string) {
  const today = wibTodayISO();
  const min = period.startDate;
  const max = today < period.endDate ? today : period.endDate;
  const from = validSessionDate(inputFrom) ? inputFrom : '';
  const to = validSessionDate(inputTo) ? inputTo : '';
  const form = { min, max, from, to };
  const noDays = 'Belum ada hari dalam semester aktif pada rentang ini.';

  if (min > max) return { form, range: null, message: noDays, invalid: false };
  if (kind === 'custom') {
    const submitted = inputFrom !== undefined || inputTo !== undefined;
    const message = !from || !to ? 'Isi tanggal awal dan tanggal akhir dalam semester aktif.'
      : from > to ? 'Tanggal akhir harus sama dengan atau setelah tanggal awal.'
      : from < min || to > max ? 'Pilih tanggal dalam semester aktif sampai batas tanggal yang tersedia.'
      : Date.parse(to) - Date.parse(from) > 92 * 86400000 ? 'Pilih rentang paling lama 93 hari.'
      : null;
    return { form, range: message ? null : { from, to }, message, invalid: Boolean(message && submitted) };
  }
  const range = followUpRange(today, kind);
  const first = range.from < min ? min : range.from;
  return first <= max
    ? { form, range: { from: first, to: max }, message: null, invalid: false }
    : { form, range: null, message: noDays, invalid: false };
}

export async function readOverdueAttendance(token: string, period: FollowUpPeriod) {
  const today = wibTodayISO();
  const last = today < period.endDate ? today : period.endDate;
  const to = Date.parse(last);
  const day = 86400000;
  const ranges = [];
  for (let start = Date.parse(period.startDate); start <= to; start += 93 * day) {
    ranges.push({
      from: new Date(start).toISOString().slice(0, 10),
      to: new Date(Math.min(start + 92 * day, to)).toISOString().slice(0, 10),
    });
  }
  const results = await Promise.all(ranges.map(range => readAttendanceFollowUp(token, period, range, true)));
  const sessions = results.flatMap(result => result?.sessionCompletion ?? []);
  sessions.sort((a, b) => a.date.localeCompare(b.date) || a.jpStart - b.jpStart || a.sessionId.localeCompare(b.sessionId));
  const date = new Intl.DateTimeFormat('id-ID', { dateStyle: 'medium', timeZone: 'Asia/Jakarta' });
  return { partial: results.some(result => !result), items: sessions.map(session => ({
    id: `attendance:${session.sessionId}`,
    title: `Lengkapi presensi ${session.subject}`,
    detail: `${session.className} · ${date.format(new Date(session.date))} · JP ${session.jpStart}–${session.jpEnd} · ${session.unknown} catatan siswa per JP belum tercatat`,
    href: teacherHomeSessionHref({ id: session.sessionId, academicYear: { code: period.academicYear },
      semester: { number: period.semester } }, 'attendance'),
    action: 'Buka presensi sesi',
    reminder: null,
  })) };
}

const reportClasses = z.object({ data: z.array(z.object({ id: z.string().uuid(), name: z.string(), canManageDraft: z.boolean() })) });
const correctionQueue = z.object({
  hasMore: z.boolean(),
  sessions: z.array(z.object({ id: z.string().uuid(), title: z.string(), className: z.string().nullable(), pending: z.number().int().positive() })).max(20),
});

export async function readCorrectionFollowUp(token: string, period: FollowUpPeriod) {
  const query = new URLSearchParams({ academicYear: period.academicYear, semester: String(period.semester) });
  const response = await apiFetchResult<unknown>(`/assessment/sessions/correction-queue?${query}`, token);
  const parsed = correctionQueue.safeParse(response.status === 'success' ? response.data : null);
  return parsed.success ? parsed.data : null;
}
const reportReadiness = z.object({
  className: z.string(),
  checkedAt: z.string().datetime(),
  students: z.array(z.object({
    status: z.enum(['missing', 'draft', 'checked', 'published', 'distributed']),
    findings: z.array(z.object({ severity: z.enum(['block', 'warning']), code: z.string() })),
  })),
});

export async function readReportFollowUpClasses(token: string) {
  const response = await apiFetchResult<unknown>('/report-cards/options/classes', token);
  const parsed = reportClasses.safeParse(response.status === 'success' ? response.data : null);
  return parsed.success ? parsed.data.data : null;
}

export async function readReportFollowUp(token: string, period: FollowUpPeriod, classId: string) {
  const query = new URLSearchParams({ academicYear: period.academicYear, semester: String(period.semester), classId });
  const response = await apiFetchResult<unknown>(`/report-cards/readiness?${query}`, token);
  const parsed = reportReadiness.safeParse(response.status === 'success' ? response.data : null);
  if (!parsed.success) return null;
  return { ...summarizeReportFollowUp(parsed.data.students), className: parsed.data.className, checkedAt: parsed.data.checkedAt };
}
