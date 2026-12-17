import { getServerSession } from 'next-auth';
import { redirect } from 'next/navigation';
import Link from 'next/link';
import { authOptions } from '@/lib/auth';
import { apiFetch } from '@/lib/api';
import { resolveDashboardAuthority } from '@/lib/dashboard-authority';
import AcademicDataNotice from '../_components/AcademicDataNotice';
import RaporHub, { type ReportItem } from './_components/RaporHub';
import type { AttendanceReadinessEntry, Readiness } from './_components/ReportReadiness';
import ReportSemesterSettings, { type ReportSemesterPolicy } from './_components/ReportSemesterSettings';

const PAGE_SIZE = 20;
type SearchParams = Promise<Record<string, string | string[] | undefined>>;
const one = (value: string | string[] | undefined) => Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
interface ListResponse { data: ReportItem[]; total: number; page: number; limit: number }
interface ClassItem { id: string; name: string; canManageDraft: boolean }
interface ActiveSemester { number: number; academicYear: { code: string } }
interface ReflectionInbox { reports: Array<{
  id: string; studentId: string; studentNameSnapshot: string | null; semester: number; academicYear: string;
  reflections: Array<{ submittedAt: string | null; exemptedAt: string | null; testimonial?: { status: string } | null }>;
}> }

export default async function RaporPage({ searchParams }: { searchParams: SearchParams }) {
  const session = await getServerSession(authOptions);
  if (!session) redirect('/login');
  const authority = await resolveDashboardAuthority(session);
  const isLearnerReportViewer = authority.hasRole('SISWA', 'ORANG_TUA')
    && !authority.hasRole('SUPER_ADMIN', 'KEPALA_SEKOLAH', 'TATA_USAHA', 'GURU', 'WAKA_KURIKULUM', 'KAPROG', 'INDUSTRI');
  if (authority.hasRole('INDUSTRI')) redirect('/dashboard');
  if (!isLearnerReportViewer && !authority.can('report.read')) redirect('/dashboard');
  const sp = await searchParams;
  const page = Math.max(1, Number(one(sp.page)) || 1);
  const classId = one(sp.classId);
  const studentId = one(sp.studentId);
  const selectedYear = /^\d{4}\/\d{4}$/.test(one(sp.academicYear)) ? one(sp.academicYear) : '';
  const selectedSemester = ['1', '2'].includes(one(sp.semester)) ? one(sp.semester) : '';
  const status = one(sp.status);
  const search = one(sp.search).trim().slice(0, 100);
  const query = new URLSearchParams({ page: String(page), limit: String(PAGE_SIZE) });
  if (classId) query.set('classId', classId);
  if (studentId) query.set('studentId', studentId);
  if (selectedYear && selectedSemester) {
    query.set('academicYear', selectedYear);
    query.set('semester', selectedSemester);
  } else if (isLearnerReportViewer) {
    if (selectedYear) query.set('academicYear', selectedYear);
    if (selectedSemester) query.set('semester', selectedSemester);
  }
  if (status) query.set('status', status);
  if (search) query.set('search', search);
  const isOperational = authority.hasRole('SUPER_ADMIN', 'KEPALA_SEKOLAH', 'TATA_USAHA', 'GURU', 'WAKA_KURIKULUM', 'KAPROG');
  const learnerShell = authority.hasRole('ORANG_TUA') ? 'parent' : authority.hasRole('SISWA') ? 'student' : null;
  const token = session.accessToken ?? '';
  const [reports, classResponse, semester, reflectionInbox] = await Promise.all([
    apiFetch<ListResponse>(`/report-cards?${query.toString()}`, token),
    isOperational ? apiFetch<{ data: ClassItem[] }>('/report-cards/options/classes', token) : Promise.resolve(null),
    apiFetch<ActiveSemester>('/school/semesters/active', token),
    isLearnerReportViewer ? apiFetch<ReflectionInbox>('/report-reflections/mine', token) : Promise.resolve(null),
  ]);
  if (!reports || !semester) return <AcademicDataNotice href="/dashboard/rapor" message="Rapor atau periode aktif belum dapat dimuat." />;
  const canSetPolicy = authority.hasRole('WAKA_KURIKULUM') && authority.can('report.review');
  const canCheck = !authority.hasRole('SUPER_ADMIN') && canSetPolicy;
  const canPublish = authority.can('report.publish') && authority.hasRole('SUPER_ADMIN', 'KEPALA_SEKOLAH');
  const canGenerate = !authority.hasRole('SUPER_ADMIN') && authority.can('report.wali.manage') &&
    authority.hasRole('GURU') && (classResponse?.data.some(item => item.canManageDraft) ?? false);
  const attendanceReadiness: AttendanceReadinessEntry | undefined =
    one(sp.pemeriksaan) === 'presensi' && selectedYear && selectedSemester &&
    classResponse?.data.some(item => item.id === classId && (canCheck || canPublish || (canGenerate && item.canManageDraft)))
      ? { classId, year: selectedYear, semester: Number(selectedSemester),
          data: await apiFetch<Readiness>(`/report-cards/readiness?${new URLSearchParams({ classId, academicYear: selectedYear, semester: selectedSemester })}`, token) }
      : undefined;
  const policy = canSetPolicy || authority.hasRole('KEPALA_SEKOLAH') && authority.can('report.publish')
    ? await apiFetch<ReportSemesterPolicy>(`/report-semester/policy?academicYear=${encodeURIComponent(semester.academicYear.code)}&semester=${semester.number}`, token)
    : null;
  const canAnalyze = !isLearnerReportViewer && (authority.can('report.reflection.student.read') ||
    authority.can('report.reflection.parent.read')) && (authority.hasRole('KEPALA_SEKOLAH', 'GURU_BK', 'WAKA_HUMAS') ||
    (classResponse?.data.some(item => item.canManageDraft) ?? false));
  const testimonialReports = learnerShell === 'parent' ? reflectionInbox?.reports.filter(item =>
    item.reflections.some(reflection => reflection.testimonial?.status &&
      reflection.testimonial.status !== 'withdrawn')) ?? [] : [];

  return <>
    {canSetPolicy && <ReportSemesterSettings key={policy?.revision ?? 0} policy={policy}
      academicYear={semester.academicYear.code} semester={semester.number} />}
    {canAnalyze && <nav className="mb-3" aria-label="Menu refleksi">
      <Link className="inline-flex min-h-11 items-center rounded-sm text-sm font-semibold text-sky-700 underline underline-offset-4 hover:decoration-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--staff-focus)]"
        href="/dashboard/rapor/analisis">Analisis Refleksi</Link>
    </nav>}
    {isLearnerReportViewer && !reflectionInbox && <AcademicDataNotice href="/dashboard/rapor" message="Status refleksi belum dapat dimuat." />}
    {reflectionInbox?.reports.filter(item => (!studentId || item.studentId === studentId) &&
      (!selectedYear || item.academicYear === selectedYear) && (!selectedSemester || String(item.semester) === selectedSemester) &&
      !item.reflections.some(reflection => reflection.submittedAt || reflection.exemptedAt)).map(item => (
      <section className="mb-4 space-y-2 rounded-xl border bg-card p-4" key={item.id}>
        <h2 className="font-semibold">Selesaikan refleksi · {item.studentNameSnapshot}</h2>
        <p className="text-sm text-muted-foreground">{item.academicYear} · Semester {item.semester}</p>
        <Link className="inline-flex min-h-11 items-center font-semibold text-primary underline underline-offset-4"
          href={`/dashboard/rapor/refleksi?report=${encodeURIComponent(item.id)}`}>Buka refleksi</Link>
      </section>
    ))}
    <RaporHub
    key={attendanceReadiness ? `${classId}:${selectedYear}:${selectedSemester}:presensi` : undefined}
    items={reports.data}
    total={reports.total}
    classes={classResponse?.data ?? []}
    query={{ page, limit: PAGE_SIZE, classId, studentId, status, search }}
    canGenerate={canGenerate}
    canCheck={canCheck}
    canPublish={canPublish}
    attendanceReadiness={attendanceReadiness}
    canDistribute={authority.can('report.distribute') && authority.hasRole('SUPER_ADMIN', 'KEPALA_SEKOLAH', 'TATA_USAHA')}
    canRecover={authority.can('report.recover') && authority.hasRole('SUPER_ADMIN')}
    isOperational={isOperational}
    canUseDescriptionEditor={authority.hasRole('GURU') && authority.can('report.read')}
    learnerShell={learnerShell}
    learnerExtras={testimonialReports.length > 0 && <details className="rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4">
      <summary className="min-h-11 cursor-pointer py-3 font-medium">Izin testimoni</summary>
      <ul className="divide-y pb-2 text-sm">
        {testimonialReports.map(item => <li key={item.id}>
          <Link className="inline-flex min-h-11 items-center underline underline-offset-4"
            href={`/dashboard/rapor/refleksi?report=${encodeURIComponent(item.id)}`}>
            {item.studentNameSnapshot} · {item.academicYear} · Semester {item.semester}
          </Link>
        </li>)}
      </ul>
    </details>}
    defaultAcademicYear={semester.academicYear.code}
    defaultSemester={semester.number}
    canApproveSchedule={authority.hasRole('KEPALA_SEKOLAH') && authority.can('report.publish') && !!policy?.publishAt}
    />
  </>;
}
