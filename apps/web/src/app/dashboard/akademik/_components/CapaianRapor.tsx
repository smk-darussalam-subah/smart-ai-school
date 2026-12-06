'use client';

import React, { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, FileText, Pencil } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { NA_WEIGHTS, type GradeComponentKey } from '@/lib/academic';
import { subjectThreshold } from '@/lib/grade-consumers';
import type { SummaryReadState, TeacherThreshold } from '@/lib/teacher-summary';
import { CAPAIAN_LEVELS, capaianBand, capaianMean, formatCapaian, formatMean,
  type TeacherCapaianGroup, type TeacherCapaianStudent, type TeacherGradeDetail, type TeacherReportPreview } from '@/lib/teacher-capaian';
import { fetchCpProgress, type CpBreakdownItem } from '../actions';
import { readTeacherCapaian, readTeacherCapaianDetail, readTeacherCapaianPreview } from '../../rapor/actions';
import ReportDescriptionEditor from '../../rapor/_components/ReportDescriptionEditor';
import TeacherSubjectDocument from '../../rapor/_components/TeacherSubjectDocument';
import CapaianAnalysis from './CapaianAnalysis';

const control = 'min-h-11 w-full rounded-md border bg-background px-3 text-sm';
const cellClass = 'border-b border-border px-3 py-2 align-middle';
const scoreStyle = 'min-h-11 min-w-11 rounded-md bg-sky-50 px-2.5 font-semibold tabular-nums text-sky-900 hover:bg-sky-100 focus-visible:ring-2 focus-visible:ring-ring dark:bg-sky-950 dark:text-sky-100 dark:hover:bg-sky-900';
const gradeNames: Record<GradeComponentKey, string> = {
  uh: 'Ulangan harian (UH)', uts: 'UTS', uas: 'UAS', praktik: 'Rata-rata praktik', sikap: 'Rata-rata sikap',
};
const gradeGroups: { label: string; components: GradeComponentKey[] }[] = [
  { label: 'Formatif', components: ['uh'] },
  { label: 'Sumatif', components: ['uts', 'uas'] },
  { label: 'Praktik', components: ['praktik'] },
  { label: 'Sikap', components: ['sikap'] },
];
const gradeComponentCount = Object.keys(gradeNames).length;
const dialogInset = 'px-4 sm:px-6';
const dialogFooter = `flex shrink-0 flex-wrap items-center gap-2 border-t bg-card py-3 ${dialogInset}`;
const tabs = [['recap', 'Rekap & deskripsi'], ['analysis', 'Analisis'], ['progress', 'Progres CP']] as const;
type Cell = TeacherCapaianStudent['cells'][number];
type Active = { kind: 'grade' | 'edit' | 'preview'; groupId: string; studentId: string; subject?: string };
type DialogSession = Active & { sequence: number; report?: NonNullable<TeacherCapaianStudent['report']> };
interface Props {
  viewerId?: string;
  classId: string;
  subject: string;
  academicYear: string;
  semester: number;
  onClassChange: (classId: string) => void;
  onSubjectChange: (subject: string) => void;
  periods?: { year: string; semester: number }[];
  onPeriodChange?: (year: string, semester: number) => void;
  thresholds?: TeacherThreshold[];
  thresholdState?: SummaryReadState;
}

export default function CapaianRapor(props: Props) {
  return <CapaianPreference key={props.viewerId} {...props} />;
}

function CapaianPreference(props: Props) {
  const [showText, setShowText] = useState(true);
  const storageKey = props.viewerId ? `diis:capaian:deskripsi:${props.viewerId}` : null;
  useEffect(() => {
    if (!storageKey) return;
    try { setShowText(localStorage.getItem(storageKey) !== 'off'); } catch { /* Storage may be blocked. */ }
  }, [storageKey]);
  function toggleDescription() {
    const next = !showText;
    setShowText(next);
    try { if (storageKey) localStorage.setItem(storageKey, next ? 'on' : 'off'); } catch { /* Session state remains available. */ }
  }
  return <PeriodCapaian key={`${props.academicYear}/${props.semester}`} {...props}
    showText={showText} toggleDescription={toggleDescription} />;
}

