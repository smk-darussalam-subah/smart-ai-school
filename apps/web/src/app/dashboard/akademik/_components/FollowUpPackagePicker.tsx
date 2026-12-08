'use client';

import { useEffect, useRef, useState } from 'react';

const field = 'min-h-11 w-full rounded-lg border border-[var(--staff-line)] bg-[var(--staff-surface,#fff)] px-3 text-sm text-[var(--staff-text,#0f172a)]';
const action = 'min-h-11 min-w-11 rounded-lg px-2 text-sm font-semibold underline underline-offset-2';

type PackageRow = { id: string; title: string; version: number };
type Page = { sourcePackageId: string | null; sourcePackage?: Omit<PackageRow, 'id'> | null; rows: PackageRow[]; next: string | null };

export default function FollowUpPackagePicker({ sessionId, value, onChange, disabled, onBank }: {
  sessionId: string; value: string; onChange: (value: string) => void; disabled?: boolean; onBank?: () => void;
}) {
  const [page, setPage] = useState<Page | null>(null);
  const [request, setRequest] = useState<{ cursor: string | null }>({ cursor: null });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const choice = useRef({ value, onChange });
  useEffect(() => { choice.current = { value, onChange }; }, [value, onChange]);

  useEffect(() => {
    const abort = new AbortController();
    const cursor = request.cursor;
    const query = cursor ? '?after=' + encodeURIComponent(cursor) : '';
    setLoading(true);
    setError('');
    fetch('/api/backend/exam-schedule/' + sessionId + '/teacher-follow-up-packages' + query,
      { signal: abort.signal, cache: 'no-store' }).then(async response => {
      if (abort.signal.aborted) return;
      if (response.redirected || [401, 403, 404].includes(response.status)) {
        setPage(null);
        choice.current.onChange('');
        throw new Error('Akses paket berubah. Muat ulang untuk memeriksa penugasan.');
      }
      if (!response.ok) throw new Error('Paket belum dapat dimuat. Coba lagi.');
      const data: Page = await response.json();
      if (abort.signal.aborted) return;
      setPage(previous => cursor && previous
        ? { ...data, rows: [...new Map([...previous.rows, ...data.rows].map(row => [row.id, row])).values()] }
        : data);
    }).catch(cause => {
      if (!abort.signal.aborted) setError(cause instanceof Error ? cause.message : 'Paket belum dapat dimuat.');
    }).finally(() => { if (!abort.signal.aborted) setLoading(false); });
    return () => abort.abort();
  }, [sessionId, request]);

  const sourceTitle = page?.sourcePackage && page.sourcePackage.title + ' · v' + page.sourcePackage.version;
  const selected = value === page?.sourcePackageId ? sourceTitle : page?.rows.find(row => row.id === value);
  const selectedLabel = typeof selected === 'string' ? selected : selected && selected.title + ' · v' + selected.version;

  return <section className="space-y-2 rounded-lg border border-[var(--staff-line)] p-3" aria-label="Sumber soal">
    <label className="grid min-w-0 gap-1 text-sm font-semibold">Paket soal untuk tindak lanjut
      <select className={field} value={value} disabled={disabled || !page} onChange={event=>onChange(event.target.value)}>
        <option value="">Pilih paket</option>
        {page?.sourcePackageId && <optgroup label="Riwayat ujian asal">
          <option value={page.sourcePackageId}>{sourceTitle || 'Gunakan paket dari riwayat ujian asal'}</option>
        </optgroup>}
        {Boolean(page?.rows.length) && <optgroup label="Paket setara">{page?.rows.filter(row=>row.id!==page.sourcePackageId).map(row=>
          <option key={row.id} value={row.id}>{row.title} · v{row.version}</option>)}</optgroup>}
      </select>
    </label>
    {selectedLabel && <p className="break-words text-sm"><strong>{value === page?.sourcePackageId ? 'Riwayat ujian' : 'Paket setara'}</strong> · {selectedLabel}</p>}
    {page && !page.sourcePackageId && <p className="text-sm text-[var(--staff-muted)]">
      Paket asal tidak tersedia untuk dipakai ulang. Pilih paket setara dengan cakupan dan bobot sesuai ujian asal.
    </p>}
    {loading && <p role="status" className="text-sm">Memuat paket soal…</p>}
    {error && <p role="alert" className="text-sm">{error} <button type="button" className={action} disabled={disabled}
      onClick={() => setRequest({ cursor: page ? request.cursor : null })}>Coba lagi</button></p>}
    {page && !page.sourcePackageId && !page.rows.length && <p className="text-sm font-semibold">Belum ada paket setara.</p>}
    {page && <div className="flex flex-wrap gap-1">
      {page.next && <button type="button" className={action} disabled={disabled || loading} onClick={()=>setRequest({ cursor: page.next })}>
        Muat paket lain
      </button>}
      {onBank && <button type="button" className={action} disabled={disabled} onClick={onBank}>Buka Bank Soal</button>}
      {!value && onBank && <button type="button" className={action} disabled={disabled || loading} onClick={()=>setRequest({ cursor: null })}>
        Muat ulang pilihan
      </button>}
    </div>}
  </section>;
}

