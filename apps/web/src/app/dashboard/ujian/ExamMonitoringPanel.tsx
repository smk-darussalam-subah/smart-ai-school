'use client';

import { useEffect, useState } from 'react';

type Activity = {
  sessionId: string;
  title: string;
  subject: string | null;
  className: string | null;
  kind: 'regular' | 'makeup' | 'remedial';
  scheduled: boolean;
  admission: 'open' | 'upcoming' | 'closed';
  working: number;
  pendingFinal: number;
};
type Snapshot = { asOf: string; rows: Activity[]; next: string | null };
const refreshMs = 15_000;
const staleMs = 3 * refreshMs;
const time = new Intl.DateTimeFormat('id-ID', {
  timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit', second: '2-digit',
});
const kindLabel = { regular: 'Reguler', makeup: 'Susulan', remedial: 'Remedial guru' };
const admissionBadge = {
  open: { label: 'Dibuka', tone: 'bg-emerald-50 text-emerald-800' },
  upcoming: { label: 'Belum dibuka', tone: 'bg-blue-50 text-blue-800' },
  closed: { label: 'Ditutup', tone: 'border border-[var(--staff-line,#cbd5e1)] text-[var(--staff-text,#0f172a)]' },
  unknown: { label: 'Belum diketahui', tone: 'bg-amber-50 text-amber-800' },
} as const;
const muted = 'text-[var(--staff-muted,#475569)]';
const button = 'min-h-11 rounded-lg border border-[var(--staff-line,#cbd5e1)] px-3 py-2 text-sm font-semibold disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--staff-focus,#0965ab)]';
const badge = 'inline-flex max-w-full items-center rounded-full px-2.5 py-1 text-xs font-semibold leading-tight';
const hasActivity = (row: Activity) => row.admission === 'open' || row.working > 0;

