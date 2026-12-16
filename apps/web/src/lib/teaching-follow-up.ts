import { z } from 'zod';
import { teacherHomeCanStart, teacherHomeSessionHref, type TeacherHomeData } from './teacher-home';

export const followUpHref = '/dashboard/tindak-lanjut';
export const followUpAccent = 'border border-orange-200 bg-orange-50 text-orange-900 hover:bg-orange-100 dark:border-orange-800 dark:bg-orange-950 dark:text-orange-200 dark:hover:bg-orange-900';
export const followUpReminderMinutes = 15;
export const followUpSchema = z.object({
  id: z.string(),
  title: z.string(),
  detail: z.string(),
  href: z.string().startsWith('/dashboard/akademik?'),
  action: z.string(),
  reminder: z.enum(['start', 'before-end', 'after-end']).nullable(),
});
export type TeachingFollowUp = z.infer<typeof followUpSchema>;

const wibTime = new Intl.DateTimeFormat('id-ID', {
  timeZone: 'Asia/Jakarta',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
const attendanceLeadTime = 10 * 60_000;

export function dailyTeachingFollowUps(
  data: Pick<TeacherHomeData, 'sessions' | 'attendance'>,
  now: number,
  can: { start: boolean; attendance: boolean },
): TeachingFollowUp[] {
  if (data.sessions.state !== 'ready') return [];
  const pending = new Set(data.attendance.state === 'ready' ? data.attendance.data.pendingSessionIds : []);
  return data.sessions.data.flatMap((session): TeachingFollowUp[] => {
    const start = Date.parse(session.scheduledStartAt);
    const end = Date.parse(session.scheduledEndAt);
    const detail = `${session.classNameSnapshot} · JP ${session.schedule.jpStart}–${session.schedule.jpEnd} · ${wibTime.format(start)}–${wibTime.format(end)} WIB`;
    if (can.start && now >= start && teacherHomeCanStart(session, now)) {
      return [{
        id: `start:${session.id}`, title: `${session.subjectSnapshot} belum dimulai`, detail,
        href: teacherHomeSessionHref(session), action: 'Buka sesi', reminder: 'start',
      }];
    }
    if (!can.attendance || !session.startedAt || !pending.has(session.id) ||
      !['STARTED', 'COMPLETED'].includes(session.status)) return [];
    const ended = session.status === 'COMPLETED' || now >= end;
    return [{
      id: `attendance:${session.id}`, title: `Presensi ${session.subjectSnapshot} belum lengkap`,
      detail: ended ? `${detail} · Waktu sesi telah berakhir` : detail,
      href: teacherHomeSessionHref(session, 'attendance'), action: 'Buka presensi sesi',
      reminder: ended ? 'after-end' : now >= end - attendanceLeadTime ? 'before-end' : null,
    }];
  });
}

export function followUpRange(date: string, kind: 'weekly' | 'monthly') {
  const start = new Date(`${date}T00:00:00Z`);
  if (kind === 'monthly') start.setUTCDate(1);
  else start.setUTCDate(start.getUTCDate() - (start.getUTCDay() + 6) % 7);
  return { from: start.toISOString().slice(0, 10), to: date };
}

export function summarizeReportFollowUp(rows: {
  status: 'missing' | 'draft' | 'checked' | 'published' | 'distributed';
  findings: { severity: 'block' | 'warning'; code: string }[];
}[]) {
  const counts = { prepare: 0, review: 0, publish: 0, distribute: 0, distributed: 0, verify: 0, attendance: 0, attendanceChanged: 0 };
  for (const row of rows) {
    const blocked = row.findings.filter(finding => finding.severity === 'block');
    if (blocked.some(finding => finding.code.startsWith('ATTENDANCE_'))) counts.attendance++;
    if (row.status === 'distributed') counts.distributed++;
    else if (row.status === 'missing' || (row.status === 'draft' && blocked.length)) counts.prepare++;
    else if (blocked.some(finding => finding.code === 'ATTENDANCE_CHANGED')) counts.attendanceChanged++;
    else if (blocked.length) counts.verify++;
    else if (row.status === 'draft') counts.review++;
    else if (row.status === 'checked') counts.publish++;
    else counts.distribute++;
  }
  return counts;
}