function PeriodCapaian({ classId, subject, academicYear, semester, onClassChange, onSubjectChange,
  thresholds = [], thresholdState, periods = [], onPeriodChange, showText, toggleDescription }: Props & {
    showText: boolean; toggleDescription: () => void;
  }) {
  const [data, setData] = useState<{ groups: TeacherCapaianGroup[]; canReadReport: boolean } | null>(null);
  const [failure, setFailure] = useState('');
  const requestId = useRef(0);
  const [tab, setTab] = useState<(typeof tabs)[number][0]>('recap');
  const [status, setStatus] = useState('all');
  const [search, setSearch] = useState('');
  const [band, setBand] = useState<number | null>(null);
  const [openById, setOpenById] = useState<Record<string, boolean>>({});
  const [active, setActive] = useState<DialogSession | null>(null);
  const dialogSequence = useRef(0);
  const currentDialog = useRef<number | null>(null);
  const [dirty, setDirty] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [notice, setNotice] = useState('');
  const trigger = useRef<HTMLButtonElement>(null);
  const contentHeading = useRef<HTMLHeadingElement>(null);
  const modalHeading = useRef<HTMLHeadingElement>(null);
  const focusRecap = useRef(false);

  useEffect(() => {
    if (tab === 'recap' && focusRecap.current) {
      focusRecap.current = false;
      contentHeading.current?.focus();
    }
  }, [tab]);

  function showRecap() {
    focusRecap.current = true;
    setTab('recap');
  }

  const load = useCallback(async () => {
    if (!academicYear || (semester !== 1 && semester !== 2)) {
      setFailure('Periode rapor belum tersedia.');
      return;
    }
    const id = ++requestId.current;
    setFailure('');
    try {
      const result = await readTeacherCapaian(academicYear, semester);
      if (requestId.current !== id) return;
      if (result.success) setData(result.data);
      else {
        if ([401, 403, 404].includes(result.status)) setData(null);
        setFailure(result.error);
      }
    } catch {
      if (requestId.current === id) setFailure('Rekap belum dapat dimuat.');
    }
  }, [academicYear, semester]);
  useEffect(() => {
    void load();
    return () => { requestId.current++; };
  }, [load]);

  const scoped = useMemo(() => data?.groups.filter(group => classId === 'all' || group.id === classId) ?? [], [classId, data]);
  const available = useMemo(() => [...new Set(scoped.flatMap(group => group.subjects))].sort((a, b) => a.localeCompare(b, 'id')), [scoped]);
  const chosen = available.includes(subject) ? subject : 'all';
  const subjects = useMemo(() => chosen === 'all' ? available : [chosen], [available, chosen]);
  const groups = useMemo(() => scoped.filter(group => group.subjects.some(item => subjects.includes(item))), [scoped, subjects]);
  const index = useMemo(() => {
    const pupils = new Map<string, Map<string, number | null>>();
    const disputed = new Set<string>();
    const perClass = new Map<string, Map<string, (number | null)[]>>();
    const roomMean = new Map<string, number | null>();
    let needsDescription = 0;
    let descriptionTotal = 0;
    for (const group of groups) {
      const bySubject = new Map<string, (number | null)[]>();
      const roomPupilMeans: (number | null)[] = [];
      for (const student of group.students) {
        const scores = pupils.get(student.id) ?? new Map<string, number | null>();
        const roomPupilScores: (number | null)[] = [];
        for (const cell of student.cells) if (subjects.includes(cell.subject)) {
          const values = bySubject.get(cell.subject) ?? [];
          values.push(cell.score);
          bySubject.set(cell.subject, values);
          const key = `${student.id}/${cell.subject}`;
          const previous = scores.get(cell.subject);
          if (previous != null && cell.score !== null && previous !== cell.score) disputed.add(key);
          scores.set(cell.subject, previous ?? cell.score);
          roomPupilScores.push(cell.score);
          if (cell.score !== null) {
            descriptionTotal++;
            if (!cell.description) needsDescription++;
          }
        }
        roomPupilMeans.push(capaianMean(roomPupilScores).score);
        pupils.set(student.id, scores);
      }
      perClass.set(group.id, bySubject);
      roomMean.set(group.id, capaianMean(roomPupilMeans).score);
    }
    for (const [id, scores] of pupils) for (const subject of scores.keys()) {
      if (disputed.has(`${id}/${subject}`)) scores.set(subject, null);
    }
    return { pupils, perClass, roomMean, needsDescription, descriptionTotal, disputed: disputed.size };
  }, [groups, subjects]);
  const values = useCallback((name: string, id?: string) => {
    if (id) return index.perClass.get(id)?.get(name) ?? [];
    return [...index.pupils.values()].flatMap(scores => scores.has(name) ? [scores.get(name)!] : []);
  }, [index]);
  const activeGroup = data?.groups.find(group => group.id === active?.groupId);
  const activeStudent = activeGroup?.students.find(student => student.id === active?.studentId);
  const activeCell = activeStudent?.cells.find(cell => cell.subject === active?.subject);
  const activate = (event: React.MouseEvent<HTMLButtonElement>, value: Active) => {
    const sequence = ++dialogSequence.current;
    const report = value.kind === 'edit'
      ? data?.groups.find(group => group.id === value.groupId)?.students.find(student => student.id === value.studentId)?.report
      : null;
    currentDialog.current = sequence;
    trigger.current = event.currentTarget;
    setDirty(false);
    setNotice('');
    setActive({ ...value, sequence, ...(report ? { report } : {}) });
  };
  const restored = () => (trigger.current?.isConnected ? trigger.current : contentHeading.current)?.focus();
  const closeDialog = () => {
    currentDialog.current = null;
    setActive(null);
    setDirty(false);
    setConfirm(false);
  };
  const dismiss = () => { if (dirty) setConfirm(true); else closeDialog(); };
  const lost = (sequence: number) => {
    if (currentDialog.current !== sequence) return;
    closeDialog();
    setData(null);
    setNotice('Akses berubah. Rekap sedang diperiksa kembali.');
    void load();
  };

  const query = search.trim().toLocaleLowerCase('id');
  return <div className="min-w-0 space-y-4">
    <div role="group" aria-label="Tampilan Capaian dan Rapor" className="flex flex-wrap gap-2 border-b">
      {tabs.map(([id, label]) => <Button key={id} variant="ghost" type="button" aria-pressed={tab === id}
        className={`min-h-11 rounded-none border-b-2 px-2 sm:px-3 ${tab === id ? 'border-emerald-700 font-bold dark:border-emerald-400' : 'border-transparent'}`}
        onClick={() => { setTab(id); setNotice(''); }}>{label}</Button>)}
    </div>
    <div className="grid gap-3 rounded-xl border bg-card p-4 sm:grid-cols-2 xl:grid-cols-[1fr_1.4fr_1.4fr_auto]">
      <label className="grid min-w-0 gap-1.5 text-sm font-medium">Periode
        <select aria-label="Periode" className={control} value={`${academicYear}:${semester}`} disabled={!onPeriodChange || periods.length < 2}
          onChange={event => {
            const period = periods.find(item => `${item.year}:${item.semester}` === event.target.value);
            if (period) onPeriodChange?.(period.year, period.semester);
          }}>
          {[...new Map([{ year: academicYear, semester }, ...periods].map(item => [`${item.year}:${item.semester}`, item])).values()]
            .map(item => <option key={`${item.year}:${item.semester}`} value={`${item.year}:${item.semester}`}>
              {item.year ? `${item.year} · ${item.semester === 1 ? 'Ganjil' : 'Genap'}` : 'Belum tersedia'}
            </option>)}
        </select>
      </label>
      <label className="grid min-w-0 gap-1.5 text-sm font-medium">Rombel
        <select aria-label="Rombel" className={control} value={classId} onChange={event => {
          const next = event.target.value;
          onClassChange(next);
          if (chosen !== 'all' && next !== 'all' && !data?.groups.some(group => group.id === next && group.subjects.includes(chosen))) {
            onSubjectChange('all');
            setNotice(`${chosen} tidak tersedia di rombel ini. Filter kembali ke Semua mapel.`);
          } else setNotice('');
          setBand(null);
        }}><option value="all">Semua rombel yang diampu</option>
          {data?.groups.map(group => <option key={group.id} value={group.id}>{group.name}</option>)}
        </select>
      </label>
      <label className="grid min-w-0 gap-1.5 text-sm font-medium">Mata pelajaran
        <select aria-label="Mata pelajaran" className={control} value={chosen}
          onChange={event => { onSubjectChange(event.target.value); setBand(null); setNotice(''); }}>
          <option value="all">Semua mapel</option>{available.map(name => <option key={name}>{name}</option>)}
        </select>
      </label>
      {tab === 'recap' && <Button type="button" variant="outline" aria-pressed={showText} className="min-h-11 self-end gap-2"
        onClick={toggleDescription}>
        Deskripsi <span className={`flex h-5 w-9 items-center rounded-full p-0.5 ${showText ? 'justify-end bg-emerald-700' : 'justify-start bg-slate-600'}`} aria-hidden="true">
          <span className="h-4 w-4 rounded-full bg-white" /></span>
      </Button>}
    </div>
    {notice && <p role="status" className="text-sm text-emerald-800 dark:text-emerald-200">{notice}</p>}
    {data && failure && <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border bg-card p-3 text-sm">
      <p role="alert">Rekap belum diperbarui. Data terakhir masih ditampilkan.</p>
      <Button type="button" variant="outline" className="min-h-11" onClick={() => void load()}>Muat ulang rekap</Button>
    </div>}
    {tab === 'progress' ? <CpProgress key={classId} academicYear={academicYear} semester={semester} classId={classId} /> :
      !data ? (failure ? <div className="space-y-2 rounded-xl border bg-card p-4"><p role="alert">{failure}</p>
        <Button type="button" variant="outline" onClick={() => void load()}>Coba lagi</Button></div>
        : <p role="status" className="rounded-xl border bg-card p-4">Memuat rekap nilai dan deskripsi…</p>) :
      tab === 'analysis' ? <CapaianAnalysis groups={groups} subjects={subjects} values={values}
        descriptionSummary={data.canReadReport ? { missing: index.needsDescription, total: index.descriptionTotal } : null}
        onRoom={(name, id) => { onSubjectChange(name); onClassChange(id); setOpenById(prev => ({ ...prev, [id]: true })); setBand(null); setSearch(''); setStatus('all'); showRecap(); }}
        onBand={(name, value) => { onSubjectChange(name); setBand(value); setSearch(''); setStatus('all');
          setOpenById(Object.fromEntries(groups.map(group => [group.id, true]))); showRecap(); }}
        onMissing={() => { setStatus('missing'); setBand(null); setSearch(''); if (!showText) toggleDescription();
          setOpenById(Object.fromEntries(groups.map(group => [group.id, true]))); showRecap(); }} /> :
      <section className="space-y-3.5">
        <div className="flex flex-wrap items-end justify-between gap-x-5 gap-y-3">
          <div className="space-y-1">
            <h2 ref={contentHeading} tabIndex={-1} className="text-xl font-bold tracking-tight">Rekap nilai dan deskripsi</h2>
            <p className="text-sm text-muted-foreground">{groups.length} rombel · {index.pupils.size} siswa · {subjects.length} mapel</p>
          </div>
          <div className="flex w-full flex-wrap items-end gap-2.5 sm:w-auto">
            {data.canReadReport && <label className="grid min-w-32 flex-1 gap-1 text-xs font-medium sm:flex-none">Status deskripsi
              <select aria-label="Status deskripsi" className={control} value={status} onChange={event => setStatus(event.target.value)}>
                <option value="all">Semua status</option><option value="missing">Perlu diisi</option><option value="saved">Sudah diisi</option>
              </select></label>}
            <label className="grid min-w-36 flex-[2] gap-1 text-xs font-medium sm:w-48 sm:flex-none">Cari siswa
              <input className={control} type="search" value={search} onChange={event => setSearch(event.target.value)} placeholder="Ketik nama siswa" /></label>
            {band !== null && <Button type="button" variant="outline" className="min-h-11" onClick={() => setBand(null)}>Hapus filter {CAPAIAN_LEVELS[band]}</Button>}
          </div>
        </div>
        {!groups.length && <p className="rounded-xl border bg-card p-4 text-sm">Belum ada penugasan rombel dan mapel untuk periode ini.</p>}
        {!data.canReadReport && <p className="rounded-lg border bg-muted p-3 text-sm">Anda dapat melihat nilai. Akses deskripsi dan pratinjau rapor belum tersedia.</p>}
        {groups.map((group, groupIndex) => {
          const open = openById[group.id] ?? (groupIndex === 0 || Boolean(query) || status !== 'all');
          const inGroup = subjects.filter(name => group.subjects.includes(name));
          const visible = group.students.filter(student => student.name.toLocaleLowerCase('id').includes(query) &&
            student.cells.some(cell => inGroup.includes(cell.subject) && (band === null || capaianBand(cell.score) === band) &&
              (!data.canReadReport || status === 'all' ||
                (status === 'saved' ? Boolean(cell.description) : cell.score !== null && !cell.description))));
          return <section className="overflow-hidden rounded-xl border bg-card" key={group.id}>
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 py-2 sm:px-4">
              <h3><Button type="button" variant="ghost" className="min-h-11 max-w-full gap-2 px-2.5 text-left font-semibold hover:bg-muted" aria-expanded={open}
                aria-controls={`capaian-group-${group.id}`} onClick={() => setOpenById(prev => ({ ...prev, [group.id]: !open }))}>
                {open ? <ChevronDown className="h-4 w-4" aria-hidden="true" /> : <ChevronRight className="h-4 w-4" aria-hidden="true" />}{group.name}
              </Button></h3>
              <p className="px-2.5 text-xs text-muted-foreground">{visible.length} dari {group.students.length} siswa · {inGroup.length} mapel
                {!open && ` · Rata-rata siswa ${formatMean(index.roomMean.get(group.id) ?? null)}`}</p>
            </div>
            <div id={`capaian-group-${group.id}`} hidden={!open}>{open && <CapaianTable key={`${group.id}/${chosen}/${query}/${status}/${band}`}
              group={group} students={visible} subjects={inGroup} showText={showText}
              canReadReport={data.canReadReport} onAction={activate} />}</div>
          </section>;
        })}
        {classId === 'all' && groups.length > 0 && <section className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 dark:border-emerald-800 dark:bg-emerald-950">
          <h3 className="mb-3 font-bold">Rata-rata semua rombel</h3>
          <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
            {subjects.map(name => <AggregateCard key={name} label={name} values={values(name)} unit="nilai" />)}
            <AggregateCard label="Rata-rata siswa" unit="siswa" values={[...index.pupils.values()].map(row => capaianMean([...row.values()]).score)} />
          </div>
        </section>}
        <p className="text-xs text-muted-foreground">Rata-rata mengikuti periode, rombel, dan mapel. Nilai kosong ditampilkan sebagai —.
          {index.disputed > 0 && ' Nilai yang berbeda pada dua penempatan siswa dihitung sebagai belum tersedia pada rekap gabungan.'}</p>
      </section>}

    <Dialog open={Boolean(active && activeStudent)} onOpenChange={open => { if (!open) dismiss(); }}>
      {active && activeStudent && <DialogContent className={`flex max-h-[calc(100dvh-1rem)] w-[calc(100%-1rem)] flex-col gap-0 overflow-hidden border-border bg-card p-0 text-card-foreground ${active.kind === 'grade' ? 'max-w-3xl' : 'max-w-4xl'}`}
        onOpenAutoFocus={event => { event.preventDefault(); modalHeading.current?.focus({ preventScroll: true }); }}
        onCloseAutoFocus={event => { event.preventDefault(); restored(); }}>
        <header className={`shrink-0 space-y-1.5 border-b py-4 ${dialogInset}`}>
          <DialogTitle ref={modalHeading} tabIndex={-1} className="pr-12 leading-tight sm:text-xl">{active.kind === 'edit' ? 'Edit deskripsi capaian' : active.kind === 'grade' ? 'Rincian nilai' : 'Pratinjau rapor'}</DialogTitle>
          <DialogDescription className="break-words pr-12 text-muted-foreground">{activeStudent.name} · {activeGroup?.name}</DialogDescription>
        </header>
        {active.kind === 'grade' && activeCell && <>
          <div className={`min-h-0 overflow-y-auto py-4 ${dialogInset}`}>
            <GradeDetail key={`${activeCell.assignmentId}/${activeStudent.id}`} cell={activeCell}
              kktp={thresholdState === 'ready' ? subjectThreshold(thresholds, activeCell.subject) : null}
              academicYear={academicYear} semester={semester} studentId={activeStudent.id} onAccessLost={() => lost(active.sequence)} />
          </div>
          <footer className={`${dialogFooter} justify-between`}>
            <span className="text-xs text-muted-foreground">{academicYear} · {semester === 1 ? 'Ganjil' : 'Genap'}</span>
            <Button type="button" variant="outline" className="min-h-11" onClick={dismiss}>Tutup rincian</Button>
          </footer>
        </>}
        {active.kind === 'preview' && activeStudent.report && <Preview key={activeStudent.report.version} report={activeStudent.report}
          onClose={dismiss} onAccessLost={() => lost(active.sequence)} onRefresh={() => { closeDialog(); void load(); }} />}
        {active.kind === 'edit' && active.report && activeCell && <div className={`min-h-0 overflow-y-auto pt-4 ${dialogInset}`}><ReportDescriptionEditor
          key={active.sequence} reportId={active.report.id} version={active.report.version} initialSubject={active.subject} reviewGradebook
          onDirtyChange={value => { if (currentDialog.current === active.sequence) setDirty(value); }}
          onAccessLost={() => lost(active.sequence)}
          onSaved={update => {
            setData(previous => previous && {
              ...previous, groups: previous.groups.map(group => group.id !== active.groupId ? group : {
                ...group, students: group.students.map(student => {
                  if (student.id !== active.studentId || !student.report || student.report.id !== active.report?.id ||
                    student.report.version >= update.updatedAt) return student;
                  return {
                    ...student, report: { ...student.report, version: update.updatedAt },
                    cells: student.cells.map(cell => cell.subject !== update.subject ? cell : { ...cell, description: update.text }),
                  };
                }),
              }),
            });
            if (currentDialog.current === active.sequence) {
              closeDialog();
              setNotice('Deskripsi disimpan pada draf rapor.');
              void load();
            }
          }} onCancel={dismiss} /></div>}
      </DialogContent>}
    </Dialog>
    <ConfirmDialog open={confirm} onOpenChange={setConfirm} title="Tutup editor?"
      description="Perubahan yang belum disimpan akan dibuang." confirmLabel="Buang perubahan"
      onConfirm={closeDialog} />
  </div>;
}

