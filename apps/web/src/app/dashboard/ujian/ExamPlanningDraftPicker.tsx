'use client';

import { useEffect, useId, useState } from 'react';
import { AssessmentRequestError, assessmentRequest, programButton, programField } from './assessment-program-client';

export type PlanningDraft = {
  id: string; title: string; classId: string | null; class: { name: string; grade: number } | null;
  durationMinutes: number; academicYear: string; semester: number; teachingAssignment: { subject: string } | null;
};
type DraftPage = { drafts: PlanningDraft[]; nextCursor: string | null };

export function ExamPlanningDraftPicker({ scope, selected, excluded, onChange, onDenied, paused }: {
  scope: 'single' | 'batch' | 'queue'; selected?: PlanningDraft; excluded?: PlanningDraft[]; paused?: boolean;
  onChange: (draft?: PlanningDraft) => void; onDenied: () => void;
}) {
  const id = useId();
  const [query, setQuery] = useState('');
  const [grade, setGrade] = useState('');
  const [position, setPosition] = useState<{ cursor: string; period: string }>();
  const [reload, setReload] = useState(0);
  const [page, setPage] = useState<DraftPage>();
  const [failure, setFailure] = useState('');
  const first = excluded?.[0];
  const year = first?.academicYear, term = first?.semester;
  const period = year ? year + '-' + term : '';
  const after = position?.period === period ? position.cursor : undefined;

  useEffect(() => {
    if (paused) return;
    const abort = new AbortController();
    const params = new URLSearchParams({ q: query, scope });
    if (grade) params.set('grade', grade);
    if (year && term) { params.set('academicYear', year); params.set('semester', String(term)); }
    if (after) params.set('after', after);
    const timer = setTimeout(async () => {
      try {
        const result = await assessmentRequest<DraftPage>('exam-schedule/planning-drafts?' + params, 'GET', undefined, abort.signal);
        if (!abort.signal.aborted) setPage(result);
      } catch (error) {
        if (abort.signal.aborted) return;
        if (error instanceof AssessmentRequestError && [401, 403].includes(error.status)) onDenied();
        setFailure(error instanceof Error ? error.message : 'Daftar draf belum dapat dimuat.');
      }
    }, query ? 220 : 0);
    return () => { clearTimeout(timer); abort.abort(); };
  }, [after, grade, onDenied, paused, query, reload, scope, term, year]);

  function navigate(cursor?: string) {
    setFailure(''); setPage(undefined);
    setPosition(cursor ? { cursor, period } : undefined);
    setReload(previous => previous + 1);
  }
  const available = page?.drafts.filter(draft =>
    (!first || (draft.academicYear === year && draft.semester === term)) &&
    !excluded?.some(row => row.id === draft.id || (row.classId !== null && draft.classId === row.classId))) ?? [];
  const rows = selected && !available.some(({ id: rowId }) => rowId === selected.id) ? [selected, ...available] : available;
  return <div className="min-w-0 space-y-2">
    <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_8rem]">
      <label className="grid gap-1 text-sm font-semibold">Cari draf ujian
        <input type="search" maxLength={100} className={programField} value={query} placeholder="Judul, mapel, atau rombel"
          onChange={event => { setQuery(event.target.value); navigate(); }} />
      </label>
      <label className="grid gap-1 text-sm font-semibold">Angkatan
        <select className={programField} value={grade} onChange={event => { setGrade(event.target.value); navigate(); }}>
          <option value="">Semua</option><option value="10">Kelas X</option><option value="11">Kelas XI</option><option value="12">Kelas XII</option>
        </select>
      </label>
    </div>
    {scope === 'queue' ? <ul aria-label="Draf Studio Asesmen" className="divide-y divide-[var(--staff-line,#cbd5e1)]">
      {rows.map(row => <li key={row.id} className="flex flex-wrap items-center justify-between gap-2 py-3">
        <div className="min-w-0"><p className="break-words font-semibold">{row.title}</p>
          <p className="text-sm text-[var(--staff-muted,#475569)]">{[row.class?.name, row.teachingAssignment?.subject,
            row.durationMinutes + ' menit'].filter(Boolean).join(' · ')}</p></div>
        <button type="button" className={programButton} onClick={() => onChange(row)} aria-label={'Lanjutkan ' + row.title}>Lanjutkan</button>
      </li>)}
    </ul> : <><label htmlFor={id} className="block text-sm font-semibold">{scope === 'single' ? 'Draft sumatif' : 'Tambahkan draf rombel'}</label>
    <select id={id} className={programField} value={selected?.id ?? ''} disabled={!page && !selected}
      required={scope === 'single'} onChange={event => onChange(rows.find(row => row.id === event.target.value))}>
      <option value="">{scope === 'single' ? 'Pilih draft dari Studio Asesmen' : 'Pilih draf rombel'}</option>
      {rows.map(row => <option key={row.id} value={row.id}>{row.title} · {row.class?.name ?? 'Lintas rombel'}</option>)}
    </select></>}
    {!page && !failure && <p role="status" className="text-sm">Memuat draf…</p>}
    {page && !available.length && <p role="status" className="text-sm">{scope === 'queue' ?
      'Tidak ada draf Studio yang perlu dijadwalkan pada pencarian ini.' : 'Tidak ada draf lain pada halaman ini.'}</p>}
    {failure && <p role="alert" className="text-sm">{failure}</p>}
    <div className="flex flex-wrap gap-2">
      {after && <button type="button" className={programButton} onClick={() => navigate()}>Halaman pertama</button>}
      {page?.nextCursor && <button type="button" className={programButton} onClick={() => navigate(page.nextCursor ?? undefined)}>Draf berikutnya</button>}
      {failure && <button type="button" className={programButton} onClick={() => navigate(after)}>Muat ulang draf</button>}
    </div>
  </div>;
}
