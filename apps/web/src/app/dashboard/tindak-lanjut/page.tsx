import Link from 'next/link';
import { getServerSession } from 'next-auth';
import { redirect } from 'next/navigation';
import { authOptions } from '@/lib/auth';
import { resolveDashboardAuthority } from '@/lib/dashboard-authority';
import {
  attendanceRecapRange, readAttendanceFollowUp, readCorrectionFollowUp, readDailyTeachingFollowUp,
  readFollowUpPeriod, readOverdueAttendance, readReportFollowUp, readReportFollowUpClasses,
} from '@/lib/follow-up-server';
import { followUpAccent, followUpHref } from '@/lib/teaching-follow-up';
import { getActiveViewAs } from '@/lib/view-as';
import TeachingFollowUpList from '../_components/TeachingFollowUpList';
import RefreshFollowUp from './RefreshFollowUp';

type Query = Promise<{
  bagian?: string | string[]; rombel?: string | string[];
  rentang?: string; dari?: string; sampai?: string;
}>;
const nav = [
  ['harian', 'Hari ini'], ['tertunda', 'Tertunda'], ['presensi', 'Rekap Presensi'], ['semester', 'Kesiapan Semester'],
] as const;
const ranges = [['minggu', 'Minggu ini'], ['bulan', 'Bulan ini'], ['tanggal', 'Pilih tanggal']] as const;
const linkStyle = 'inline-flex min-h-11 items-center rounded-lg border px-3 py-2 text-sm font-semibold hover:bg-muted';
const panel = 'space-y-3 rounded-xl border bg-card p-4';
const timeFormat = new Intl.DateTimeFormat('id-ID', {
  timeZone: 'Asia/Jakarta', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
});

