'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { AssessmentRequestError, assessmentRequest, programButton, programField, programPrimary } from './assessment-program-client';
import type { ExamRoomAssignment, StaffOption } from './ExamOperationsPanel';

type PatternOption = { id: string; name: string; revision: number };
export type PrintLabel = { studentId: string; number?: string; seat?: string };
export type PatternSelection = PatternOption & { startsOn: string; endsOn: string; classCount: number };
export type AppliedPattern = PatternSelection & {
  opensAt: string; latestEntryAt: string; closesAt: string;
  rooms: { id: string; room: string; capacity: number; supervisor: StaffOption | null }[];
  proctors: { grade: 10 | 11 | 12; person: StaffOption | null; canTransfer: boolean }[];
  sessions: { sessionId: string; roomAssignments: ExamRoomAssignment[]; className: string; unplaced: number }[];
  printLabels: PrintLabel[];
};
export type SavePatternFields = { id: string; expectedRevision: number; name: string; startsOn: string; endsOn?: string };
export const examRoomPatternsPath = 'exam-schedule/operations/room-patterns';

const fieldLabel = 'grid min-w-0 gap-1 text-sm font-semibold';
const muted = 'text-sm text-[var(--staff-muted,#475569)]';
const sectionRule = 'min-w-0 border-t border-[var(--staff-line,#cbd5e1)]';

