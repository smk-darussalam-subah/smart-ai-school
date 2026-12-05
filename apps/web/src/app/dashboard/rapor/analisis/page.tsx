import { getServerSession } from 'next-auth';
import { redirect } from 'next/navigation';
import { authOptions } from '@/lib/auth';
import { apiFetch } from '@/lib/api';
import { resolveDashboardAuthority } from '@/lib/dashboard-authority';
import ReflectionAnalysis from './reflection-analysis';

export default async function AnalysisPage() {
  const session = await getServerSession(authOptions);
  if (!session) redirect('/login');
  const [period, authority, classes] = await Promise.all([
    apiFetch<{ number: number; academicYear: { code: string } }>('/school/semesters/active', session.accessToken ?? ''),
    resolveDashboardAuthority(session),
    apiFetch<{ data: Array<{ canManageDraft: boolean }> }>('/report-cards/options/classes', session.accessToken ?? ''),
  ]);
  const student = authority.can('report.reflection.student.read') && authority.hasRole('KEPALA_SEKOLAH', 'GURU_BK');
  const parent = authority.can('report.reflection.parent.read') && (authority.hasRole('KEPALA_SEKOLAH', 'GURU_BK', 'WAKA_HUMAS') ||
    (classes?.data.some(item => item.canManageDraft) ?? false));
  if (!period || (!student && !parent)) redirect('/dashboard/rapor');
  return <ReflectionAnalysis initialYear={period.academicYear.code} initialSemester={period.number} allowed={{
    student, parent,
  }} />;
}
