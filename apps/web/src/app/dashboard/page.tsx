import type { Metadata } from 'next';
import React from 'react';
import { getServerSession } from 'next-auth';
import { redirect } from 'next/navigation';
import { authOptions } from '@/lib/auth';
import { apiFetch, apiFetchResult, type ApiFetchResult } from '@/lib/api';
import { academicPagesResult } from '@/lib/academic-pages-server';
import { periodPath, selectAcademicPeriod, type AcademicPeriod } from '@/lib/academic-scheduling';
import { resolveDashboardAuthority } from '@/lib/dashboard-authority';
import { getEffectiveRoles } from '@/lib/view-as';
import { isMobileOnlyDashboardRoleSet } from '@/lib/dashboard-routing';
import RoleBasedHome from './_components/RoleBasedHome';
import type { PapanCell, PapanRow } from './_components/PapanPembelajaran';
import TeacherHome from './_components/TeacherHome';
import { loadTeacherHome } from '@/lib/teacher-home-server';

export const metadata: Metadata = { title: 'Beranda' };

interface ActiveAcademicYear {
  id: string;
  name?: string;
  code?: string;
}
interface ActiveSemester extends AcademicPeriod {
  id: string;
  name?: string;
  semester?: number;
}
interface ScheduleApi {
  id: string;
  classId: string;
  jpStart: number;
  jpEnd: number;
  room: string | null;
  class: { id: string; name: string; grade: number };
  teachingAssignment: { subject: string; teacher: { user: { fullName: string } } };
}
interface CalendarApi {
  id: string;
  name: string;
  startDate: string;
  endDate: string;
  startAt?: string | null;
  location?: string | null;
}
interface ClassSessionApi {
  canOperate?: boolean;
  id: string;
  status: string;
  scheduledStartAt: string;
  scheduledEndAt: string;
  classNameSnapshot: string;
  subjectSnapshot: string;
  roomSnapshot: string | null;
}
interface MonitoringApi {
  counters?: Record<string, number>;
  activeAlerts?: number;
}
interface AiProviderStatus {
  effectiveProvider: 'openai' | 'ollama';
  openaiCircuit: 'closed' | 'open' | 'half_open';
  message: string;
  nextProbeAt: string | null;
}

function wibToday() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function wibDayOfWeek() {
  const shortDay = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Jakarta',
    weekday: 'short',
  }).format(new Date());
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(shortDay);
}

function buildPapanRows(list: ScheduleApi[]): PapanRow[] {
  const byClass = new Map<
    string,
    { className: string; grade: number; cells: (PapanCell | null)[] }
  >();
  for (const schedule of list) {
    let entry = byClass.get(schedule.classId);
    if (!entry) {
      entry = {
        className: schedule.class.name,
        grade: schedule.class.grade,
        cells: Array(Math.max(0, ...list.map((item) => item.jpEnd))).fill(null),
      };
      byClass.set(schedule.classId, entry);
    }
    for (let jp = schedule.jpStart; jp <= schedule.jpEnd; jp += 1) {
      const index = jp - 1;
      if (index >= 0) {
        const next: PapanCell = {
          subject: schedule.teachingAssignment.subject,
          teacher: schedule.teachingAssignment.teacher.user.fullName,
          room: schedule.room,
        };
        const prior = entry.cells[index];
        entry.cells[index] = prior
          ? { ...prior, sessions: [...(prior.sessions ?? [prior]), next] }
          : next;
      }
    }
  }
  return [...byClass.entries()]
    .map(([classId, value]) => ({ classId, ...value }))
    .sort(
      (left, right) => left.grade - right.grade || left.className.localeCompare(right.className),
    )
    .map(({ classId, className, cells }) => ({ classId, className, cells }));
}

function AiProviderBanner({ status }: { status: AiProviderStatus | null }) {
  if (!status || status.openaiCircuit === 'closed') return null;
  return (
    <div
      className="mb-6 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-950"
      role="status"
    >
      <p className="font-semibold">
        {status.openaiCircuit === 'half_open'
          ? 'OpenAI sedang diperiksa ulang'
          : 'Generate AI memakai Ollama sementara'}
      </p>
      <p className="mt-1 leading-6">{status.message}</p>
    </div>
  );
}

function successfulEmpty<T>(data: T): ApiFetchResult<T> {
  return { status: 'success', data, httpStatus: 200 };
}