export default async function FollowUpPage({ searchParams }: { searchParams: Query }) {
  const session = await getServerSession(authOptions);
  if (!session?.accessToken) redirect('/login');
  if (await getActiveViewAs(session)) redirect('/dashboard');
  const authority = await resolveDashboardAuthority(session);
  if (!authority.permissionCheckAvailable) return <p role="status">Status izin belum dapat diperiksa.</p>;
  const teacher = authority.hasRole('GURU') && authority.can('academic.class-session.read');
  const waka = authority.hasRole('WAKA_KURIKULUM') && authority.can('report.review');
  const principal = authority.hasRole('KEPALA_SEKOLAH') && authority.can('report.publish');
  const coordination = waka || principal;
  if (!teacher && !coordination) redirect('/dashboard');
  const query = await searchParams;
  const tabs = teacher ? nav : nav.filter(([key]) => key === 'semester');
  const savedRecap = query.bagian === 'mingguan' || query.bagian === 'bulanan';
  const requested = savedRecap ? 'presensi' : query.bagian;
  const active = tabs.find(([key]) => key === requested)?.[0] ?? (coordination ? 'semester' : 'harian');
  const token = session.accessToken;
  const period = await readFollowUpPeriod(token);
  if (!period) return <p role="status">Periode aktif belum dapat diperiksa. Muat ulang halaman.</p>;

  async function content() {
    if (!period) return null;
    if (active === 'harian') {
      const result = await readDailyTeachingFollowUp(token, authority, period);
      return <>
        <p className="text-sm text-muted-foreground">Diperiksa {timeFormat.format(new Date(result.generatedAt))} WIB</p>
        <TeachingFollowUpList items={result.items} partial={result.partial} />
      </>;
    }
    if (active === 'tertunda') {
      if (!authority.can('academic.attendance.read') || !authority.can('academic.attendance.create')) {
        return <p role="status">Akses tindak lanjut presensi belum tersedia untuk akun Anda.</p>;
      }
      const result = await readOverdueAttendance(token, period);
      return <><h2 className="font-semibold">Presensi sesi yang telah berakhir</h2>
        <TeachingFollowUpList items={result.items} partial={result.partial} emptyText="Tidak ada presensi tertunda dalam semester ini." />
      </>;
    }
    if (active === 'presensi') {
      if (!authority.can('academic.attendance.read')) return <p role="status">Akses rekap presensi belum tersedia untuk akun Anda.</p>;
      const selection = ranges.find(([key]) => key === query.rentang)?.[0] ?? (query.bagian === 'bulanan' ? 'bulan' : 'minggu');
      const { range, form, message, invalid } = attendanceRecapRange(
        period, selection === 'tanggal' ? 'custom' : selection === 'bulan' ? 'monthly' : 'weekly', query.dari, query.sampai,
      );
      const summary = range ? await readAttendanceFollowUp(token, period, range) : null;
      const days = summary?.days.filter(day => day.unknown > 0) ?? [];
      return <section className={panel}>
        <h2 className="font-semibold">Kelengkapan pencatatan presensi</h2>
        <nav aria-label="Rentang rekap" className="flex flex-wrap gap-2">
          {ranges.map(([key, label]) => <Link key={key} href={`${followUpHref}?bagian=presensi&rentang=${key}`}
            aria-current={selection === key ? 'page' : undefined} className={`${linkStyle} ${selection === key ? followUpAccent : ''}`}>{label}</Link>)}
        </nav>
        {selection === 'tanggal' && form.min <= form.max && <form method="get" className="flex flex-wrap items-end gap-2">
          <input type="hidden" name="bagian" value="presensi" />
          <input type="hidden" name="rentang" value="tanggal" />
          {([['dari', 'Dari tanggal', form.from], ['sampai', 'Sampai tanggal', form.to]] as const).map(([key, label, value]) =>
            <label key={key} className="flex min-w-0 flex-col gap-1 text-sm font-medium">{label}
              <input type="date" name={key} required min={form.min} max={form.max} defaultValue={value}
                aria-invalid={invalid || undefined} aria-describedby={message ? 'rekap-presensi-rentang' : undefined}
                className="min-h-11 rounded-md border border-input bg-background px-3" />
            </label>)}
          <button type="submit" className={linkStyle}>Tampilkan</button>
        </form>}
        {!range ? <p id="rekap-presensi-rentang" role={invalid ? 'alert' : 'status'}
          className={`text-sm ${invalid ? 'font-medium text-red-800 dark:text-red-300' : 'text-muted-foreground'}`}>{message}</p>
        : !summary ? <p role="status">Rekap JP belum dapat diperiksa. Muat ulang halaman.</p> : <>
        <p className="text-sm text-muted-foreground">{summary.from} sampai {summary.observedThrough} · {summary.totals.recorded} dari {summary.totals.expected} catatan siswa per JP tercatat</p>
        {days.length > 0 ? <ul className="divide-y">
          {days.map(day => {
            const params = new URLSearchParams({
              workspace: 'teaching', view: 'attendance-recap', academicYear: period.academicYear,
              semester: String(period.semester), attendanceFrom: day.date, attendanceTo: day.date,
            });
            return <li key={day.date} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <span>{day.date} · {day.unknown} catatan siswa per JP belum tercatat</span>
              <Link href={`/dashboard/akademik?${params}`} className={linkStyle}>Periksa JP tanggal ini</Link>
            </li>;
          })}
        </ul> : <p className="text-sm text-muted-foreground">{summary.totals.expected === 0 ? 'Belum ada JP dalam cakupan rekap.' : 'Semua JP pada rekap sudah tercatat.'}</p>}
        </>}
      </section>;
    }

    const canWali = teacher && authority.can('report.wali.manage');
    const corrections = teacher && authority.can('lms.own.manage') && authority.can('lms.read')
      ? await readCorrectionFollowUp(token, period) : undefined;
    const classes = (coordination || canWali) && authority.can('report.read')
      ? await readReportFollowUpClasses(token) : [];
    const scope = classes?.filter(entry => coordination || entry.canManageDraft);
    const selected = scope?.find(entry => entry.id === query.rombel) ?? (!query.rombel && scope?.length === 1 ? scope[0] : undefined);
    const stages = selected ? await readReportFollowUp(token, period, selected.id) : null;
    const reportLink = (status: string) => '/dashboard/rapor?' + new URLSearchParams({
      classId: selected?.id ?? '', status, academicYear: period.academicYear, semester: String(period.semester),
    });
    const canReviewAttendance = waka || principal || (canWali && selected?.canManageDraft);
    return <>
      <section className={panel}>
        <h2 className="font-semibold">{coordination ? 'Koordinasi distribusi rapor' : 'Rapor rombel binaan'}</h2>
        <p className="text-sm text-muted-foreground">Pilih rombel untuk melihat tahap serta pekerjaan yang dapat dilanjutkan.</p>
        {scope ? (
          <form method="get" className="flex flex-wrap items-end gap-2">
            <input type="hidden" name="bagian" value="semester" />
            <label className="flex flex-col gap-1 text-sm font-medium">Rombel
              <select name="rombel" defaultValue={selected?.id ?? ''} required className="min-h-11 rounded-md border bg-background px-3">
                <option value="">Pilih rombel</option>
                {scope.map(entry => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
              </select>
            </label>
            <button type="submit" disabled={scope.length === 0} className={linkStyle}>Tampilkan</button>
          </form>
        ) : <p role="status">Daftar rombel belum dapat diperiksa.</p>}
        {scope?.length === 0 && <p className="text-sm text-muted-foreground">Tidak ada rombel rapor dalam cakupan akun ini.</p>}
        {selected && !stages && <p role="status">Kesiapan rapor rombel ini belum dapat diperiksa.</p>}
        {selected && stages && <>
          <h3 className="font-semibold">{stages.className}</h3>
          <ul className="divide-y">
            {stages.attendanceChanged > 0 && <li className="flex flex-wrap items-center justify-between gap-2 py-2">
              <div><p className="font-medium">Sumber kehadiran berubah · {stages.attendanceChanged} siswa</p>
                <p className="text-sm text-muted-foreground">Cocokkan perubahan JP dengan sumber rapor rombel.</p></div>
              {canReviewAttendance && <Link className={linkStyle}
                href={`${reportLink('')}&pemeriksaan=presensi#pemeriksaan-rapor`}>Periksa perubahan presensi JP</Link>}
            </li>}
            {([
              [stages.prepare, 'Draf perlu disiapkan atau dilengkapi', 'Wali Kelas', canWali && selected.canManageDraft ? 'Buka rapor rombel' : null, ''],
              [stages.review, 'Draf siap diperiksa', 'Waka Kurikulum', waka ? 'Buka pemeriksaan' : null, 'draft'],
              [stages.publish, 'Rapor menunggu penerbitan', 'Kepala Sekolah', principal ? 'Buka penerbitan' : null, 'checked'],
              [stages.distribute, 'Rapor menunggu distribusi', 'Petugas berwenang', authority.can('report.distribute') ? 'Buka distribusi' : null, 'published'],
              [stages.verify, 'Rapor perlu verifikasi ulang', 'Petugas berwenang', 'Lihat rapor rombel', ''],
              [stages.distributed, 'Rapor sudah dibagikan', '', null, ''],
            ] as const).filter(([count]) => count > 0).map(([count, label, owner, action, status]) => (
              <li key={label} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <div><p className="font-medium">{label} · {count} siswa</p>{owner && <p className="text-sm text-muted-foreground">{owner}</p>}</div>
                {action && <Link className={linkStyle} href={reportLink(status)}>{action}</Link>}
              </li>
            ))}
          </ul>
          {stages.attendance > stages.attendanceChanged && <p className="text-sm text-muted-foreground">
            {stages.attendance - stages.attendanceChanged} siswa memiliki catatan validasi JP lain. Buka pemeriksaan rombel pada Rapor untuk melihat tanggal dan tindakan yang disarankan.
          </p>}
          <p className="text-sm text-muted-foreground">Diperiksa {timeFormat.format(new Date(stages.checkedAt))} WIB</p>
        </>}
      </section>
      {corrections !== undefined && <section className={panel}>
        <h2 className="font-semibold">Koreksi dan nilai</h2>
        {corrections ? <ul className="divide-y">
          {corrections.sessions.map(item => <li key={item.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
            <div><p className="font-medium">{item.title}</p><p className="text-sm text-muted-foreground">{item.className ?? 'Sesi asesmen'} · {item.pending} kiriman menunggu skor</p></div>
            <Link className={linkStyle} href={`/dashboard/akademik?${new URLSearchParams({ workspace: 'teaching', view: 'correction', sessionId: item.id, academicYear: period.academicYear, semester: String(period.semester) })}`}>Buka koreksi</Link>
          </li>)}
        </ul> : <p role="status">Antrean koreksi belum dapat diperiksa.</p>}
        {corrections?.hasMore && <p className="text-sm text-muted-foreground">Menampilkan 20 sesi. Buka daftar koreksi untuk sesi lainnya.</p>}
        {corrections?.sessions.length === 0 && <p className="text-sm text-muted-foreground">Tidak ada kiriman reguler yang menunggu skor.</p>}
        <Link className={linkStyle} href="/dashboard/akademik?workspace=teaching&view=correction">Lihat daftar koreksi</Link>
      </section>}
      {coordination && authority.can('academic.period.read') && <Link className={linkStyle} href="/dashboard/penutupan-semester">Buka kesiapan penutupan semester</Link>}
    </>;
  }

  return <main className="mx-auto max-w-6xl space-y-4">
    <RefreshFollowUp />
    <header>
      <p className="text-sm text-muted-foreground">{period.academicYear} · Semester {period.semester}</p>
      <h1 className="mt-1 text-2xl font-bold">{coordination ? 'Tindak Lanjut dan Koordinasi' : 'Tindak Lanjut Saya'}</h1>
    </header>
    <nav aria-label="Periode pekerjaan" className="flex flex-wrap gap-2">
      {tabs.map(([key, label]) => <Link key={key} href={`${followUpHref}?bagian=${key}`} prefetch={false} aria-current={active === key ? 'page' : undefined}
        className={`${linkStyle} ${active === key ? followUpAccent : ''}`}>{label}</Link>)}
    </nav>
    {await content()}
  </main>;
}
