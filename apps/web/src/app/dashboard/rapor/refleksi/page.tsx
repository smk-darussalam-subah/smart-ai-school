import { getServerSession } from 'next-auth';
import { redirect } from 'next/navigation';
import { apiFetch } from '@/lib/api';
import { authOptions } from '@/lib/auth';
import AcademicDataNotice from '../../_components/AcademicDataNotice';
import ReflectionForm, { type ReflectionFormData } from './reflection-form';

export default async function ReportReflectionPage({ searchParams }: {
  searchParams: Promise<{ report?: string }>;
}) {
  const session = await getServerSession(authOptions);
  if (!session) redirect('/login');
  const { report } = await searchParams;
  if (!report || !/^[0-9a-f-]{36}$/i.test(report)) redirect('/dashboard/rapor');
  const data = await apiFetch<ReflectionFormData>(`/report-reflections/mine/${encodeURIComponent(report)}`, session.accessToken ?? '');
  if (!data) return <AcademicDataNotice href={`/dashboard/rapor/refleksi?report=${encodeURIComponent(report)}`}
    message="Refleksi belum dapat dimuat. Coba lagi atau hubungi Wali Kelas atau Tata Usaha untuk bantuan akses." />;
  return <ReflectionForm data={data} key={data.report.id} />;
}
