'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useDialogReturnFocus } from '@/lib/use-dialog-return-focus';

type Choice = { value: string; label: string };
type Question = { id: string; text: string; kind: string; choices: Choice[]; counts: Record<string, number> };
type Analysis = {
  version: string;
  classes: Array<{ id: string; name: string; program: string; total: number; submitted: number; draft: number; exempted: number }>;
  trend: Array<{ day: string; count: number }>;
  thematicTotal: number;
  themes: Array<{ id: string; label: string; count: number }>;
  sections: Array<{ label: string; items: Question[] }>;
};
type Submission = { id: string; submittedAt: string | null; report: { studentNameSnapshot: string | null; classNameSnapshot: string | null } };
type Progress = 'submitted' | 'draft' | 'not-started';
type Detail = { id: string; answers: Record<string, string>; report: Submission['report'];
  sections: Array<{ label: string; questions: Array<{ id: string; text: string; choices: Choice[] }> }>;
  writing: Array<{ id: string; text: string }>;
  themes: Record<string, string> | null; supportThemes: string[]; canReviewThemes: boolean };

const dateFormat = new Intl.DateTimeFormat('id-ID', { dateStyle: 'medium', timeZone: 'Asia/Jakarta' });
const input = 'min-h-11 rounded-lg border bg-background px-3 text-sm';

