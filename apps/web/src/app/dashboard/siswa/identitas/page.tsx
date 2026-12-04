import { getServerSession } from 'next-auth';
import { redirect } from 'next/navigation';
import Link from 'next/link';
import { authOptions } from '@/lib/auth';
import { apiFetchResult } from '@/lib/api';
import { resolveDashboardAuthority } from '@/lib/dashboard-authority';
import StudentIdentityEditor, { type IdentityClass } from './StudentIdentityEditor';

export const metadata = { title: 'Identitas siswa' };

export default async function StudentIdentityPage({ searchParams }: {
  searchParams: Promise<{ classId?: string; studentId?: string }>;
}) {
  const session = await getServerSession(authOptions);
  if (!session?.accessToken) redirect('/login');
  const authority = await resolveDashboardAuthority(session);
  if (!authority.can('student.read') || !authority.hasRole('SUPER_ADMIN', 'TATA_USAHA', 'GURU')) {
    redirect('/dashboard/siswa');
  }
  const query = await searchParams;
  const result = await apiFetchResult<{ classes: IdentityClass[] }>('/students/identities/classes', session.accessToken);
  return <main className="mx-auto max-w-5xl space-y-4">
    <Link href="/dashboard/siswa" className="inline-flex min-h-11 items-center font-medium text-primary underline-offset-4 hover:underline">
      Kembali ke Data Siswa
    </Link>
    <header className="space-y-1">
      <h1 className="text-2xl font-semibold tracking-tight">Identitas siswa</h1>
      <p className="text-sm text-muted-foreground">Periksa dan perbarui NISN dari sumber resmi sekolah.</p>
    </header>
    {result.status === 'success' ? <StudentIdentityEditor classes={result.data.classes}
      initialClass={query.classId} initialStudent={query.studentId} /> :
      <p className="rounded-xl border p-4 text-sm" role="alert">
        {result.httpStatus === 403 ? 'Anda tidak memiliki izin mengelola identitas siswa.' : 'Daftar rombel belum dapat dimuat. Muat ulang halaman untuk mencoba kembali.'}
      </p>}
  </main>;
}
