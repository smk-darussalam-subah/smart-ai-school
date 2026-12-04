'use client';

import { useEffect, useState } from 'react';

export type FollowUpRequest = {
  sessionId: string; studentId: string; title: string; className: string; name: string;
  choice: 'absence' | 'improvement'; note: string | null; sourceOpensAt: string;
  createdAt: string;
  evidenceVersion: string;
  schedule: { opensAt: string; publishedAt: string | null } | null;
};
type Cursor = { createdAt: string; sessionId: string; studentId: string };
type Page = { rows: FollowUpRequest[]; next: Cursor | null };

export default function ExamFollowUpInbox({ onPlan, onSchedule }: {
  onPlan: (row: FollowUpRequest) => void; onSchedule: (day: string) => void;
}) {
  const [after, setAfter] = useState<Cursor | null>(null);
  const [page, setPage] = useState<Page | null>(null);
  const [error, setError] = useState('');
  const [returnTarget, setReturnTarget] = useState<FollowUpRequest | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const query = after ? '?after=' + encodeURIComponent([after.createdAt, after.sessionId, after.studentId].join('/')) : '';
    fetch('/api/backend/exam-schedule/follow-ups' + query, { signal: controller.signal, cache: 'no-store' })
      .then(async response => {
        if (response.redirected || !response.ok) throw new Error();
        const data: Page = await response.json();
        if (!controller.signal.aborted) setPage(data);
      }).catch(() => { if (!controller.signal.aborted) setError('Usulan belum dapat dibuka. Periksa izin Panitia atau muat ulang.'); });
    return () => controller.abort();
  }, [after, refresh]);
  const changePage = (cursor: Cursor | null) => { setPage(null); setError(''); setAfter(cursor); setRefresh(v => v + 1); };
  async function returnToTeacher(row: FollowUpRequest) {
    if (busy || !reason.trim()) return;
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch('/api/backend/exam-schedule/follow-ups/' + row.sessionId + '/' + row.studentId + '/return',
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ createdAt: row.createdAt, reason }) });
      if (response.redirected || !response.ok) throw new Error();
      setReturnTarget(null);
      setReason('');
      setMessage('Usulan dikembalikan. Guru dapat menentukan tindak lanjut kembali.');
    } catch {
      setMessage('Pengembalian belum terkonfirmasi. Periksa status usulan terbaru.');
    } finally { setBusy(false); changePage(after); }
  }

  const button = 'min-h-11 rounded-lg border border-[var(--staff-line)] px-3 py-2 text-sm font-semibold';
  return <div className="space-y-3">
    <div className="flex flex-wrap items-center justify-between gap-2"><h3 className="font-bold">Usulan tindak lanjut Guru</h3>
      <button type="button" className={button} onClick={() => changePage(after)}>Perbarui usulan</button></div>
    {message && <p role="status">{message}</p>}
    {error ? <p role="alert">{error}</p> : !page ? <p role="status">Memuat usulan…</p>
      : !page.rows.length ? <p role="status">Belum ada usulan penjadwalan pada halaman ini.</p>
      : <ul className="divide-y divide-[var(--staff-line)]">{page.rows.map(row =>
        <li key={row.sessionId + row.studentId} className="flex flex-wrap items-center justify-between gap-3 py-3">
          <div className="min-w-0 break-words">
            <strong>{row.name}</strong>
            <p className="text-sm">{row.title} · {row.className}</p>
            <p className="text-sm text-[var(--staff-muted,#475569)]">{row.choice === 'absence' ? 'Susulan ketidakhadiran' : 'Perbaikan nilai'}
              {' · '}{row.schedule ? row.schedule.publishedAt ? 'Sudah terbit' : 'Draf tersedia' : 'Menunggu Panitia'}</p>
            {row.note && <p className="text-sm">{row.note}</p>}
          </div>
          {row.schedule ? <button type="button" className={button} onClick={() => row.schedule && onSchedule(row.schedule.opensAt)}>Buka daftar jadwal</button>
            : <div className="flex flex-wrap gap-2">
              <button type="button" className={button} disabled={busy} onClick={() => onPlan(row)}>Siapkan susulan</button>
              <button type="button" className={button} disabled={busy} aria-expanded={returnTarget?.sessionId === row.sessionId && returnTarget.studentId === row.studentId}
                onClick={() => { setReturnTarget(row); setReason(''); }}>Kembalikan</button>
            </div>}
          {!row.schedule && returnTarget?.sessionId === row.sessionId && returnTarget.studentId === row.studentId &&
            <form className="w-full space-y-2 rounded-lg border border-[var(--staff-line)] p-3"
              onSubmit={event => { event.preventDefault(); void returnToTeacher(row); }}>
              <label className="block">Alasan pengembalian
                <textarea className="block w-full rounded-lg border border-[var(--staff-line)] bg-transparent p-2" maxLength={500}
                  required value={reason} disabled={busy} onChange={event => setReason(event.target.value)} />
              </label>
              <button type="submit" className={button} disabled={busy || !reason.trim()}>Kembalikan ke Guru</button>
              {' '}<button type="button" className={button} disabled={busy} onClick={() => { setReturnTarget(null); setReason(''); }}>Batal</button>
            </form>}
        </li>)}</ul>}
    <div className="flex gap-2">
      {after && <button type="button" className={button} onClick={() => changePage(null)}>Halaman awal</button>}
      {page?.next && <button type="button" className={button} onClick={() => changePage(page.next)}>Halaman berikutnya</button>}
    </div>
  </div>;
}