export function ExamMonitoringPanel({ onMonitor }: {
  onMonitor: (id: string, trigger: HTMLButtonElement) => void;
}) {
  const [cursors, setCursors] = useState<string[]>([]);
  const after = cursors.at(-1);
  const [refresh, setRefresh] = useState(0);
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [status, setStatus] = useState<'loading' | 'fresh' | 'stale' | 'denied'>('loading');

  useEffect(() => {
    let active = true;
    let request: AbortController | undefined;
    let expiry: ReturnType<typeof setTimeout> | undefined;
    let receivedAt: number | undefined;
    const expireIfOld = () => {
      if (receivedAt !== undefined && performance.now() - receivedAt >= staleMs) setStatus('stale');
    };
    async function read() {
      if (!active || request || document.visibilityState !== 'visible') return;
      expireIfOld();
      const controller = new AbortController();
      request = controller;
      const timeout = setTimeout(() => controller.abort(), 10_000);
      try {
        const path = after ? '?after=' + encodeURIComponent(after) : '';
        const response = await fetch('/api/backend/exam-schedule/monitoring' + path, {
          signal: controller.signal, cache: 'no-store',
        });
        if (!active) return;
        if (response.status === 401 || response.status === 403 || response.status === 404) {
          clearTimeout(expiry);
          receivedAt = undefined;
          setSnapshot(undefined);
          setStatus('denied');
          return;
        }
        if (!response.ok) throw new Error('monitor');
        const value = await response.json() as Snapshot;
        if (!active) return;
        const snapshotTime = Date.parse(value.asOf);
        if (!Array.isArray(value.rows) || !Number.isFinite(snapshotTime)) throw new Error('monitor');
        const responseTime = Date.parse(response.headers.get('date') ?? '');
        const age = Math.max(0, (Number.isFinite(responseTime) ? responseTime : Date.now()) - snapshotTime);
        receivedAt = performance.now() - age;
        const fresh = age < staleMs;
        setSnapshot(fresh ? {
          ...value,
          rows: [...value.rows].sort((a, b) => Number(hasActivity(b)) - Number(hasActivity(a))),
        } : value);
        setStatus(fresh ? 'fresh' : 'stale');
        clearTimeout(expiry);
        if (age < staleMs) expiry = setTimeout(expireIfOld, staleMs - age + 20);
      } catch {
        if (active) setStatus((current) => current === 'denied' ? current : 'stale');
      } finally {
        clearTimeout(timeout);
        if (request === controller) request = undefined;
      }
    }
    const timer = setInterval(() => void read(), refreshMs);
    const onVisible = () => { if (document.visibilityState === 'visible') void read(); };
    document.addEventListener('visibilitychange', onVisible);
    void read();
    return () => {
      active = false;
      clearInterval(timer);
      clearTimeout(expiry);
      request?.abort();
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [after, refresh]);

  function changePage(next: string[]) {
    setSnapshot(undefined);
    setStatus('loading');
    setCursors(next);
  }

  return <section aria-labelledby="exam-monitoring-heading"
    className="space-y-4 rounded-xl border border-[var(--staff-line,#cbd5e1)] bg-[var(--staff-panel,#fff)] p-4 sm:p-5">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h2 id="exam-monitoring-heading" className="text-lg font-bold">Pantau Ujian</h2>
        <p className={`mt-1 text-sm ${muted}`}>Ditutup: peserta tidak dapat mulai ujian baru.</p>
      </div>
      <button type="button" className={button} disabled={status === 'loading'} onClick={() => {
        setStatus(snapshot ? 'stale' : 'loading');
        setRefresh(value => value + 1);
      }}>Perbarui data</button>
    </div>
    <p role={status === 'denied' ? 'alert' : 'status'} className={`rounded-lg px-3 py-2 text-sm ${status === 'stale' || status === 'denied'
      ? 'bg-amber-50 text-amber-800' : `bg-[var(--staff-inset,#f1f5f9)] ${muted}`}`}>
      {status === 'loading' ? 'Memuat aktivitas ujian…'
        : status === 'denied' ? 'Akses monitor tidak tersedia. Perbarui setelah izin dipulihkan.'
          : status === 'stale' ? `Data belum terkini. ${snapshot ? `Terakhir diterima ${time.format(new Date(snapshot.asOf))} WIB. ` : ''}Pilih Perbarui data.`
            : snapshot && `Diperbarui ${time.format(new Date(snapshot.asOf))} WIB · Data terkini`}
    </p>
    {snapshot && (snapshot.rows.length ? <ul className="divide-y divide-[var(--staff-line,#cbd5e1)]">
      {snapshot.rows.map((row) => {
        const gate = admissionBadge[status === 'fresh' ? row.admission : 'unknown'];
        return <li key={row.sessionId} className="grid gap-3 py-3 md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)_7rem] md:items-center">
          <div className="min-w-0">
            <h3 className="break-words font-semibold">{row.title}</h3>
            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className={`${badge} border border-[var(--staff-line,#cbd5e1)] ${muted}`}>{kindLabel[row.kind]}</span>
              {(row.subject || row.className) &&
                <p className={`break-words text-sm ${muted}`}>{[row.subject, row.className].filter(Boolean).join(' · ')}</p>}
            </div>
          </div>
          <dl className="grid grid-cols-2 gap-2 text-sm md:grid-cols-3">
            <div className="col-span-2 flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 md:col-span-1 md:block">
              <dt className={muted}>Jam masuk</dt>
              <dd className="md:mt-1"><span className={`${badge} ${gate.tone}`}>{gate.label}</span></dd>
            </div>
            <div className="flex min-w-0 flex-col justify-between gap-1">
              <dt className={muted}>Sedang mengerjakan</dt>
              <dd className="font-semibold tabular-nums">{status === 'fresh' ? row.working : '—'}</dd>
            </div>
            <div className="flex min-w-0 flex-col justify-between gap-1">
              <dt className={muted}>Sudah kirim, belum final</dt>
              <dd className="font-semibold tabular-nums">{status === 'fresh' ? row.pendingFinal : '—'}</dd>
            </div>
          </dl>
          {row.scheduled
            ? <button type="button" disabled={status !== 'fresh'} className={`${button} justify-self-start`}
                onClick={event => onMonitor(row.sessionId, event.currentTarget)}>Pantau sesi</button>
            : <p className={`text-sm ${muted}`}>Ringkasan saja</p>}
        </li>;
      })}
    </ul> : status === 'fresh' && <p className={`text-sm ${muted}`}>Belum ada sesi dalam cakupan Anda.</p>)}
    {status !== 'denied' && (after || snapshot?.next) &&
      <nav aria-label="Halaman monitor" className="flex flex-wrap gap-2">
        {status === 'fresh' && <p className={`basis-full text-sm ${muted}`}>Sesi yang dibuka atau masih dikerjakan didahulukan pada halaman ini.</p>}
        {after && <button type="button" className={button} disabled={status === 'loading'}
          onClick={() => changePage(cursors.slice(0, -1))}>Sesi sebelumnya</button>}
        {snapshot?.next && <button type="button" className={button} disabled={status !== 'fresh'}
          onClick={() => { if (snapshot.next) changePage([...cursors, snapshot.next]); }}>Sesi berikutnya</button>}
      </nav>}
  </section>;
}