export function ExamRoomPatternPicker({ academicYear, semester, day, disabled, replacing, selected, onApply, onDetach, onDenied }: {
  academicYear: string; semester: number; day: string; disabled: boolean; replacing: boolean;
  selected?: PatternSelection; onApply: (pattern: PatternOption, day: string) => void; onDetach: () => void; onDenied: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [chosen, setChosen] = useState('');
  const [targetDay, setTargetDay] = useState('');
  const [result, setResult] = useState<{ patterns: PatternOption[]; hasMore: boolean }>();
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const selectId = useId();
  useEffect(() => {
    if (!open) return;
    const stop = new AbortController();
    const params = new URLSearchParams({ academicYear, semester: String(semester), q: query.trim() });
    const timer = setTimeout(() => {
      assessmentRequest<{ patterns: PatternOption[]; hasMore: boolean }>(examRoomPatternsPath + '?' + params,
        'GET', undefined, stop.signal).then((value) => {
        if (!stop.signal.aborted) setResult(value);
      }).catch((cause: unknown) => {
        if (stop.signal.aborted) return;
        if (cause instanceof AssessmentRequestError && [401, 403].includes(cause.status)) { onDenied(); return; }
        setError(cause instanceof Error ? cause.message : 'Pola belum dapat dimuat.');
      });
    }, query ? 250 : 0);
    return () => { clearTimeout(timer); stop.abort(); };
  }, [academicYear, semester, open, query, reload, onDenied]);

  const pattern = result?.patterns.find(row => row.id === chosen);
  return <details className={sectionRule} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="min-h-11 cursor-pointer py-3 text-sm font-semibold">Pakai pola ruang tersimpan</summary>
    <div className="space-y-3 pb-3">
      {selected && <p className={muted}>Sedang dipakai · {selected.name} · versi {selected.revision}</p>}
      <div className="grid gap-2 sm:grid-cols-2">
        <label className={fieldLabel}>Cari pola ruang
          <input type="search" maxLength={120} className={programField} value={query} onChange={event => {
            setQuery(event.target.value); setResult(undefined); setError(''); setChosen('');
          }} />
        </label>
        <label className={fieldLabel}>Tanggal penggunaan (WIB)
          <input type="date" className={programField} value={targetDay || day} onChange={event => setTargetDay(event.target.value)} />
        </label>
      </div>
      {error && <p role="alert" className={muted}>{error}</p>}
      {!result && !error && <p role="status" className={muted}>Memuat pola ruang…</p>}
      {result && !result.patterns.length && <p role="status" className={muted}>{query.trim() ?
        'Tidak ada pola yang cocok.' : 'Belum ada pola. Setelah Periksa rencana, pilih Simpan sebagai pola ruang.'}</p>}
      {result && result.patterns.length > 0 && <div className="grid min-w-0 gap-1">
        <label className={fieldLabel} htmlFor={selectId}>Pola ruang</label>
        <select id={selectId} aria-describedby={pattern ? selectId + '-version' : undefined} className={programField}
          value={chosen} onChange={event => setChosen(event.target.value)}>
          <option value="">Pilih pola</option>
          {result.patterns.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select>
        {pattern && <p id={selectId + '-version'} className={'break-words ' + muted}>Versi {pattern.revision}</p>}
      </div>}
      {result?.hasMore && <p className={muted}>Gunakan pencarian untuk melihat hasil lain.</p>}
      <div className="flex flex-wrap gap-2">
        <button type="button" className={programPrimary} disabled={disabled || !pattern || !(targetDay || day)}
          onClick={() => pattern && onApply(pattern, targetDay || day)}>
          {replacing ? 'Ganti isian dengan pola' : 'Pakai pola'}
        </button>
        <button type="button" className={programButton} disabled={disabled || (!result && !error)} onClick={() => {
          setResult(undefined); setError(''); setChosen(''); setReload(value => value + 1);
        }}>Muat ulang</button>
        {selected && <button type="button" className={programButton} disabled={disabled} onClick={onDetach}>
          Lepas rujukan pola
        </button>}
      </div>
    </div>
  </details>;
}

export function ExamRoomPatternSave({ day, selected, canRevise, busy, onSave }: {
  day: string; selected?: PatternSelection; canRevise: boolean; busy: boolean; onSave: (fields: SavePatternFields) => void;
}) {
  const [mode, setMode] = useState<'new' | 'revision'>('new');
  const [name, setName] = useState('');
  const [startsOn, setStartsOn] = useState(day);
  const [endsOn, setEndsOn] = useState('');
  const newId = useRef('');
  const replacing = canRevise && selected && mode === 'revision' ? selected : undefined;

  return <details className={sectionRule}>
    <summary className="min-h-11 cursor-pointer py-3 text-sm font-semibold">Simpan sebagai pola ruang</summary>
    <form className="space-y-3 pb-3" onSubmit={event => {
      event.preventDefault();
      if (busy || name.trim().length < 2 || !startsOn || (endsOn && endsOn < startsOn)) return;
      newId.current ||= crypto.randomUUID();
      onSave({ id: replacing?.id ?? newId.current, expectedRevision: replacing?.revision ?? 0,
        name, startsOn, ...(endsOn && { endsOn }) });
    }}>
      {selected && canRevise && <label className={fieldLabel}>Cara menyimpan
        <select className={programField} value={mode} disabled={busy} onChange={event => {
          const revise = event.target.value === 'revision';
          setMode(revise ? 'revision' : 'new');
          setName(revise ? selected.name : '');
          setStartsOn(revise ? selected.startsOn : day);
          setEndsOn(revise ? selected.endsOn : '');
        }}>
          <option value="new">Buat pola baru</option><option value="revision">Perbarui pola yang dipakai</option>
        </select>
      </label>}
      {selected && !canRevise && <p className={muted}>Pilih semua rombel pola untuk memperbaruinya.</p>}
      <label className={fieldLabel}>Nama pola
        <input className={programField} value={name} minLength={2} maxLength={120} required disabled={busy}
          onChange={event => setName(event.target.value)} />
      </label>
      <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-1">
        <label className={fieldLabel}>Berlaku mulai
          <input type="date" className={programField} required value={startsOn} disabled={busy}
            onChange={event => setStartsOn(event.target.value)} />
        </label>
        <label className={fieldLabel}>Berlaku sampai
          <input type="date" className={programField} min={startsOn} value={endsOn} disabled={busy}
            onChange={event => setEndsOn(event.target.value)} />
        </label>
      </div>
      <p className={muted}>Tanggal akhir kosong mengikuti akhir semester. Pola menyimpan jam, ruang, peserta, Proktor, dan Pengawas.</p>
      <button type="submit" className={programButton} disabled={busy || name.trim().length < 2}>
        {replacing ? 'Simpan versi baru' : 'Simpan pola'}
      </button>
    </form>
  </details>;
}
