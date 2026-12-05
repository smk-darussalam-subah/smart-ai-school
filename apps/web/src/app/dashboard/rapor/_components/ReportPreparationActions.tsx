'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import type { ReportItem } from './RaporHub';
import { ReportSkillObservation } from './ReportSkillSetup';

export default function ReportPreparationActions({ report }: { report: ReportItem }) {
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState('');

  async function update(path: string, payload: object, message: string) {
    setPending(true);
    setStatus('');
    try {
      const response = await fetch(`/api/backend/${path}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      });
      setStatus(response.ok ? message : 'Isian belum dapat disimpan. Periksa akses dan data rapor.');
    } catch { setStatus('Koneksi terputus. Isian tetap tersedia.'); }
    finally { setPending(false); }
  }

  return <div className="space-y-3">
    {report.status === 'draft' && <ReportSkillObservation studentId={report.studentId}
      scope={{ classId: report.class.id, academicYear: report.academicYear, semester: report.semester }} />}
    {report.status === 'draft' && <details className="rounded-lg border px-3">
      <summary className="min-h-11 cursor-pointer py-3 font-medium">Catat nilai Kokurikuler</summary>
      <form className="space-y-3 pb-3" onSubmit={event => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        void update('report-semester/cocurricular', { studentId: report.studentId, classId: report.class.id,
          academicYear: report.academicYear, semester: report.semester, score: Number(form.get('score')),
          source: String(form.get('source')).trim(), description: String(form.get('description')).trim() || null },
        'Nilai sumber disimpan. Minta Wali Kelas memperbarui draf sebelum diperiksa.');
      }}>
        <label className="grid gap-1 text-sm">Nilai resmi (0–100)<Input name="score" required type="number" min={0} max={100} step="0.01" /></label>
        <label className="grid gap-1 text-sm">Rujukan penilaian<Input name="source" required maxLength={200} /></label>
        <label className="grid gap-1 text-sm">Keterangan<Textarea name="description" maxLength={1500} rows={2} /></label>
        <Button type="submit" disabled={pending} className="min-h-11">Simpan nilai sumber</Button>
      </form>
    </details>}
    {report.status === 'distributed' && <details className="rounded-lg border px-3">
      <summary className="min-h-11 cursor-pointer py-3 font-medium">Bantuan akses rapor</summary>
      <form className="space-y-3 pb-3" onSubmit={event => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        void update(`report-reflections/exemption/${report.id}`, {
          kind: form.get('kind'), reason: form.get('reason'),
        }, 'Keputusan bantuan akses dicatat.');
      }}>
        <label className="grid gap-1 text-sm">Akun yang dibantu<select className="min-h-11 rounded-md border bg-background px-3" name="kind">
          <option value="student">Siswa</option><option value="parent">Orang tua/wali</option>
        </select></label>
        <label className="grid gap-1 text-sm">Alasan<select className="min-h-11 rounded-md border bg-background px-3" name="reason">
          <option value="accessibility">Aksesibilitas</option><option value="device">Kendala perangkat</option><option value="family_support">Pendampingan keluarga</option>
        </select></label>
        <Button type="submit" disabled={pending} className="min-h-11">Catat bantuan akses</Button>
      </form>
    </details>}
    {status && <p className="text-sm" role="status">{status}</p>}
  </div>;
}
