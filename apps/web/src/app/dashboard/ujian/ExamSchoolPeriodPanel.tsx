'use client';

import { CalendarDays } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { assessmentRequest } from './assessment-program-client';

type Period = { id: string; name: string; startDate: string; endDate: string; updatedAt: string };
type Snapshot = { day: string; canManage: boolean; rows: Period[] };
const endpoint = 'exam-schedule/operations/school-periods';
const field = 'min-h-11 w-full rounded-lg border border-[var(--staff-line,#cbd5e1)] bg-[var(--staff-panel,#fff)] px-3 py-2 text-sm';
const button = 'min-h-11 rounded-lg border border-[var(--staff-line,#cbd5e1)] px-3 py-2 text-sm font-semibold';
const primary = 'min-h-11 rounded-lg bg-emerald-700 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50';
const dateText = new Intl.DateTimeFormat('id-ID', { dateStyle: 'long', timeZone: 'UTC' });
const dateOnly = (date: string) => date.slice(0, 10);

export function ExamSchoolPeriodPanel({ day }: { day: string }) {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<Period | null>();
  const [reload, setReload] = useState(0);
  const [busy, setBusy] = useState(false);
  const flight = useRef(false);
  const editButton = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setLoading(true);
    setError('');
    assessmentRequest<Snapshot>(endpoint + '?day=' + day, 'GET', undefined, controller.signal)
      .then(value => { if (!controller.signal.aborted) setSnapshot(value); })
      .catch((cause: Error) => { if (!controller.signal.aborted) { setError(cause.message); setSnapshot(undefined); } })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [day, open, reload]);

  const current = snapshot?.day === day ? snapshot : undefined;
  const active = current?.rows.find(row => dateOnly(row.startDate) <= day && dateOnly(row.endDate) >= day);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (flight.current || !current?.canManage || loading) return;
    const data = new FormData(event.currentTarget);
    const start = String(data.get('start') ?? ''), end = String(data.get('end') ?? '');
    if (!start || !end || start > end) {
      setError('Tanggal selesai harus sama atau setelah tanggal mulai.');
      event.currentTarget.querySelector<HTMLInputElement>('[name="end"]')?.focus();
      return;
    }
    flight.current = true; setBusy(true); setError(''); setNotice('');
    try {
      await assessmentRequest(endpoint + (editing ? '/' + editing.id : ''), editing ? 'PUT' : 'POST', {
        name: data.get('name'), start, end, reason: data.get('reason'), confirmed: data.get('confirmed') === 'on',
        ...(editing ? { expectedUpdatedAt: editing.updatedAt } : {}),
      });
      setNotice(editing ? 'Periode ujian diperbarui.' : 'Periode ujian diterbitkan.');
      setEditing(undefined);
      setReload(value => value + 1);
      requestAnimationFrame(() => heading.current?.focus());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Periode ujian belum tersimpan.');
    } finally {
      flight.current = false; setBusy(false);
    }
  }

  return <section className="space-y-3 rounded-2xl border border-[var(--staff-line,#cbd5e1)] bg-[var(--staff-panel,#fff)] p-4"
    aria-labelledby="exam-school-period-title">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h2 id="exam-school-period-title" ref={heading} tabIndex={-1} className="flex items-center gap-2 text-lg font-semibold">
        <CalendarDays className="size-5" aria-hidden /> Mode ujian
      </h2>
      <button className={button} type="button" aria-expanded={open} onClick={() => setOpen(value => !value)}>
        {open ? 'Tutup periode ujian' : 'Lihat periode ujian'}
      </button>
    </div>
    {open && <>
      <p className="text-sm text-[var(--staff-muted,#475569)]">Periode terbit menjeda KBM reguler seluruh sekolah sampai akhir tanggal selesai (WIB). Jam pengerjaan mengikuti tiap sesi.</p>
      {loading && <p role="status">Memuat periode…</p>}
      {error && <div role="alert" className="rounded-lg bg-amber-50 p-3 text-amber-950 dark:bg-amber-950 dark:text-amber-100">
        {error} {!current && <button className={button} type="button" onClick={() => setReload(value => value + 1)}>Muat ulang</button>}
      </div>}
      {notice && <p role="status">{notice}</p>}
      {current && <>
        <p className="font-semibold">{active ? 'KBM reguler dijeda · ' + active.name : 'KBM mengikuti kalender pada tanggal yang dipilih.'}</p>
        {!!current.rows.length && <ul className="divide-y divide-[var(--staff-line,#cbd5e1)]">
          {current.rows.map(row => <li key={row.id} className="flex flex-wrap items-center justify-between gap-3 py-2">
            <div><strong>{row.name}</strong><p className="text-sm">{dateText.format(new Date(row.startDate))} – {dateText.format(new Date(row.endDate))}</p></div>
            {current.canManage && <button className={button} type="button" onClick={() => setEditing(row)}>Tinjau perubahan periode {row.name}</button>}
          </li>)}
        </ul>}
        {current.canManage && editing === undefined && <button ref={editButton} type="button" className={button} onClick={() => setEditing(null)}>Siapkan periode ujian</button>}
        {current.canManage && editing !== undefined && <form onSubmit={save} key={editing?.id ?? 'create'} className="grid gap-3 sm:grid-cols-2">
          <label className="grid gap-1 text-sm">Nama periode<input className={field} name="name" defaultValue={editing?.name} minLength={3} maxLength={120} required /></label>
          <label className="grid gap-1 text-sm">Alasan<input className={field} name="reason" minLength={8} maxLength={500} required /></label>
          <label className="grid gap-1 text-sm">Tanggal mulai (WIB)<input className={field} name="start" type="date" defaultValue={editing ? dateOnly(editing.startDate) : day} required /></label>
          <label className="grid gap-1 text-sm">Tanggal selesai (WIB)<input className={field} name="end" type="date" defaultValue={editing ? dateOnly(editing.endDate) : day} required /></label>
          <label className="flex min-h-11 items-center gap-2 text-sm sm:col-span-2"><input name="confirmed" type="checkbox" required /> Saya setuju KBM reguler seluruh sekolah dijeda pada rentang tanggal ini</label>
          <div className="flex gap-2"><button type="button" className={button} disabled={busy} onClick={() => {
            setEditing(undefined); requestAnimationFrame(() => editButton.current?.focus());
          }}>Batal</button><button className={primary} type="submit" disabled={busy || loading}>{editing ? 'Simpan revisi' : 'Terbitkan periode ujian'}</button></div>
        </form>}
      </>}
    </>}
  </section>;
}

