import { getServerSession } from 'next-auth';
import { redirect } from 'next/navigation';
import { authOptions } from '@/lib/auth';
import { resolveDashboardAuthority } from '@/lib/dashboard-authority';
import { ExamWorkspace } from './ExamWorkspace';

export default async function ExamPage({ searchParams }: { searchParams: Promise<{ persiapan?: string; tanggal?: string }> }) {
  const session = await getServerSession(authOptions);
  if (!session) redirect('/login');
  const auth = await resolveDashboardAuthority(session);
  if (!auth.hasRole('SUPER_ADMIN', 'KEPALA_SEKOLAH', 'WAKA_KURIKULUM', 'GURU', 'TATA_USAHA', 'SISWA'))
    redirect('/dashboard');
  const { persiapan, tanggal } = await searchParams;
  const date = typeof tanggal === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(tanggal)
    ? new Date(tanggal + 'T00:00:00Z') : null;
  const scheduleDay = date && Number.isFinite(+date) && date.toISOString().slice(0, 10) === tanggal ? tanggal : undefined;
  return <ExamWorkspace
    student={auth.hasRole('SISWA')}
    canAuthor={auth.hasRole('GURU') && auth.can('lms.own.manage')}
    canPlan={auth.hasRole('SUPER_ADMIN', 'WAKA_KURIKULUM') && auth.can('academic.schedule.edit')}
    canReadSchoolPeriod={auth.hasRole('SUPER_ADMIN', 'WAKA_KURIKULUM', 'KEPALA_SEKOLAH')}
    startWithProgram={persiapan === 'program'}
    startWithSchedule={Boolean(scheduleDay)}
    day={scheduleDay ?? new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Jakarta' }).format(new Date())}
  />;
}