function AggregateCard({ label, values, unit }: { label: string; values: (number | null)[]; unit: string }) {
  const mean = capaianMean(values);
  return <div className="flex items-center justify-between gap-2 rounded-lg border bg-card p-3">
    <div><strong className="text-sm">{label}</strong><p className="text-xs text-muted-foreground">{mean.count}/{values.length} {unit}</p></div>
    <b className="shrink-0 text-xl tabular-nums">{formatMean(mean.score)}</b></div>;
}

function CapaianTable({ group, students, subjects, showText, canReadReport, onAction }: {
  group: TeacherCapaianGroup; students: TeacherCapaianStudent[]; subjects: string[];
  showText: boolean; canReadReport: boolean;
  onAction: (event: React.MouseEvent<HTMLButtonElement>, active: Active) => void;
}) {
  const id = useId();
  const [page, setPage] = useState(0);
  const pageSize = 25;
  const pages = Math.max(1, Math.ceil(students.length / pageSize));
  const current = Math.min(page, pages - 1);
  const visible = students.slice(current * pageSize, (current + 1) * pageSize);
  const { cellsByStudent, meanByStudent, summaries, pupilMean } = useMemo(() => {
    const cellsByStudent = new Map(group.students.map(student => [student.id, new Map(student.cells.map(cell => [cell.subject, cell]))]));
    const score = (id: string, subject: string) => cellsByStudent.get(id)?.get(subject)?.score ?? null;
    const meanByStudent = new Map(group.students.map(student => [student.id, capaianMean(subjects.map(subject => score(student.id, subject)))]));
    return { cellsByStudent, meanByStudent,
      summaries: subjects.map(name => ({ name, ...capaianMean(group.students.map(student => score(student.id, name))) })),
      pupilMean: capaianMean([...meanByStudent.values()].map(mean => mean.score)) };
  }, [group, subjects]);
  const mean = (student: TeacherCapaianStudent) => meanByStudent.get(student.id) ?? { score: null, count: 0 };
  const value = (student: TeacherCapaianStudent, name: string) => {
    const cell = cellsByStudent.get(student.id)?.get(name);
    if (!cell || cell.score === null) return <span className="text-muted-foreground">—</span>;
    const temporary = cell.componentCount < gradeComponentCount;
    return <button type="button" className={`${scoreStyle} py-1`}
      aria-label={`Rincian nilai ${formatCapaian(cell.score)}, ${student.name}, ${name}${temporary ? ', sementara' : ''}`}
      onClick={event => onAction(event, { kind: 'grade', groupId: group.id, studentId: student.id, subject: name })}>
      {formatCapaian(cell.score)}
      {temporary && <span className="block text-xs font-medium">Sementara</span>}
    </button>;
  };
  const description = (student: TeacherCapaianStudent, name: string): ReactNode => {
    const cell = cellsByStudent.get(student.id)?.get(name);
    if (!canReadReport) return <span className="text-muted-foreground">Akses tidak tersedia</span>;
    if (!cell || cell.score === null && !cell.description) return <span className="text-muted-foreground">Belum ada nilai</span>;
    if (!student.report) return <span className="text-muted-foreground">Rapor belum disiapkan</span>;
    if (student.report.editable && cell.score !== null && cell.score === cell.reportScore) return <button type="button"
      className="flex min-h-11 w-full items-center justify-between gap-2 rounded-md p-1 text-left hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
      aria-label={`${cell.description ? 'Edit' : 'Isi'} deskripsi ${student.name}, ${name}`}
      onClick={event => onAction(event, { kind: 'edit', groupId: group.id, studentId: student.id, subject: name })}>
      <span className="line-clamp-2 break-words">{cell.description ?? 'Isi deskripsi'}</span><Pencil className="h-4 w-4 shrink-0 text-emerald-700 dark:text-emerald-300" aria-hidden="true" />
    </button>;
    return <div className="space-y-1 break-words">
      {cell.description ?? '—'}
      {student.report.editable && cell.score !== cell.reportScore && <p className="text-xs text-muted-foreground">Perlu menyelaraskan draf dengan Gradebook.</p>}
    </div>;
  };
  const preview = (student: TeacherCapaianStudent) => canReadReport && student.report && student.cells.some(cell => cell.reportScore !== null)
    ? <Button type="button" variant="ghost" className="min-h-11 gap-1 px-2 text-sm" aria-label={`Pratinjau rapor ${student.name}`}
        onClick={event => onAction(event, { kind: 'preview', groupId: group.id, studentId: student.id })}>
        <FileText className="h-4 w-4" aria-hidden="true" />Pratinjau
      </Button> : <span className="text-xs text-muted-foreground">Belum tersedia</span>;
  return <>
    {students.length === 0 && <p className="border-t p-3 text-sm text-muted-foreground">Belum ada siswa yang sesuai dengan filter.</p>}
    <div className="hidden max-h-[65vh] overflow-auto sm:block" tabIndex={0} role="region" aria-label={`Tabel nilai ${group.name}`}>
      <table className="w-full border-separate border-spacing-0 text-sm" aria-label={`Rekap ${group.name}`}>
        <thead className="sticky top-0 z-20 bg-muted text-left text-xs">
          <tr><th rowSpan={showText ? 2 : 1} className={`${cellClass} sticky left-0 z-10 bg-muted`} scope="col">Nama siswa</th>
            {subjects.map((name, index) => <th key={name} colSpan={showText ? 2 : 1} id={`${id}-mapel-${index}`}
              scope={showText ? 'colgroup' : 'col'} className={`${cellClass} border-l`}>{name}</th>)}
            <th rowSpan={showText ? 2 : 1} className={`${cellClass} border-l text-center`} scope="col">Rata-rata siswa</th>
            <th rowSpan={showText ? 2 : 1} className={cellClass} scope="col">Rapor</th></tr>
          {showText && <tr>{subjects.map((name, index) => <Fragment key={name}>
            <th scope="col" id={`${id}-nilai-${index}`} headers={`${id}-mapel-${index}`} className={`${cellClass} border-l text-center`}>Nilai</th>
            <th scope="col" id={`${id}-deskripsi-${index}`} headers={`${id}-mapel-${index}`} className={cellClass}>Deskripsi capaian</th>
          </Fragment>)}</tr>}
        </thead>
        <tbody>{visible.map(student => <tr key={student.id}>
          <th scope="row" id={`${id}-siswa-${student.id}`} className={`${cellClass} sticky left-0 z-10 min-w-32 bg-card text-left`}>{student.name}</th>
          {subjects.map((name, index) => <Fragment key={name}>
            <td className={`${cellClass} border-l text-center`} headers={`${id}-siswa-${student.id} ${id}-mapel-${index}${showText ? ` ${id}-nilai-${index}` : ''}`}>{value(student, name)}</td>
            {showText && <td className={`${cellClass} min-w-36 max-w-72`}
              headers={`${id}-siswa-${student.id} ${id}-mapel-${index} ${id}-deskripsi-${index}`}>{description(student, name)}</td>}
          </Fragment>)}
          <td className={`${cellClass} border-l text-center tabular-nums`}>{formatMean(mean(student).score)}
            <small className="block whitespace-nowrap text-muted-foreground">{mean(student).count}/{subjects.length} mapel</small></td>
          <td className={cellClass}>{preview(student)}</td>
        </tr>)}</tbody>
        <tfoot className="bg-emerald-50 text-emerald-950 dark:bg-emerald-950 dark:text-emerald-100"><tr>
          <th scope="row" className={`${cellClass} sticky left-0 z-10 bg-emerald-50 text-left dark:bg-emerald-950`}>Rata-rata {group.name}</th>
          {summaries.map(item => <Fragment key={item.name}>
            <td className={`${cellClass} border-l text-center tabular-nums`}><b>{formatMean(item.score)}</b>
              <small className="block whitespace-nowrap">{item.count}/{group.students.length} nilai</small></td>{showText && <td className={cellClass} />}
          </Fragment>)}
          <td className={`${cellClass} border-l text-center tabular-nums`}><b>{formatMean(pupilMean.score)}</b>
            <small className="block whitespace-nowrap">{pupilMean.count}/{group.students.length} siswa</small></td><td className={cellClass} />
        </tr></tfoot>
      </table>
    </div>
    <div className="divide-y border-t sm:hidden">
      {visible.map(student => <article key={student.id} className="space-y-2.5 p-3 text-sm">
        <div className="flex items-center justify-between gap-2"><div className="min-w-0"><strong className="break-words">{student.name}</strong>
          <p className="text-xs text-muted-foreground">Rata-rata {formatMean(mean(student).score)} · {mean(student).count}/{subjects.length} mapel</p></div>{preview(student)}</div>
        <div className="divide-y rounded-lg border">
          {subjects.map(name => <div key={name} className="space-y-1 px-2.5 py-2">
            <div className="flex items-center justify-between gap-2"><strong className="min-w-0 break-words">{name}</strong>{value(student, name)}</div>
            {showText && description(student, name)}
          </div>)}
        </div>
      </article>)}
      <div className="space-y-1 bg-emerald-50 p-3 text-sm text-emerald-950 dark:bg-emerald-950 dark:text-emerald-100">
        <strong>Rata-rata {group.name}</strong>
        {summaries.map(item => <div key={item.name} className="flex justify-between gap-2"><span>{item.name}</span>
          <span className="shrink-0 text-right"><b>{formatMean(item.score)}</b><small className="block">{item.count}/{group.students.length} nilai</small></span></div>)}
        <div className="flex justify-between gap-2"><span>Rata-rata siswa</span>
          <span className="shrink-0 text-right"><b>{formatMean(pupilMean.score)}</b><small className="block">{pupilMean.count}/{group.students.length} siswa</small></span></div>
      </div>
    </div>
    {pages > 1 && <div className="flex flex-wrap items-center justify-between gap-2 border-t p-3 text-sm">
      <span role="status">Halaman {current + 1} dari {pages}</span>
      <div className="flex gap-2">
        <Button type="button" variant="outline" className="min-h-11" disabled={current === 0} onClick={() => setPage(current - 1)}>Sebelumnya</Button>
        <Button type="button" variant="outline" className="min-h-11" disabled={current + 1 === pages} onClick={() => setPage(current + 1)}>Berikutnya</Button>
      </div>
    </div>}
  </>;
}

