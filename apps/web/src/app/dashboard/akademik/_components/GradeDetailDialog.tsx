'use client';

import React, { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { GradeItem } from '@/lib/api';
import { GRADE_COMPONENT_KEYS, naOf, type StudentGradeComponents } from '@/lib/academic';
import { meanGradeScores } from '@/lib/grade-consumers';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { archiveGrade, readGradeHistory } from '../actions';

const LABELS = { uh: 'UH', praktik: 'Praktik', sikap: 'Sikap', uts: 'UTS', uas: 'UAS' } as const;
const date = new Intl.DateTimeFormat('id-ID', { dateStyle: 'medium', timeZone: 'Asia/Jakarta' });
const format = (value: number | null) => value === null ? '—' : value.toLocaleString('id-ID', { maximumFractionDigits: 2 });
type Scope = Parameters<typeof readGradeHistory>[0];
type Category = GradeItem['type'];

function summarize(rows: GradeItem[], excluded?: string) {
  const scores: StudentGradeComponents = {};
  for (const category of GRADE_COMPONENT_KEYS) {
    const score = meanGradeScores(rows.filter(row => row.type === category && !row.archivedAt && row.id !== excluded)
      .map(row => Number(row.score)));
    if (score !== null) scores[category] = score;
  }
  return scores;
}

export default function GradeDetailDialog({ scope, studentName, subject, category, threshold, opener, onClose, onArchived, renderEditor, revision }: {
  scope: Scope; studentName: string; subject: string; category?: Category; threshold: number | null;
  opener: HTMLElement | null; onClose: () => void; onArchived: (id: string) => void;
  renderEditor: (row: GradeItem) => ReactNode;
  revision: number;
}) {
  const [rows, setRows] = useState<GradeItem[]>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [target, setTarget] = useState<GradeItem>();
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const { studentId, assignmentId, academicYear, semester } = scope;

  useEffect(() => {
    let alive = true;
    readGradeHistory({ studentId, assignmentId, academicYear, semester }).then(result => {
      if (!alive) return;
      if (result.status === 'success') setRows(result.data.data);
      else {
        setRows(undefined);
        setError(result.message || 'Rincian nilai belum tersedia.');
      }
    }).catch(() => { if (alive) setError('Rincian nilai belum dapat dimuat.'); });
    return () => { alive = false; };
  }, [studentId, assignmentId, academicYear, semester, attempt, revision]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current || !target?.updatedAt || !reason.trim()) return;
    inFlight.current = true;
    setBusy(true);
    setError('');
    try {
      const result = await archiveGrade(target.id, target.updatedAt, reason.trim());
      if (!result.success) {
        setError(result.error || 'Arsip belum dapat disimpan.');
        if (result.httpStatus === 403 || result.httpStatus === 404 || result.httpStatus === 409) {
          setRows(undefined);
          setTarget(undefined);
        }
        return;
      }
      onArchived(target.id);
      setNotice('Nilai diarsipkan. Rekap sudah dihitung ulang.');
      setTarget(undefined);
      setRows(undefined);
      setAttempt(value => value + 1);
    } catch {
      setError('Hasil simpan belum pasti. Coba lagi pada catatan yang sama.');
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  const scores = summarize(rows ?? []);
  const proposed = target ? summarize(rows ?? [], target.id) : null;
  const na = naOf(scores);
  const next = proposed ? naOf(proposed) : null;
  const status = (score: number | null) => score === null || threshold === null ? 'Belum tersedia' : score >= threshold ? 'Tuntas' : 'Remedial';
  return <Dialog open onOpenChange={open => { if (!open && !inFlight.current) onClose(); }}>
    <DialogContent closeDisabled={busy} className="max-h-[90dvh] overflow-y-auto sm:max-w-xl"
      onCloseAutoFocus={event => { if (opener?.isConnected) { event.preventDefault(); opener.focus(); } }}>
      <DialogHeader>
        <DialogTitle>{category ? 'Rincian ' + LABELS[category] : 'Detail nilai siswa'}</DialogTitle>
        <DialogDescription>{studentName} · {subject} · Semester {semester}</DialogDescription>
      </DialogHeader>
      {notice && <p role="status" className="text-sm font-semibold">{notice}</p>}
      {error && <p role="alert" className="text-sm text-rose-700 dark:text-rose-300">{error}</p>}
      {!rows && (error ? <Button variant="outline" onClick={() => { setError(''); setAttempt(value => value + 1); }}>Muat ulang rincian</Button>
        : <p role="status">Memuat rincian nilai…</p>)}
      {rows && (category ? [category] : GRADE_COMPONENT_KEYS).map(type => {
        const entries = rows.filter(row => row.type === type).slice().sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? ''));
        return <section key={type} className="space-y-2 rounded-lg border border-[var(--staff-line)] p-3">
          <h3 className="font-semibold">{LABELS[type]} · {format(scores[type] ?? null)}</h3>
          {!entries.length && <p className="text-sm">Belum ada nilai.</p>}
          {entries.map((row, index) => <div key={row.id} className="space-y-1 border-t border-[var(--staff-line)] pt-2 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="break-words font-medium">{row.sourceAssessmentSession?.title ?? ('Input Guru ' + (index + 1))} · {format(Number(row.score))}</p>
                <p className="text-[var(--staff-muted)]">{row.createdAt ? date.format(new Date(row.createdAt)) + ' · ' : ''}{row.archivedAt ? 'Diarsipkan' : 'Dihitung'}</p>
              </div>
              {!row.archivedAt && row.updatedAt && !target && <div className="flex items-center gap-2">
                {renderEditor(row)}
                <Button variant="outline" className="min-h-11" onClick={() => {
                setReason(''); setNotice(''); setError(''); setTarget(row);
              }}>Arsipkan nilai {format(Number(row.score))}</Button></div>}
            </div>
            {row.archiveReason && <p className="break-words text-[var(--staff-muted)]">{row.archiveReason}</p>}
            {row.examImprovement && <p className="text-[var(--staff-muted)]">Nilai asal {row.examImprovement.original} · KKTP {row.examImprovement.threshold}</p>}
            {row.gradeHistory?.map((item, order) => <p key={item.title + (item.at ?? '') + order} className="break-words text-[var(--staff-muted)]">
              {item.title}{item.at ? ' · ' + date.format(new Date(item.at)) : ''}
              {item.raw !== null ? ' · Hasil ' + format(Number(item.raw)) : ' · Belum ada hasil'}
              {item.effective !== null ? ' · Efektif ' + format(Number(item.effective)) : ''}
            </p>)}
          </div>)}
        </section>;
      })}
      {target && proposed && <form onSubmit={save} className="space-y-3 rounded-lg border border-[var(--staff-line)] p-3">
        <p className="font-semibold">Arsipkan nilai {format(Number(target.score))}?</p>
        <p className="text-sm">{LABELS[target.type]} {format(scores[target.type] ?? null)} → {format(proposed[target.type] ?? null)}
          {' · NA '}{format(na)} → {format(next)}{' · '}{status(na)} → {status(next)}</p>
        <label className="grid gap-1 text-sm">Alasan pengarsipan
          <textarea autoFocus value={reason} onChange={event => setReason(event.target.value)} required maxLength={500} disabled={busy}
            className="min-h-20 rounded-lg border border-[var(--staff-line)] bg-[var(--staff-panel)] p-2" />
        </label>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" type="button" disabled={busy} onClick={() => setTarget(undefined)}>Batal</Button>
          <Button type="submit" disabled={busy || !reason.trim()}>{busy ? 'Menyimpan…' : 'Simpan arsip'}</Button>
        </div>
      </form>}
      <Button variant="outline" className="justify-self-end" disabled={busy} onClick={onClose}>Tutup</Button>
    </DialogContent>
  </Dialog>;
}
