'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';

type Job = { id: string; state: 'queued' | 'working' | 'ready' | 'failed'; complete: number; total: number };

export default function ReportExport({ classId, year, semester }: { classId: string; year: string; semester: number }) {
  const params = new URLSearchParams({ classId, year, semester: String(semester) }).toString();
  const [job, setJob] = useState<Job | null>(null);
  const [starting, setStarting] = useState(false);
  const [message, setMessage] = useState('');
  const [versionUnavailable, setVersionUnavailable] = useState(false);
  const [confirmNewVersion, setConfirmNewVersion] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const action = useRef<HTMLButtonElement>(null);
  const active = job?.state === 'queued' || job?.state === 'working';
  const id = job?.id;
  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch(`/rapor/ekspor?${params}`, { cache: 'no-store', signal: controller.signal });
        if (response.ok) {
          const current = await response.json() as Job | null;
          if (current && !controller.signal.aborted) setJob(previous => previous ?? current);
        }
      } catch { /* Export can still be requested if the previous status cannot be read. */ }
    })();
    return () => controller.abort();
  }, [params]);
  useEffect(() => {
    if (!id || !active) return;
    let handle: ReturnType<typeof setTimeout>;
    const controller = new AbortController();
    const poll = async () => {
      try {
        const result = await fetch(`/rapor/ekspor?${params}&id=${id}`, { cache: 'no-store', signal: controller.signal });
        if (result.status === 429 || result.status >= 500) {
          if (!controller.signal.aborted) handle = setTimeout(poll, 4000);
          return;
        }
        if (!result.ok) {
          if (!controller.signal.aborted) {
            setVersionUnavailable(result.status === 409);
            if (result.status !== 409) setMessage('Izin ekspor perlu diperiksa sebelum melanjutkan.');
            setJob(null);
          }
          return;
        }
        const current = await result.json() as Job;
        if (controller.signal.aborted) return;
        setJob(current);
        if (current.state === 'working' || current.state === 'queued') handle = setTimeout(poll, 2500);
      } catch { if (!controller.signal.aborted) handle = setTimeout(poll, 4000); }
    };
    handle = setTimeout(poll, 2000);
    return () => { clearTimeout(handle); controller.abort(); };
  }, [active, id, params]);

  async function start(retryId?: string) {
    setStarting(true);
    setMessage('');
    try {
      const query = new URLSearchParams(params);
      if (retryId !== undefined) query.set('id', retryId);
      const response = await fetch(`/rapor/ekspor?${query}`, { method: 'POST' });
      if (response.status === 409 && retryId !== undefined) {
        setVersionUnavailable(true);
        setConfirmNewVersion(true);
        return false;
      }
      if (!response.ok) {
        const data = await response.json().catch(() => null) as { message?: string } | null;
        setMessage(data?.message ?? 'Ekspor belum dapat disiapkan.');
        return false;
      }
      setJob(await response.json() as Job);
      setVersionUnavailable(false);
      return true;
    } catch {
      setMessage('Ekspor belum dapat disiapkan. Coba lagi saat tersambung.');
      return false;
    }
    finally { setStarting(false); }
  }

  return <div ref={panel} tabIndex={-1} className="flex flex-wrap items-center gap-3 rounded-lg border p-3">
    <Button ref={action} variant="outline" className="min-h-11" disabled={starting || active} onClick={() => {
      if (versionUnavailable) {
        setMessage('');
        setConfirmNewVersion(true);
      } else {
        void start(job?.state === 'failed' ? job.id : undefined);
      }
    }}>
      {versionUnavailable ? 'Ekspor versi terbaru' : job?.state === 'failed' ? 'Coba lagi ekspor' : 'Ekspor rombel'}
    </Button>
    {job && active && <span role="status">{job.complete}/{job.total} PDF selesai</span>}
    {job?.state === 'failed' && !versionUnavailable && <span role="alert">PDF ke-{job.complete + 1} gagal diperiksa. Coba kembali untuk versi yang sama.</span>}
    {job?.state === 'ready' && <Button asChild className="min-h-11">
      <a href={`/rapor/ekspor?${params}&id=${job.id}&download=1`}>Unduh ZIP</a>
    </Button>}
    {!confirmNewVersion && (message || versionUnavailable) &&
      <span role="status">{message || 'Pekerjaan ekspor sebelumnya tidak dapat dilanjutkan.'}</span>}
    <ConfirmDialog open={confirmNewVersion} onOpenChange={setConfirmNewVersion}
      title="Mulai ekspor baru?"
      description="Pekerjaan sebelumnya tidak dapat dilanjutkan. Ekspor baru akan membuat ulang PDF dari data rapor terbaru."
      variant="info"
      confirmLabel="Mulai ekspor baru"
      error={message}
      restoreFocus={() => (action.current?.disabled ? panel.current : action.current)?.focus()}
      onConfirm={() => start()} />
  </div>;
}