function GradeDetail({ cell, kktp, academicYear, semester, studentId, onAccessLost }: {
  cell: Cell; kktp: number | null; academicYear: string; semester: number; studentId: string; onAccessLost: () => void;
}) {
  const [detail, setDetail] = useState<TeacherGradeDetail | null>(null);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const lost = useRef(onAccessLost);
  useEffect(() => { lost.current = onAccessLost; }, [onAccessLost]);
  useEffect(() => {
    let active = true;
    readTeacherCapaianDetail(academicYear, semester, cell.assignmentId, studentId).then(result => {
      if (!active) return;
      if (result.success) setDetail(result.data);
      else if ([401, 403, 404].includes(result.status)) lost.current();
      else setError(result.error);
    }).catch(() => { if (active) setError('Rincian nilai belum dapat dimuat.'); });
    return () => { active = false; };
  }, [academicYear, semester, cell.assignmentId, studentId, retry]);

  if (!detail) return error ? <div className="space-y-2">
    <p role="alert" className="text-sm text-destructive">{error}</p>
    <Button type="button" variant="outline" className="min-h-11" onClick={() => { setError(''); setRetry(value => value + 1); }}>Coba lagi</Button>
  </div> : <p role="status" className="text-sm text-muted-foreground">Memuat rincian Gradebook…</p>;
  const totalWeight = detail.components.reduce((sum, component) => sum + NA_WEIGHTS[component.type], 0);
  const temporary = detail.components.length > 0 && detail.components.length < gradeComponentCount;
  return <section aria-label={`Rincian ${cell.subject}`} className="space-y-3">
    <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-3 rounded-lg bg-muted p-3 sm:items-center sm:p-4">
      <div className="min-w-0 space-y-1">
        <h3 className="break-words font-semibold leading-snug">{cell.subject}</h3>
        <p className="text-xs text-muted-foreground">Nilai akhir di Gradebook</p>
        <p className="text-sm text-muted-foreground">{kktp === null ? 'KKTP belum tersedia' :
          `KKTP ${formatCapaian(kktp)} · ${detail.score === null ? 'Belum ada nilai' : detail.score >= kktp ? 'Tuntas' : 'Belum tuntas'}`}</p>
        {temporary && <p className="text-xs font-medium text-amber-900 dark:text-amber-200">Sementara · {detail.components.length}/{gradeComponentCount} komponen terisi</p>}
      </div>
      <div className="grid justify-items-end gap-1 text-right">
        <b className="text-3xl leading-none tabular-nums">{formatCapaian(detail.score)}</b>
        {detail.score !== null && <span className="max-w-24 rounded-md bg-background px-2 py-1 text-center text-xs font-semibold leading-tight">
          {CAPAIAN_LEVELS[capaianBand(detail.score)]}</span>}
      </div>
    </div>
    <div className="grid gap-3 sm:grid-cols-2">
      {gradeGroups.map(group => (
        <section key={group.label} className="min-w-0 rounded-lg border bg-card px-3 text-sm sm:px-4">
          <h4 className="border-b py-2.5 font-semibold">{group.label}</h4>
          <div className="divide-y">
            {group.components.map(type => <GradeComponent key={type} type={type} detail={detail} />)}
          </div>
        </section>
      ))}
    </div>
    <div className="space-y-1 rounded-lg bg-muted px-3 py-2.5 text-sm sm:px-4">
      <p className="font-semibold">Perhitungan nilai akhir</p>
      <p className="text-muted-foreground">{detail.score === null ? 'Belum ada komponen nilai yang dapat dihitung.' :
        `Jumlah hasil perkalian nilai dan bobot dibagi total bobot yang terisi (${Math.round(totalWeight * 100)}%).`}</p>
      {cell.score !== detail.score && <p>Nilai saat rekap dimuat {formatCapaian(cell.score)}.</p>}
      {cell.reportScore !== null && cell.reportScore !== detail.score && <p>Nilai pada draf atau rapor resmi {formatCapaian(cell.reportScore)}. Selaraskan draf melalui alur Rapor sebelum menyusun deskripsi.</p>}
    </div>
  </section>;
}

