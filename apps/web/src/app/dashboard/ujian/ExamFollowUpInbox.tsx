'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import MixedFollowUpPlanner from './MixedFollowUpPlanner';
import { type FollowUpCursor, type FollowUpPage, type FollowUpRequest, followUpGroupKey, followUpLabel,
  followUpMeta, followUpName, followUpQuery, followUpRowKey, followUpStatus, followUpTone, groupFollowUps } from './exam-follow-up-ui';

export type { FollowUpRequest } from './exam-follow-up-ui';

const endpoint = '/api/backend/exam-schedule/follow-ups';
const stages = { ready: 'Siap dijadwalkan', draft: 'Draf jadwal', published: 'Terbit' } as const;
const button = 'min-h-11 rounded-lg border border-[var(--staff-line)] px-3 py-2 text-sm font-semibold';
const primary = button + ' border-emerald-700 bg-emerald-700 text-white hover:bg-emerald-800';
const muted = 'text-sm text-[var(--staff-muted)]';
const denied = (response: Response) => response.redirected || response.status === 401 || response.status === 403;

export default function ExamFollowUpInbox({ onPlan, onSchedule, onReview, day }: {
  onPlan: (row: FollowUpRequest) => void; onSchedule: (day: string) => void;
  onReview: (sessionId: string, trigger: HTMLButtonElement) => void; day?: string;
}) {
  const [after, setAfter] = useState<FollowUpCursor | null>(null);
  const [page, setPage] = useState<FollowUpPage | null>(null);
  const [stage, setStage] = useState<keyof typeof stages>('ready');
  const [error, setError] = useState('');
  const [returnTarget, setReturnTarget] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [planner, setPlanner] = useState<{ rows: FollowUpRequest[]; group: boolean } | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const groupRead = useRef<AbortController | null>(null);

  const denyPlanning = useCallback(() => {
    groupRead.current?.abort();
    setBusy(false);
    setPlanner(null); setPage(null); setReturnTarget(null); setReason(''); setMessage('');
    setError('Akses Panitia berubah. Perbarui usulan setelah kewenangan dipulihkan.');
    requestAnimationFrame(() => heading.current?.focus());
  }, []);
  useEffect(() => () => groupRead.current?.abort(), []);
  useEffect(() => {
    const controller = new AbortController();
    fetch(endpoint + followUpQuery(after), { signal: controller.signal, cache: 'no-store' })
      .then(async response => {
        if (controller.signal.aborted) return;
        if (denied(response)) { denyPlanning(); return; }
        if (!response.ok) throw new Error();
        const data: FollowUpPage = await response.json();
        if (!controller.signal.aborted) setPage(data);
      }).catch(() => { if (!controller.signal.aborted) setError('Usulan belum dapat dibuka. Muat ulang untuk mencoba lagi.'); });
    return () => controller.abort();
  }, [after, refresh, denyPlanning]);

  function changePage(cursor: FollowUpCursor | null) {
    setPage(null); setError(''); setReturnTarget(null); setReason('');
    setAfter(cursor); setRefresh(value => value + 1);
  }

  async function openGroup(row: FollowUpRequest) {
    if (busy || groupRead.current) return;
    const controller = new AbortController();
    groupRead.current = controller;
    setBusy(true);
    setMessage('');
    const members: FollowUpRequest[] = [];
    try {
      let cursor: FollowUpCursor | null = null;
      do {
        const response = await fetch(endpoint + followUpQuery(cursor, followUpGroupKey(row)),
          { cache: 'no-store', signal: controller.signal });
        if (controller.signal.aborted) return;
        if (denied(response)) { denyPlanning(); return; }
        if (!response.ok) throw new Error();
        const data: FollowUpPage = await response.json();
        members.push(...data.rows);
        cursor = data.next;
        if (members.length > 100 || (members.length === 100 && cursor)) {
          setMessage('Kelompok melebihi 100 usulan. Gunakan Susun sesi campuran untuk membagi peserta ke beberapa penyimpanan.');
          return;
        }
      } while (cursor && !controller.signal.aborted);
      if (controller.signal.aborted) return;
      const available = members.filter(member => followUpStatus(member) === 'ready');
      if (!available.length) {
        setMessage('Kelompok sudah berubah. Daftar usulan diperbarui.');
        changePage(after);
        return;
      }
      setPlanner({ rows: available, group: true });
    } catch {
      if (!controller.signal.aborted) setMessage('Rincian kelompok belum dapat dibuka. Coba lagi.');
    } finally {
      if (groupRead.current === controller) groupRead.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  async function returnToTeacher(row: FollowUpRequest) {
    if (busy || !reason.trim()) return;
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch(endpoint + '/' + followUpRowKey(row) + '/return',
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ createdAt: row.createdAt, reason }) });
      if (denied(response)) { denyPlanning(); return; }
      if (!response.ok) throw new Error();
      setMessage('Usulan dikembalikan. Guru dapat menentukan tindak lanjut kembali.');
      changePage(after);
    } catch {
      setMessage('Pengembalian belum terkonfirmasi. Perbarui usulan untuk memeriksa status terbaru.');
    } finally { setBusy(false); }
  }

  const groups = groupFollowUps(page?.rows ?? [], row => row.schedule
    ? followUpGroupKey(row) + '/' + row.schedule.sessionId
    : row.packageId ? followUpGroupKey(row) : followUpRowKey(row));
  const visible = groups.filter(group => followUpStatus(group[0]!) === stage);
  if (planner) return <MixedFollowUpPlanner rows={planner.rows} next={planner.group ? null : page?.next ?? null}
    singleGroup={planner.group} day={day} onDenied={denyPlanning}
    onClose={() => { setPlanner(null); requestAnimationFrame(() => heading.current?.focus()); }}
    onSaved={savedDay => { setPlanner(null); setStage('draft'); changePage(null); onSchedule(savedDay); }} />;

  return <section aria-labelledby="follow-up-queue-heading" className="space-y-4">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h3 id="follow-up-queue-heading" ref={heading} tabIndex={-1} className="text-xl font-bold">Tindak lanjut Guru</h3>
        <p className={muted}>Tinjau kesiapan paket dan peserta yang diusulkan Guru. Atur jadwal sekali per kelompok atau gabungkan dalam satu ruang.</p>
      </div>
      <button type="button" className={button} disabled={busy} onClick={() => changePage(null)}>Perbarui usulan</button>
    </div>
    <div className="overflow-hidden rounded-xl border border-[var(--staff-line)] bg-[var(--staff-panel)]">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--staff-line)] p-3">
        <div role="group" aria-label="Status rencana" className="flex flex-wrap gap-2">
          {(Object.entries(stages) as [keyof typeof stages, string][]).map(([key, label]) =>
            <button type="button" key={key} className={button + (stage === key ? ' bg-[var(--staff-inset)] font-bold' : '')}
              aria-pressed={stage === key} disabled={busy} onClick={() => { setStage(key); setReturnTarget(null); }}>
              {label}{page && ' · ' + groups.filter(group => followUpStatus(group[0]!) === key).length}
            </button>)}
        </div>
        {page?.rows.some(row => !row.schedule && row.packageId) && <button type="button" className={primary} disabled={busy}
          onClick={() => setPlanner({ rows: page.rows, group: false })}>Susun sesi campuran</button>}
      </div>
      {message && <p role="status" className="px-4 pt-3 text-sm">{message}</p>}
      {error ? <p role="alert" className="p-4 text-sm">{error}</p> : !page ? <p role="status" className="p-4">Memuat usulan…</p>
        : !visible.length ? <p role="status" className={'p-4 ' + muted}>Belum ada kelompok dengan status ini pada halaman ini.</p>
        : <ul className="divide-y divide-[var(--staff-line)]">{visible.map(group => {
          const first = group[0]!;
          const key = first.schedule?.sessionId ?? followUpGroupKey(first) + (!first.packageId ? first.studentId : '');
          return <li key={key} className="space-y-3 p-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <span className={'inline-flex rounded-md px-2 py-1 text-xs font-bold ' + followUpTone[first.choice]}>{followUpLabel[first.choice]}</span>
                <h4 className="mt-1 break-words font-bold">{followUpName(first)}</h4>
                <p className={muted}>{followUpMeta(first)} · {group.length} peserta pada halaman ini</p>
                {!first.schedule && !first.packageId && <p className={muted}>Paket masih perlu dipilih.</p>}
              </div>
              {first.schedule ? <button type="button" className={button}
                onClick={event => first.schedule!.publishedAt ? onSchedule(first.schedule!.opensAt) : onReview(first.schedule!.sessionId, event.currentTarget)}>
                {first.schedule.publishedAt ? 'Buka daftar jadwal' : 'Periksa draf'}
              </button>
                : <button type="button" className={primary} disabled={busy} onClick={() => first.packageId ? void openGroup(first) : onPlan(first)}>
                  {first.packageId ? 'Atur jadwal' : 'Siapkan susulan'}
                </button>}
            </div>
            <details className="rounded-lg border border-[var(--staff-line)]">
              <summary className="min-h-11 cursor-pointer px-3 py-3 text-sm font-semibold">Lihat peserta</summary>
              <ul className="divide-y divide-[var(--staff-line)] border-t border-[var(--staff-line)] px-3">{group.map(row => {
                const id = followUpRowKey(row);
                return <li key={id} className="space-y-2 py-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0 break-words text-sm"><strong>{row.name}</strong>{row.note && <p className={muted}>{row.note}</p>}</div>
                    {!row.schedule && <button type="button" className={button} disabled={busy} aria-expanded={returnTarget === id}
                      onClick={() => { setReturnTarget(returnTarget === id ? null : id); setReason(''); }}>Kembalikan</button>}
                  </div>
                  {!row.schedule && returnTarget === id && <form className="space-y-2" onSubmit={event => { event.preventDefault(); void returnToTeacher(row); }}>
                    <label className="block text-sm">Alasan pengembalian
                      <textarea className="mt-1 block w-full rounded-lg border border-[var(--staff-line)] bg-transparent p-2" maxLength={500}
                        required value={reason} disabled={busy} onChange={event => setReason(event.target.value)} />
                    </label>
                    <div className="flex flex-wrap gap-2">
                      <button type="submit" className={primary} disabled={busy || !reason.trim()}>Kembalikan ke Guru</button>
                      <button type="button" className={button} disabled={busy} onClick={() => { setReturnTarget(null); setReason(''); }}>Batal</button>
                    </div>
                  </form>}
                </li>;
              })}</ul>
            </details>
          </li>;
        })}</ul>}
    </div>
    <div className="flex flex-wrap items-center gap-2">
      {after && <button type="button" className={button} disabled={busy} onClick={() => changePage(null)}>Halaman awal</button>}
      {page?.next && <button type="button" className={button} disabled={busy} onClick={() => changePage(page.next)}>Halaman berikutnya</button>}
      {busy && <p role="status" className={muted}>Memproses permintaan…</p>}
    </div>
  </section>;
}
