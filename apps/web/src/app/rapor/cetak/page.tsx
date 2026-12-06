import { getServerSession } from 'next-auth';
import { redirect } from 'next/navigation';
import { z } from 'zod';
import { authOptions } from '@/lib/auth';
import { apiFetchResult } from '@/lib/api';
import { CURRENT_CONSENT_VERSION } from '@/lib/constants';
import { SessionRecoveryNotice } from '@/components/auth/SessionRecoveryNotice';
import type { OfficialReportSections } from '@/app/dashboard/akademik/actions';
import OfficialReportDocument from '@/app/dashboard/rapor/_components/OfficialReportDocument';
import TeacherSubjectDocument from '@/app/dashboard/rapor/_components/TeacherSubjectDocument';
import type { TeacherReportPreview } from '@/lib/teacher-capaian';
import styles from '@/app/dashboard/rapor/_components/official-report.module.css';
import PrintButton from './PrintButton';

const query = z.object({
  studentId: z.string().uuid(),
  reportId: z.string().uuid(),
  year: z.string().regex(/^\d{4}\/\d{4}$/),
  semester: z.enum(['1', '2']),
  version: z.string().datetime(),
});
const subjectQuery = query.pick({ reportId: true, version: true }).extend({ view: z.literal('mapel') });

export const metadata = { title: 'Cetak Rapor', robots: { index: false, follow: false } };

function printMargin(data: OfficialReportSections): string {
  const { identity, approval } = data;
  const reference = [identity.studentName.slice(0, 65), approval.className.slice(0, 34), approval.schoolYear,
    approval.semester === 1 ? 'Ganjil' : 'Genap'].join(' · ');
  // Escape each code point so data can only be used as text in the CSS string.
  const label = Array.from(reference, character => '\\' + character.codePointAt(0)!.toString(16) + ' ').join('');
  return `@page {
    margin-bottom: 16mm;
    @bottom-left {
      content: "${label}";
      color: #465e6c;
      font: 8pt system-ui, sans-serif;
    }
    @bottom-right {
      content: counter(page) " / " counter(pages);
      color: #465e6c;
      font: 8pt system-ui, sans-serif;
    }
  }`;
}

export default async function ReportPrintPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const session = await getServerSession(authOptions);
  if (!session?.accessToken) redirect('/login');
  const account = await apiFetchResult<{ consentVersion: string | null }>('/auth/me', session.accessToken);
  if (account.status !== 'success') {
    if (account.httpStatus === 401) redirect('/login?reason=session');
    return <SessionRecoveryNotice message="Informasi akses sekolah belum dapat dimuat." retryHref="/dashboard/rapor" />;
  }
  if (account.data.consentVersion !== CURRENT_CONSENT_VERSION) redirect('/consent');
  const params = await searchParams;
  if (params.view === 'mapel') {
    const input = subjectQuery.safeParse(params);
    const result = input.success ? await apiFetchResult<TeacherReportPreview>(
      '/report-cards/teacher-capaian/preview', session.accessToken,
      { reportId: input.data.reportId, version: input.data.version },
    ) : null;
    if (!input.success || result?.status !== 'success' || result.data.version !== input.data.version) {
      return <main className={styles.page}><h1>Pratinjau mapel belum tersedia</h1>
        <p>Buka kembali Capaian &amp; Rapor untuk memeriksa versi dan akses Anda.</p></main>;
    }
    return <main className={styles.page}>
      <nav className={styles.toolbar} aria-label="Cetak cuplikan mapel"><a href="/dashboard/akademik">Kembali ke Akademik</a><PrintButton /></nav>
      <TeacherSubjectDocument data={result.data} />
    </main>;
  }
  const input = query.safeParse(params);
  const data = input.success ? await apiFetchResult<OfficialReportSections>(
    `/report-cards/${input.data.studentId}/official-sections`, session.accessToken,
    { year: input.data.year, semester: input.data.semester },
  ) : null;
  if (!input.success || data?.status !== 'success' || data.data.reportCardId !== input.data.reportId ||
    data.data.snapshotUpdatedAt !== input.data.version) {
    return <main className={styles.page}><h1>Rapor cetak belum tersedia</h1>
      <p>Buka kembali rapor dari daftar untuk memeriksa versi dan akses Anda.</p>
      <a href="/dashboard/rapor">Kembali ke Rapor</a>
    </main>;
  }
  return <main className={styles.page} data-official-report={data.data.reportCardId} data-official-version={data.data.snapshotUpdatedAt}>
    <style>{printMargin(data.data)}</style>
    <nav className={styles.toolbar} aria-label="Cetak rapor"><a href="/dashboard/rapor">Kembali ke Rapor</a><PrintButton /></nav>
    <OfficialReportDocument data={data.data} studentId={input.data.studentId} />
  </main>;
}