function GradeComponent({ type, detail }: { type: GradeComponentKey; detail: TeacherGradeDetail }) {
  const component = detail.components.find(item => item.type === type);
  const records = detail.records.filter(record => record.type === type);
  return <div className="py-2.5">
    <div className="flex items-start justify-between gap-3">
      <div>
        <p className="font-medium">{gradeNames[type]}</p>
        <p className="mt-0.5 text-xs text-muted-foreground">
          Bobot {Math.round(NA_WEIGHTS[type] * 100)}% · {component ? `${component.count} nilai` : 'Belum ada nilai'}
        </p>
      </div>
      <strong className="shrink-0 tabular-nums">{formatCapaian(component?.score ?? null)}</strong>
    </div>
    {records.length > 0 && <ul className="mt-2 divide-y rounded-md bg-muted px-2.5 text-xs">
      {records.map((row, index) => <li key={row.id} className="grid grid-cols-[minmax(0,1fr)_auto] gap-2 py-2">
        <div className="min-w-0 break-words">
          {row.makeup && <p className="font-medium text-muted-foreground">Ujian susulan</p>}
          <p className="font-medium">{row.title || `Nilai ${index + 1}`}</p>
          {row.notes?.trim() ? <p className="whitespace-pre-line text-muted-foreground">{row.notes.trim()}</p> :
            !row.title && <p className="text-muted-foreground">Rincian sumber belum tersedia.</p>}
        </div>
        <span aria-label={`Nilai ${formatCapaian(row.score)}`} className="font-semibold tabular-nums">{formatCapaian(row.score)}</span>
      </li>)}
    </ul>}
  </div>;
}