export default function ReflectionAnalysis({ initialYear, initialSemester, allowed }: {
  initialYear: string; initialSemester: number; allowed: { student: boolean; parent: boolean };
}) {
  const [year, setYear] = useState(initialYear);
  const [semester, setSemester] = useState(String(initialSemester));
  const [kind, setKind] = useState(allowed.student ? 'student' : 'parent');
  const [program, setProgram] = useState('');
  const [classId, setClassId] = useState('');
  const [page, setPage] = useState(1);
  const [questionId, setQuestionId] = useState('1');
  const [selection, setSelection] = useState<{ question: string; choice: Choice } | null>(null);
  const [day, setDay] = useState('');
  const [dimension, setDimension] = useState('');
  const [search, setSearch] = useState('');
  const [version, setVersion] = useState('');
  const [progress, setProgress] = useState<Progress>('submitted');
  const [summary, setSummary] = useState<Analysis | null>(null);
  const [source, setSource] = useState<{ records: Submission[]; total: number } | null>(null);
  const [message, setMessage] = useState('');
  const [detail, setDetail] = useState<Detail | null>(null);
  const [recap, setRecap] = useState(0);
  const inFlightDetail = useRef<AbortController | null>(null);
  const returnFocus = useDialogReturnFocus();
  const query = new URLSearchParams({ academicYear: year, semester, page: String(page),
    ...(version ? { version } : {}), ...(program ? { program } : {}), ...(classId ? { classId } : {}) }).toString();
  const listExtra = new URLSearchParams({
    ...(day ? { day } : {}),
    ...(search ? { search } : {}),
    ...(progress !== 'submitted' ? { progress } : {}),
    ...(kind === 'student' && selection ? { question: selection.question, choice: selection.choice.value } : {}),
  }).toString();

  function selectProgress(value: Progress) {
    setProgress(value);
    setDay('');
    setSelection(null);
    setPage(1);
  }

  useEffect(() => {
    const abort = new AbortController();
    inFlightDetail.current?.abort();
    setSummary(null);
    setSource(null);
    setDetail(null);
    setMessage('');
    async function load() {
      const request = { signal: abort.signal, cache: 'no-store' as const };
      try {
        const [list, charts] = await Promise.all([
          fetch(`/api/backend/report-reflections/submissions/${kind}?${query}&${listExtra}`, request),
          kind === 'student' ? fetch(`/api/backend/report-reflections/analytics?${query}`, request) : Promise.resolve(null),
        ]);
        if (!list.ok || (charts && !charts.ok)) {
          if (!abort.signal.aborted) setMessage(list.status === 403 ? 'Izin atau penugasan untuk jenis refleksi ini tidak tersedia.'
            : 'Data refleksi belum dapat dimuat.');
          return;
        }
        const records = await list.json() as { records: Submission[]; total: number };
        const analysis = charts ? await charts.json() as Analysis : null;
        if (!abort.signal.aborted) { setSource(records); setSummary(analysis); }
      } catch {
        if (!abort.signal.aborted) setMessage('Data refleksi belum dapat dimuat.');
      }
    }
    void load();
    return () => { abort.abort(); inFlightDetail.current?.abort(); };
  }, [kind, query, listExtra, recap]);

  async function openDetail(id: string) {
    inFlightDetail.current?.abort();
    const abort = new AbortController();
    inFlightDetail.current = abort;
    try {
      const result = await fetch(`/api/backend/report-reflections/submissions/${kind}/${id}`, { signal: abort.signal, cache: 'no-store' });
      if (!result.ok) {
        if (!abort.signal.aborted) {
          setDetail(null);
          if (result.status === 403 || result.status === 404) { setSummary(null); setSource(null); }
          setMessage('Kiriman tidak tersedia dalam penugasan Anda.');
        }
        return;
      }
      const record = await result.json() as Detail;
      if (!abort.signal.aborted) setDetail(record);
    } catch { if (!abort.signal.aborted) setMessage('Kiriman belum dapat dibuka. Coba lagi.'); }
  }

  const question = summary?.sections.flatMap(group => group.items).find(item => item.id === questionId);
  const responses = question ? Object.values(question.counts).reduce((sum, count) => sum + count, 0) : 0;
  const dimensions = summary?.sections.map(section => {
    const items = section.items.filter(item => item.kind === 'frequency');
    return { label: section.label, counts: ['A', 'B', 'C', 'D', 'X'].map(key =>
      items.reduce((sum, item) => sum + (item.counts[key] ?? 0), 0)) };
  }) ?? [];
  const dimensionLabels = ['Hampir tidak pernah', 'Kadang-kadang', 'Sering', 'Hampir selalu', 'Belum mendapat kesempatan'];
  const trends = summary?.trend ?? [];
  const maximumTrend = Math.max(1, ...trends.map(row => row.count));
  return <section className="mx-auto max-w-6xl space-y-5" aria-labelledby="reflection-analysis-title">
    <header><h1 id="reflection-analysis-title" className="text-2xl font-semibold">Analisis Refleksi</h1></header>
    <section className="grid gap-3 rounded-xl border bg-card p-4 sm:grid-cols-2 lg:grid-cols-4" aria-label="Filter refleksi">
      <label className="grid gap-1 text-sm">Jenis refleksi<select className={input} value={kind} onChange={e => {
        setKind(e.target.value); setClassId(''); selectProgress('submitted');
      }}>
        {allowed.student && <option value="student">Siswa</option>}{allowed.parent && <option value="parent">Orang tua/wali</option>}</select></label>
      <label className="grid gap-1 text-sm">Tahun ajaran<input key={year} className={input} defaultValue={year} onBlur={e => { setYear(e.target.value.trim()); setClassId(''); selectProgress('submitted'); }} /></label>
      <label className="grid gap-1 text-sm">Semester<select className={input} value={semester} onChange={e => { setSemester(e.target.value); setClassId(''); selectProgress('submitted'); }}>
        <option value="1">Ganjil</option><option value="2">Genap</option></select></label>
      <label className="grid gap-1 text-sm">Program<input key={program} className={input} maxLength={10} placeholder="Semua program" defaultValue={program}
        onBlur={e => { setProgram(e.target.value.trim().toUpperCase()); setClassId(''); setPage(1); }} /></label>
      <label className="grid gap-1 text-sm">Versi instrumen<select className={input} value={version} onChange={e => {
        setVersion(e.target.value); selectProgress('submitted');
      }}><option value="">Versi tersedia</option><option value="2026-v1">2026-v1</option></select></label>
      <Button variant="outline" className="min-h-11 self-end" onClick={() => {
        setYear(initialYear); setSemester(String(initialSemester)); setProgram(''); setVersion('');
        setClassId(''); setSearch(''); setQuestionId('1'); setDimension(''); selectProgress('submitted');
      }}>Atur ulang filter</Button>
    </section>
    {message ? <p role="alert">{message}</p> : !source && <p role="status">Memuat refleksi…</p>}
    {summary && <p className="text-sm text-muted-foreground">Versi instrumen {summary.version}</p>}
    {summary && <div className="grid gap-4 lg:grid-cols-2">
      <section className="space-y-3 rounded-xl border bg-card p-4">
        <h2 className="font-semibold">Penyelesaian per rombel</h2>
        <p className="text-sm text-muted-foreground">Dasar hitung adalah rapor yang sudah dibagikan dan mempunyai instrumen refleksi.</p>
        {classId && <Button variant="outline" className="min-h-11" onClick={() => { setClassId(''); setPage(1); }}>Semua rombel</Button>}
        {summary.classes.map(row => <div key={row.id} className="space-y-1">
          <Button variant="ghost" className="min-h-11 w-full justify-between" onClick={() => { setClassId(row.id); setPage(1); }}>
            <span>{row.name}</span><span>{row.submitted}/{row.total} terkirim</span>
          </Button>
          <div className="flex h-2.5 overflow-hidden rounded-full border" aria-hidden="true">
            <div className="bg-emerald-600" style={{ width: `${row.submitted / row.total * 100}%` }} />
            <div className="bg-amber-500" style={{ width: `${row.draft / row.total * 100}%` }} />
            <div className="bg-sky-600" style={{ width: `${row.exempted / row.total * 100}%` }} />
            <div className="bg-slate-300 dark:bg-slate-700" style={{ width: `${(row.total - row.submitted - row.draft - row.exempted) / row.total * 100}%` }} />
          </div>
          <div className="flex flex-wrap gap-2 text-sm">
            <Button variant="outline" className="min-h-11" disabled={!row.draft} onClick={() => { setClassId(row.id); selectProgress('draft'); }}>{row.draft} draf</Button>
            <Button variant="outline" className="min-h-11" disabled={row.total === row.submitted + row.draft + row.exempted}
              onClick={() => { setClassId(row.id); selectProgress('not-started'); }}>{row.total - row.submitted - row.draft - row.exempted} belum mulai</Button>
            <span className="self-center text-muted-foreground">{row.exempted} akses khusus</span>
          </div>
        </div>)}
        <details><summary className="min-h-11 cursor-pointer py-3 text-sm font-medium">Tren kiriman harian (WIB)</summary>
          {!trends.length && <p className="text-sm text-muted-foreground">Belum ada kiriman.</p>}
          <ul className="space-y-1 text-sm">{trends.map(item => <li key={item.day}>
            <Button variant="ghost" className="min-h-11 w-full justify-between" onClick={() => {
              setProgress('submitted'); setDay(item.day); setPage(1);
            }}>
              {dateFormat.format(new Date(item.day + 'T00:00:00+07:00'))}<span>{item.count} kiriman</span>
            </Button>
            <progress className="w-full accent-primary" aria-label="Jumlah kiriman" value={item.count} max={maximumTrend} />
          </li>)}</ul>
        </details>
        <details><summary className="min-h-11 cursor-pointer py-3 text-sm font-medium">Respons frekuensi per dimensi</summary>
          {dimensions.map(group => {
            const total = group.counts.reduce((sum, count) => sum + count, 0);
            const observed = total - (group.counts[4] ?? 0);
            return <details key={group.label} open={dimension === group.label} className="mt-2 rounded-md border px-3">
              <summary className="min-h-11 cursor-pointer py-3 text-sm">{group.label} · {total} respons</summary>
              <p className="pb-2 text-sm text-muted-foreground">{observed} respons frekuensi · {group.counts[4]} belum berkesempatan · {summary.thematicTotal} siswa mengirim</p>
              <dl className="space-y-2 pb-3 text-sm">{group.counts.map((count, index) => <div key={dimensionLabels[index]}>
                <div className="flex justify-between gap-2">
                  <dt>{dimensionLabels[index]}</dt><dd>{count}{index < 4 && observed > 0 ? ` · ${Math.round(count / observed * 100)}%` : ''}</dd>
                </div>
                <progress className="w-full accent-primary" aria-label={dimensionLabels[index]} value={count} max={(index === 4 ? total : observed) || 1} />
              </div>)}</dl>
            </details>;
          })}
        </details>
        <details><summary className="min-h-11 cursor-pointer py-3 text-sm font-medium">Tema dukungan yang ditelaah BK</summary>
          <p className="pb-2 text-sm text-muted-foreground">{summary.thematicTotal} kiriman lengkap. Satu siswa dapat memiliki beberapa tema.</p>
          <dl className="space-y-2 text-sm">{summary.themes.map(theme => <div key={theme.id}>
            <div className="flex justify-between"><dt>{theme.label}</dt><dd>{theme.count} siswa</dd></div>
            <progress className="w-full accent-primary" aria-label={theme.label} value={theme.count} max={summary.thematicTotal || 1} />
          </div>)}</dl>
        </details>
      </section>
      <section className="space-y-3 rounded-xl border bg-card p-4">
        <h2 className="font-semibold">Distribusi per butir</h2>
        <label className="grid gap-1 text-sm">Butir refleksi<select className={`${input} w-full`} value={questionId} onChange={e => {
          setQuestionId(e.target.value);
          setDimension(summary.sections.find(section => section.items.some(item => item.id === e.target.value))?.label ?? '');
          setSelection(null); setPage(1);
        }}>
          {summary.sections.map(section => <optgroup key={section.label} label={section.label}>
            {section.items.map(item => <option key={item.id} value={item.id}>Butir {item.id}</option>)}</optgroup>)}
        </select></label>
        {question && <><p>{question.text}</p><p className="text-sm text-muted-foreground">{responses} respons pada kiriman lengkap</p>
          {question.choices.map(choice => <div key={choice.value} className="space-y-1 text-sm">
            <Button variant="ghost" className="min-h-11 w-full justify-between gap-2 whitespace-normal text-left"
              disabled={!question.counts[choice.value]} onClick={() => {
                setProgress('submitted'); setSelection({ question: question.id, choice }); setPage(1);
              }}>
              <span>{choice.label}</span><span>{question.counts[choice.value]}</span>
            </Button>
            <progress className="w-full accent-primary" aria-label={choice.label} value={question.counts[choice.value]} max={responses || 1} />
          </div>)}</>}
      </section>
    </div>}
    <section className="space-y-2 rounded-xl border bg-card p-4" aria-busy={!source && !message}>
      <h2 className="font-semibold">{progress === 'submitted' ? 'Kiriman refleksi' : 'Kemajuan pengisian'}{source ? ` · ${source.total}` : ''}</h2>
      <div className="flex flex-wrap gap-2">
        <label className="grid gap-1 text-sm">Cari siswa<input key={search} className={input} maxLength={100} defaultValue={search}
          onBlur={e => { setSearch(e.target.value.trim()); setPage(1); }}
          onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }} /></label>
        {kind === 'student' && <label className="grid gap-1 text-sm">Status pengisian<select className={input} value={progress}
          onChange={e => selectProgress(e.target.value as Progress)}>
          <option value="submitted">Sudah kirim</option><option value="draft">Draf</option><option value="not-started">Belum mulai</option>
        </select></label>}
      </div>
      {(day || selection) && <div className="flex flex-wrap gap-2">
        {day && <Button variant="outline" onClick={() => { setDay(''); setPage(1); }}>Hapus filter tanggal · {day}</Button>}
        {selection && <Button variant="outline" onClick={() => { setSelection(null); setPage(1); }}>Hapus filter butir {selection.question} · {selection.choice.label}</Button>}
      </div>}
      {source?.records.length === 0 && <p className="text-sm text-muted-foreground">Belum ada hasil pada filter ini.</p>}
      {source?.records.map(record => <div className="flex flex-wrap items-center justify-between gap-3 border-b py-2" key={record.id}>
        <div><p className="font-medium">{record.report.studentNameSnapshot ?? 'Peserta didik'}</p>
          <p className="text-sm text-muted-foreground">{record.report.classNameSnapshot} · {record.submittedAt
            ? dateFormat.format(new Date(record.submittedAt)) : progress === 'draft' ? 'Draf' : 'Belum mulai'}</p></div>
        {record.submittedAt && <Button variant="outline" className="min-h-11" onClick={() => void openDetail(record.id)}>Lihat jawaban</Button>}
      </div>)}
      {source && <div className="flex gap-2">
        <Button variant="outline" disabled={page <= 1} onClick={() => setPage(page - 1)}>Sebelumnya</Button>
        <Button variant="outline" disabled={page * 25 >= source.total} onClick={() => setPage(page + 1)}>Berikutnya</Button>
      </div>}
    </section>
    <Dialog open={!!detail} onOpenChange={open => { if (!open) setDetail(null); }}>
      <DialogContent {...returnFocus} className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader><DialogTitle>Jawaban refleksi</DialogTitle>
          <DialogDescription>{detail?.report.studentNameSnapshot} · {detail?.report.classNameSnapshot}</DialogDescription></DialogHeader>
        {detail && <dl className="space-y-3">{detail.sections.flatMap(section => section.questions.map(q => (
          <div key={q.id}><dt className="font-medium">{q.text}</dt><dd>{q.choices.find(choice => choice.value === detail.answers[q.id])?.label ?? '—'}</dd></div>
        )))}{detail.writing.map(q => <div key={q.id}><dt className="font-medium">{q.text}</dt>
          <dd className="whitespace-pre-wrap break-words">{detail.answers[q.id] || '—'}</dd></div>)}
          {detail.answers.rating && <div><dt className="font-medium">Rating pengalaman di sekolah</dt><dd>{detail.answers.rating} dari 5 bintang</dd></div>}
          {kind === 'student' && detail.answers.feedback && <div><dt className="font-medium">Kesan tentang sekolah</dt>
            <dd className="whitespace-pre-wrap break-words">{detail.answers.feedback}</dd></div>}
          {kind === 'parent' && detail.answers.topic && <div><dt className="font-medium">Topik ulasan</dt><dd>{detail.answers.topic}</dd></div>}
          {kind === 'parent' && detail.answers.contact === 'yes' && <div><dt className="font-medium">Tindak lanjut keluarga</dt><dd>Meminta dihubungi Wali Kelas atau BK.</dd></div>}
        </dl>}
        {detail?.themes && <ReviewThemes key={detail.id} detail={detail} onChanged={() => { setDetail(null); setRecap(n => n + 1); }} />}
      </DialogContent>
    </Dialog>
  </section>;
}

