'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { ClipboardCheck, LoaderCircle } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';

type Finding = { code: string; severity: 'block' | 'warning'; title: string; detail: string; owner: string; action: string };
type Readiness = {
  className: string;
  students: { studentId: string; studentName: string; findings: Finding[] }[];
};
type Filter = 'all' | 'block' | 'warning';

export default function ReportReadiness({ classes, classId, onClassChange, year, semester, revision }: {
  classes: { id: string; name: string }[]; classId: string; onClassChange: (value: string) => void;
  year: string; semester: number; revision: number;
}) {
  const id = useId();
  const [filter, setFilter] = useState<Filter>('all');
  const [result, setResult] = useState<{ key: string; data: Readiness } | null>(null);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const request = useRef<AbortController | null>(null);
  const scope = `${classId}:${year}:${semester}:${revision}`;
  const readings = result?.key === scope ? result.data : null;
  const groups = readings?.students.filter(student => student.findings.length > 0) ?? [];
  const filtered = groups.map(student => ({
    ...student, findings: student.findings.filter(finding => filter === 'all' || finding.severity === filter),
  })).filter(student => student.findings.length);

  useEffect(() => {
    setPending(false);
    setError('');
    setResult(null);
    return () => request.current?.abort();
  }, [scope]);

  async function read() {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    setError('');
    setResult(null);
    const params = new URLSearchParams({ classId, academicYear: year, semester: String(semester) });
    try {
      const response = await fetch(`/api/backend/report-cards/readiness?${params}`, { cache: 'no-store', signal: controller.signal });
      if (controller.signal.aborted) return;
      if (!response.ok) {
        setError([401, 403].includes(response.status)
          ? 'Akses pemeriksaan sudah tidak berlaku. Periksa izin atau masuk kembali.'
          : 'Pemeriksaan belum berhasil dimuat. Coba lagi.');
        return;
      }
      const data: Readiness = await response.json();
      if (!controller.signal.aborted) setResult({ key: scope, data });
    } catch {
      if (!controller.signal.aborted) setError('Pemeriksaan belum berhasil dimuat. Coba lagi.');
    } finally {
      if (!controller.signal.aborted) setPending(false);
    }
  }

  return <section className="min-w-0 rounded-xl border bg-card p-4 text-card-foreground sm:p-5" aria-labelledby={id}>
    <header className="flex items-start gap-3">
      <ClipboardCheck className="mt-0.5 size-5 shrink-0 text-emerald-700 dark:text-emerald-300" aria-hidden="true" />
      <div><h2 id={id} className="font-semibold">Pemeriksaan rapor</h2>
        <p className="mt-1 text-sm text-muted-foreground">Cocokkan draf, nilai, kehadiran, dan kesiapan cetak rombel sebelum melanjutkan.</p>
      </div>
    </header>
    <div className="mt-4 flex flex-wrap items-end gap-3">
      <div className="min-w-0 flex-1 sm:max-w-xs">
        <Label htmlFor={id + '-class'}>Rombel pemeriksaan</Label>
        <select id={id + '-class'} value={classId} onChange={event => onClassChange(event.target.value)}
          className="mt-1 block min-h-11 w-full rounded-md border border-input bg-background px-3 text-sm">
          {classes.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </div>
      <Button type="button" variant="outline" className="min-h-11" disabled={!classId || pending} onClick={() => void read()}>
        {pending && <LoaderCircle className="mr-2 size-4 animate-spin" aria-hidden="true" />}
        {pending ? 'Memeriksa…' : 'Periksa kesiapan'}
      </Button>
    </div>
    {pending && <p className="mt-3 text-sm text-muted-foreground" role="status">Memeriksa sumber rapor rombel…</p>}
    {error && <p className="mt-3 text-sm text-destructive" role="alert">{error}</p>}
    {readings && <div className="mt-4 space-y-3 border-t pt-4">
      <p className="text-sm" role="status">
        <strong>{readings.className}</strong> · {readings.students.length} siswa · {groups.filter(student => student.findings.some(finding => finding.severity === 'block')).length} siswa perlu perbaikan
      </p>
      <div className="flex flex-wrap gap-2" role="group" aria-label="Filter temuan">
        {([['all','Semua temuan'],['block','Penghambat'],['warning','Catatan']] as const).map(([value, label]) =>
          <Button key={value} variant={filter === value ? 'secondary' : 'outline'} type="button"
            aria-pressed={filter === value} className="min-h-11" onClick={() => setFilter(value)}>{label}</Button>)}
      </div>
      {filtered.length > 0 ? <ul className="divide-y rounded-lg border">
        {filtered.map(student => <li key={student.studentId}>
          <details className="px-3">
            <summary className="min-h-11 cursor-pointer py-3 text-sm font-semibold">{student.studentName} · {student.findings.length} temuan</summary>
            <ul className="space-y-3 pb-3 pl-1">
              {student.findings.map(finding => <li key={finding.code} className="border-t pt-3 text-sm">
                <Badge variant={finding.severity === 'block' ? 'destructive' : 'secondary'}>
                  {finding.severity === 'block' ? 'Penghambat' : 'Catatan'}
                </Badge>
                <h3 className="mt-1 font-semibold">{finding.title}</h3>
                <p className="mt-1 text-muted-foreground">{finding.detail}</p>
                <p className="mt-1"><strong>{finding.owner}:</strong> {finding.action}</p>
              </li>)}
            </ul>
          </details>
        </li>)}
      </ul> : <p className="text-sm text-muted-foreground">{readings.students.length === 0
        ? 'Belum ada siswa aktif pada rombel ini.' : 'Belum ada temuan untuk pilihan ini.'}</p>}
    </div>}
  </section>;
}