function Preview({ report, onAccessLost, onRefresh, onClose }: {
  report: NonNullable<TeacherCapaianStudent['report']>; onAccessLost: () => void; onRefresh: () => void; onClose: () => void;
}) {
  const [preview, setPreview] = useState<TeacherReportPreview | null>(null);
  const [error, setError] = useState('');
  const lost = useRef(onAccessLost);
  useEffect(() => { lost.current = onAccessLost; }, [onAccessLost]);
  useEffect(() => {
    let active = true;
    readTeacherCapaianPreview(report.id, report.version).then(result => {
      if (!active) return;
      if (result.success) setPreview(result.data);
      else if ([401, 403, 404].includes(result.status)) lost.current();
      else setError(result.error);
    }).catch(() => { if (active) setError('Pratinjau belum dapat dimuat.'); });
    return () => { active = false; };
  }, [report.id, report.version]);
  if (!preview) return error ? <div className={`space-y-2 py-4 ${dialogInset}`}>
    <p role="alert" className="text-sm text-destructive">{error}</p>
    <Button type="button" variant="outline" className="min-h-11" onClick={onRefresh}>Muat ulang rekap</Button>
  </div> : <p role="status" className={`py-4 text-sm ${dialogInset}`}>Memuat pratinjau rapor…</p>;
  return <>
    <div className={`min-h-0 overflow-y-auto bg-muted py-3 sm:py-5 ${dialogInset}`}>
      <TeacherSubjectDocument data={preview} />
    </div>
    <footer className={`${dialogFooter} justify-end`}>
      <Button type="button" variant="outline" className="min-h-11" onClick={onClose}>Tutup pratinjau</Button>
      <Button asChild className="min-h-11 bg-emerald-800 text-white hover:bg-emerald-900 dark:bg-emerald-300 dark:text-emerald-950 dark:hover:bg-emerald-200">
        <a href={'/rapor/cetak?' + new URLSearchParams({ view: 'mapel', reportId: report.id, version: report.version })}
          target="_blank" rel="noopener noreferrer">Buka cetak A4</a>
      </Button>
    </footer>
  </>;
}