function ReviewThemes({ detail, onChanged }: { detail: Detail; onChanged: () => void }) {
  const [values, setValues] = useState(detail.supportThemes);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  return <form className="space-y-2 rounded-lg border p-3" onSubmit={async event => {
    event.preventDefault();
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch(`/api/backend/report-reflections/submissions/student/${detail.id}/themes`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ themes: values }),
      });
      if (!response.ok) {
        setMessage('Tema belum tersimpan. Periksa penugasan dan akses Anda.');
        return;
      }
      onChanged();
    } catch { setMessage('Tema belum tersimpan. Coba lagi saat tersambung.'); }
    finally { setBusy(false); }
  }}>
    <fieldset disabled={busy || !detail.canReviewThemes}>
      <legend className="font-medium">Tema pendampingan</legend>
      {Object.entries(detail.themes ?? {}).map(([id, label]) => <label key={id} className="flex min-h-11 items-center gap-2 text-sm">
        <input type="checkbox" checked={values.includes(id)} onChange={e =>
          setValues(current => e.target.checked ? [...current, id] : current.filter(value => value !== id))} />{label}
      </label>)}
    </fieldset>
    {detail.canReviewThemes && <Button type="submit" className="min-h-11" disabled={busy}>Simpan tema</Button>}
    {message && <p role="alert">{message}</p>}
  </form>;
}
