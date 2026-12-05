'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

export type ReportSemesterPolicy = {
  revision: number; publishAt: string | null; reviewDueAt: string | null;
  signingPlace: string | null; reflectionVersion: string | null;
};
const schoolTime = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Jakarta', year: 'numeric',
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const asLocalInput = (value: string | null | undefined) => value ? schoolTime.format(new Date(value)).replace(' ', 'T') : '';
const asInstant = (value: string) => value ? new Date(value + ':00+07:00').toISOString() : null;

export default function ReportSemesterSettings({ policy, academicYear, semester }: {
  policy: ReportSemesterPolicy | null; academicYear: string; semester: number;
}) {
  const router = useRouter();
  const [reviewDueAt, setReviewDueAt] = useState(asLocalInput(policy?.reviewDueAt));
  const [publishAt, setPublishAt] = useState(asLocalInput(policy?.publishAt));
  const [signingPlace, setSigningPlace] = useState(policy?.signingPlace ?? '');
  const [requireReflection, setRequireReflection] = useState(!!policy?.reflectionVersion);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  return <details className="mb-4 rounded-xl border bg-card p-4">
    <summary className="min-h-11 cursor-pointer py-3 font-semibold">Pengaturan rapor · {academicYear} Semester {semester}</summary>
    <form className="space-y-4" onSubmit={async event => {
      event.preventDefault();
      setBusy(true);
      setMessage('');
      try {
        const result = await fetch('/api/backend/report-semester/policy', {
          method: 'PUT', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ academicYear, semester, revision: policy?.revision ?? 0,
            reviewDueAt: asInstant(reviewDueAt), publishAt: asInstant(publishAt),
            signingPlace: signingPlace.trim() || null, requireReflection }),
        });
        setMessage(result.ok ? 'Pengaturan disimpan.'
          : result.status === 409 ? 'Pengaturan telah berubah. Muat ulang halaman dan periksa versi terbaru.'
            : 'Pengaturan belum tersimpan. Periksa jadwal dan izin Anda.');
        if (result.ok) router.refresh();
      } catch { setMessage('Jaringan terputus. Isian tetap tersedia untuk dicoba lagi.'); }
      finally { setBusy(false); }
    }}>
      <div className="grid gap-3 md:grid-cols-3">
        <label className="grid gap-1 text-sm">Target telaah (WIB)<Input type="datetime-local" value={reviewDueAt} onChange={e => setReviewDueAt(e.target.value)} /></label>
        <label className="grid gap-1 text-sm">Terbit dan bagikan (WIB)<Input type="datetime-local" value={publishAt} onChange={e => setPublishAt(e.target.value)} /></label>
        <label className="grid gap-1 text-sm">Tempat penandatanganan<Input maxLength={120} value={signingPlace} onChange={e => setSigningPlace(e.target.value)} /></label>
      </div>
      <label className="flex min-h-11 items-center gap-3 text-sm"><input type="checkbox" checked={requireReflection}
        onChange={e => setRequireReflection(e.target.checked)} />Refleksi wajib untuk membuka rapor yang dibagikan pada semester ini</label>
      {message && <p className="text-sm" role="status">{message}</p>}
      <Button type="submit" className="min-h-11" disabled={busy}>Simpan pengaturan</Button>
    </form>
  </details>;
}