function CpProgress({ academicYear, semester, classId }: Pick<Props, 'academicYear' | 'semester' | 'classId'>) {
  const [rows, setRows] = useState<CpBreakdownItem[] | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    let active = true;
    fetchCpProgress({ scope: 'own', academicYear, semester, classId: classId === 'all' ? undefined : classId }).then(result => {
      if (!active) return;
      if (result.success && Array.isArray(result.data?.cpBreakdown)) setRows(result.data.cpBreakdown);
      else setError(true);
    }).catch(() => { if (active) setError(true); });
    return () => { active = false; };
  }, [academicYear, semester, classId]);
  return <section className="space-y-3.5">
    <h2 className="text-xl font-bold tracking-tight">Progres ketercapaian CP</h2>
    {error ? <p role="alert" className="rounded-xl border bg-card p-4 text-sm">Bukti ketercapaian CP belum dapat dimuat.</p> :
      !rows ? <p role="status" className="rounded-xl border bg-card p-4 text-sm">Memuat bukti ketercapaian CP…</p> :
      rows.length === 0 ? <p className="rounded-xl border bg-card p-4 text-sm text-muted-foreground">Belum ada bukti asesmen yang terhubung ke CP.</p> :
      <div className="grid gap-3 sm:grid-cols-2">{rows.map(row => <section key={row.cp} className="space-y-2 rounded-xl border bg-card p-4 text-sm">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <h3 className="break-words font-semibold">{row.cp}</h3>
            <p className="break-words text-muted-foreground">{row.desc}</p>
          </div>
          <strong className="shrink-0 tabular-nums">{row.progres}%</strong>
        </div>
        <progress className="h-2 w-full accent-emerald-700" aria-label={row.cp} max={100} value={row.progres} />
        <p className="text-xs text-muted-foreground">{row.tuntas}/{row.total} siswa tuntas</p>
      </section>)}</div>}
  </section>;
}
