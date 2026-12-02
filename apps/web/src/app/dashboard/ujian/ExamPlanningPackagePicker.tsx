'use client';

import { useEffect, useId, useState } from 'react';

type PackageScope = 'draft' | 'other';
type PackagePage = {
  packages: { id: string; title: string; subject: string; version: number }[];
  nextCursor: string | null;
  allowsOtherPackages: boolean;
};
type PageRequest = { scope: PackageScope; after?: string };

export function ExamPlanningPackagePicker({ sessionId, value, onChange, disabled, control, onDenied, defaultOption }: {
  sessionId: string;
  value: string;
  onChange: (id: string) => void;
  disabled: boolean;
  control: string;
  onDenied?: () => void;
  defaultOption?: { packageId: string; title: string; version: number };
}) {
  const captionId = useId();
  const [request, setRequest] = useState<PageRequest>({ scope: 'draft' });
  const [page, setPage] = useState<PackagePage>();
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<{ message: string; restart: boolean }>();

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ scope: request.scope });
    if (request.after) params.set('after', request.after);
    async function load() {
      try {
        const response = await fetch(`/api/backend/exam-schedule/${sessionId}/planning-packages?${params}`, {
          cache: 'no-store', signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        if (response.redirected || [401, 403, 404].includes(response.status)) {
          if (response.redirected || response.status !== 404) onDenied?.();
          setPage(undefined);
          onChange('');
          setFailure({ restart: true, message: response.redirected || response.status === 401
            ? 'Sesi perlu diperbarui. Masuk kembali lalu muat ulang paket soal.'
            : 'Paket soal untuk draf ini tidak dapat diakses. Periksa draf dan izin Anda.' });
          return;
        }
        if (request.after && response.status === 400) {
          setPage(undefined);
          onChange('');
          setFailure({ restart: true, message: 'Daftar paket berubah. Muat ulang paket soal dari awal.' });
          return;
        }
        if (!response.ok) throw new Error('Paket soal belum dapat dimuat.');
        const next: PackagePage = await response.json();
        if (controller.signal.aborted) return;
        setPage((previous) => {
          if (!request.after || !previous) return next;
          const seen = new Set(previous.packages.map((pkg) => pkg.id));
          return { ...next, packages: [...previous.packages, ...next.packages.filter((pkg) => !seen.has(pkg.id))] };
        });
      } catch {
        if (!controller.signal.aborted) setFailure({ restart: false, message: 'Paket soal belum dapat dimuat.' });
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void load();
    return () => controller.abort();
  }, [onChange, onDenied, request, sessionId]);

  function load(next: PageRequest) {
    if (!next.after) {
      setPage(undefined);
      onChange('');
    }
    setFailure(undefined);
    setLoading(true);
    setRequest(next);
  }

  const exact = request.scope === 'draft';
  const packages = page?.packages ?? [];
  const showDefault = Boolean(page && defaultOption && value === defaultOption.packageId &&
    !packages.some(({ id }) => id === value));
  return <div className="min-w-0 space-y-2">
    <div className="grid min-w-0 gap-1 text-sm font-semibold">
      <label htmlFor={captionId + '-select'}>Paket soal</label>
      <select id={captionId + '-select'} className={`w-full min-w-0 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-600 ${control}`}
        aria-describedby={captionId} value={value} onChange={(event) => onChange(event.target.value)}
        disabled={disabled || (!packages.length && !showDefault)} required>
        <option value="">Pilih paket</option>
        {showDefault && defaultOption && <option value={defaultOption.packageId}>{defaultOption.title} · versi {defaultOption.version}</option>}
        {packages.map((pkg) => <option key={pkg.id} value={pkg.id}>
          {pkg.subject} · {pkg.title} · versi {pkg.version}
        </option>)}
      </select>
    </div>
    <div id={captionId} className="space-y-2 text-sm text-[var(--staff-muted,#475569)]">
      {loading && <p role="status">Memuat paket soal…</p>}
      {failure && <p role="alert">{failure.message}</p>}
      {!loading && !failure && page && (page.packages.length
        ? <p>{page.allowsOtherPackages
          ? exact ? 'Paket dengan judul yang sama dengan draf.' : 'Paket lain dari pengampu dan mata pelajaran yang sama.'
          : 'Paket terikat pada program asesmen.'}</p>
        : <p role="status">{exact ? 'Belum ada paket yang cocok untuk draf ini.' : 'Tidak ada paket lain untuk pengampu dan mata pelajaran ini.'}</p>)}
    </div>
    <div className="flex flex-wrap gap-2">
      {failure && <button type="button" className={control} disabled={disabled || loading}
        onClick={() => load(failure.restart ? { scope: request.scope } : { ...request })}>Muat ulang paket soal</button>}
      {!failure && page?.nextCursor && <button type="button" className={control} disabled={disabled || loading}
        onClick={() => load({ scope: request.scope, after: page.nextCursor ?? undefined })}>Muat paket berikutnya</button>}
      {page?.allowsOtherPackages && <button type="button" className={control} disabled={disabled || loading}
        onClick={() => load({ scope: exact ? 'other' : 'draft' })}>
        {exact ? 'Lihat paket lain' : 'Kembali ke paket sesuai draf'}
      </button>}
    </div>
  </div>;
}