export default async function DashboardPage() {
  const session = await getServerSession(authOptions);
  if (!session) redirect('/login');

  const identityRoles = await getEffectiveRoles(session);
  if (isMobileOnlyDashboardRoleSet(identityRoles)) redirect('/dashboard/akademik');

  const authority = await resolveDashboardAuthority(session);
  const token = session.accessToken ?? '';
  const firstName = session.user?.name?.trim().split(/\s+/)[0] || 'Pengguna';
  const dayOfWeek = wibDayOfWeek();

  const [academicYear, semester] = await Promise.all([
    apiFetch<ActiveAcademicYear>('/school/academic-years/active', token),
    apiFetch<ActiveSemester>('/school/semesters/active', token),
  ]);
  const activePeriod = selectAcademicPeriod(semester, [], {});
  const periodLabel =
    activePeriod && academicYear
      ? `${activePeriod.academicYear.code} · Semester ${activePeriod.number}`
      : null;

  if (identityRoles.includes('GURU')) {
    const today = wibToday();
    const [home, agenda] = await Promise.all([
      loadTeacherHome(
        token,
        today,
        activePeriod
          ? { academicYear: activePeriod.academicYear.code, semester: activePeriod.number }
          : null,
        (permission) => authority.can(permission),
      ),
      academicYear
        ? apiFetchResult<CalendarApi[]>('/school/calendar', token, {
            academicYearId: academicYear.id,
          })
        : null,
    ]);
    return (
      <TeacherHome
        firstName={firstName}
        periodLabel={periodLabel}
        date={today}
        generatedAt={new Date().toISOString()}
        data={home}
        canEditSessionAttendance={authority.can('academic.attendance.create')}
        attendancePeriod={
          activePeriod &&
          authority.can('academic.attendance.read') &&
          authority.can('academic.class-session.read')
            ? { academicYear: activePeriod.academicYear.code, semester: activePeriod.number }
            : undefined
        }
        canOperate={authority.can('academic.class-session.manage')}
        canCheckin={authority.can('staff.attendance.checkin')}
        leadership={authority.hasRole('KEPALA_SEKOLAH', 'WAKA_KURIKULUM', 'KAPROG')}
        canManageCalendar={authority.can('school.calendar.manage')}
        agenda={
          agenda?.status === 'success'
            ? agenda.data
                .filter((a) => a.endDate.slice(0, 10) >= today)
                .map((a) => ({
                  id: a.id,
                  name: a.name,
                  date: a.startDate.slice(0, 10),
                  time: a.startAt
                    ? new Intl.DateTimeFormat('id-ID', {
                        timeZone: 'Asia/Jakarta',
                        hour: '2-digit',
                        minute: '2-digit',
                      }).format(new Date(a.startAt))
                    : null,
                  location: a.location ?? null,
                }))
            : []
        }
      />
    );
  }

  const canReadStudents = authority.can('student.read');
  // /classes is a role-gated read; there is no class.read permission in the catalog.
  const canReadClasses =
    authority.permissionCheckAvailable &&
    authority.hasRole(
      'SUPER_ADMIN',
      'KEPALA_SEKOLAH',
      'TATA_USAHA',
      'GURU',
      'WAKA_KURIKULUM',
      'WAKA_KESISWAAN',
    );
  const canReadPpdb = authority.can('ppdb.read');
  const canReadSchedule = authority.can('academic.schedule.read');
  const canReadSessions = authority.can('academic.class-session.read');
  const canReadMonitoring = authority.can('operational.monitoring.read');
  const [
    students,
    classes,
    attendance,
    ppdb,
    rpp,
    schedule,
    calendar,
    sessions,
    monitoring,
    aiStatus,
  ] = await Promise.all([
    canReadStudents
      ? apiFetch<{ total: number }>('/students?status=active&limit=1', token)
      : Promise.resolve(null),
    canReadClasses && activePeriod
      ? apiFetch<{ total: number }>('/classes', token, {
          academicYear: activePeriod.academicYear.code,
          limit: '1',
        })
      : Promise.resolve(null),
    authority.can('academic.attendance.read') &&
    authority.hasRole('SUPER_ADMIN', 'KEPALA_SEKOLAH', 'TATA_USAHA', 'WAKA_KESISWAAN')
      ? apiFetch<{ overall?: { today?: { pct?: number | null } } }>(
          '/attendance/heatmap?days=2',
          token,
        )
      : Promise.resolve(null),
    canReadPpdb
      ? apiFetch<{ total?: number; data?: { total?: number } }>('/ppdb/stats', token)
      : Promise.resolve(null),
    authority.can('academic.rpp.review')
      ? apiFetch<{ total: number }>('/rpp?status=submitted&limit=1', token)
      : Promise.resolve(null),
    canReadSchedule && dayOfWeek > 0
      ? academicPagesResult<ScheduleApi>(
          periodPath(`/schedules?dayOfWeek=${dayOfWeek}`, activePeriod),
          token,
        )
      : Promise.resolve(successfulEmpty({ data: [] as ScheduleApi[] })),
    academicYear
      ? apiFetchResult<CalendarApi[]>('/school/calendar', token, {
          academicYearId: academicYear.id,
        })
      : Promise.resolve({
          status: 'unavailable',
          message: 'Periode aktif belum tersedia.',
        } as ApiFetchResult<CalendarApi[]>),
    canReadSessions
      ? academicPagesResult<ClassSessionApi>(`/class-sessions?date=${wibToday()}`, token)
      : Promise.resolve(successfulEmpty({ data: [] as ClassSessionApi[] })),
    canReadMonitoring
      ? apiFetch<MonitoringApi>('/operational-monitoring/snapshot', token)
      : Promise.resolve(null),
    authority.hasRole('SUPER_ADMIN')
      ? apiFetch<AiProviderStatus>('/ai/provider-status', token)
      : Promise.resolve(null),
  ]);

  const ppdbTotal =
    typeof ppdb?.total === 'number'
      ? ppdb.total
      : typeof ppdb?.data?.total === 'number'
        ? ppdb.data.total
        : null;

  return (
    <>
      <AiProviderBanner status={aiStatus} />
      <RoleBasedHome
        firstName={firstName}
        roles={authority.roles}
        permissions={authority.permissions}
        periodLabel={periodLabel}
        attendancePeriod={
          activePeriod &&
          authority.can('academic.attendance.read') &&
          authority.can('academic.class-session.read')
            ? { academicYear: activePeriod.academicYear.code, semester: activePeriod.number }
            : undefined
        }
        stats={{
          totalSiswa: students?.total ?? null,
          totalKelas: classes?.total ?? null,
          kehadiranHariIni: attendance?.overall?.today?.pct ?? null,
          ppdbLeads: ppdbTotal,
          rppMenunggu: rpp?.total ?? null,
        }}
        scheduleRows={buildPapanRows(schedule.status === 'success' ? schedule.data.data : [])}
        agenda={(calendar.status === 'success' ? calendar.data : []).map((item) => ({
          id: item.id,
          name: item.name,
          date: item.startDate.slice(0, 10),
          endDate: item.endDate.slice(0, 10),
          time: item.startAt
            ? new Intl.DateTimeFormat('id-ID', {
                timeZone: 'Asia/Jakarta',
                hour: '2-digit',
                minute: '2-digit',
              }).format(new Date(item.startAt))
            : null,
          location: item.location ?? null,
        }))}
        sessions={(sessions.status === 'success' ? sessions.data.data : []).map((item) => ({
          id: item.id,
          className: item.classNameSnapshot,
          subject: item.subjectSnapshot,
          room: item.roomSnapshot,
          scheduledStartAt: item.scheduledStartAt,
          scheduledEndAt: item.scheduledEndAt,
          status: item.status,
          canStart:
            item.canOperate === true &&
            authority.can('academic.class-session.manage') &&
            ['SCHEDULED', 'REASSIGNED'].includes(item.status),
          canComplete:
            item.canOperate === true &&
            authority.can('academic.class-session.manage') &&
            item.status === 'STARTED',
        }))}
        monitoringSummary={
          monitoring
            ? {
                active: monitoring.counters?.STARTED ?? 0,
                late: monitoring.activeAlerts ?? 0,
                missed: monitoring.counters?.MISSED ?? 0,
              }
            : null
        }
        dataAvailability={{
          schedule: schedule.status === 'success',
          agenda: calendar.status === 'success',
          sessions: sessions.status === 'success',
        }}
        generatedAt={new Date().toISOString()}
      />
    </>
  );
}
