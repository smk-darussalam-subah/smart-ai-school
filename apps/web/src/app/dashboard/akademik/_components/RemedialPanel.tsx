'use client';
import QuestionContent from '@/components/learning/QuestionContent';

import { useCallback, useEffect, useMemo, useRef, useState, useTransition } from 'react';
import { AlertTriangle, CheckCircle2, RotateCcw, Search, XCircle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import {
  activateRemedialSession,
  cancelRemedialSession,
  createRemedialSession,
  fetchQuestions,
  fetchRemedialCandidates,
  fetchRemedialSessions,
  finalizeRemedialParticipant,
  retryRemedialParticipant,
  type AssessmentSessionData,
  type QuestionSelectionData,
  type RemedialCandidateData,
} from '../actions';

interface Props {
  initialSearch?: string;
  initialGradeId?: string;
  fromExam?: { sessionId: string; studentId: string };
  subject: string;
  classId: string;
  className: string;
  academicYear: string;
  semester: number;
}

interface QuestionOption {
  id: string;
  type: string;
  body: string;
  difficulty: string;
}

const STATUS_LABEL: Record<string, string> = {
  draft: 'Draft',
  active: 'Aktif',
  completed: 'Selesai',
  cancelled: 'Batal',
};

const PARTICIPANT_LABEL: Record<string, string> = {
  assigned: 'Ditugaskan',
  in_progress: 'Dikerjakan',
  submitted: 'Terkirim',
  passed: 'Lulus',
  needs_retry: 'Perlu retry',
  cancelled: 'Batal',
};

function toWibIso(localValue: string): string | undefined {
  if (!localValue) return undefined;
  const value = new Date(localValue + ':00+07:00');
  return Number.isFinite(+value) ? value.toISOString() : undefined;
}

export default function RemedialPanel({
  initialSearch, initialGradeId, fromExam,
  subject,
  classId,
  className,
  academicYear,
  semester,
}: Props) {
  const ready = subject !== 'all' && classId !== 'all';
  const [candidateSearch, setCandidateSearch] = useState(initialSearch ?? '');
  const [candidates, setCandidates] = useState<RemedialCandidateData[]>([]);
  const [candidateTotal, setCandidateTotal] = useState(0);
  const [sessions, setSessions] = useState<AssessmentSessionData[]>([]);
  const [questions, setQuestions] = useState<QuestionOption[]>([]);
  const [selectedGradeIds, setSelectedGradeIds] = useState<string[]>([]);
  const [selectedQuestionIds, setSelectedQuestionIds] = useState<string[]>([]);
  const [title, setTitle] = useState('');
  const [opensAt, setOpensAt] = useState('');
  const [dueAt, setDueAt] = useState('');
  const [instructions, setInstructions] = useState('');
  const [duration, setDuration] = useState(60);
  const [replacement, setReplacement] = useState<string | null>(null);
  const questionBank = useRef<HTMLDetailsElement>(null);
  const [step, setStep] = useState<'questions' | 'schedule'>('questions');
  const editedQuestions = useRef(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [loading, setLoading] = useState(false);
  const [pending, startTransition] = useTransition();
  const requestSeq = useRef(0);
  const targetGrade = useRef(initialGradeId);
  const [suggestion, setSuggestion] = useState<{ rows: Array<QuestionOption & {
    equivalent: boolean; source: string; outcome: string; competencyKey: string; competency: string;
  }>; correct: number | null; wrong: number; partial: number; blank: number | null } | null>(null);
  const [suggestionError, setSuggestionError] = useState('');
  const sourceSession = fromExam?.sessionId;
  const sourceStudent = fromExam?.studentId;
  useEffect(() => {
    if (!sourceSession || !sourceStudent) return;
    const abort = new AbortController();
    fetch('/api/backend/exam-schedule/' + sourceSession + '/teacher-follow-ups/' + sourceStudent + '/remedial-suggestions',
      { signal: abort.signal, cache: 'no-store' }).then(async response => {
      if (!response.ok || response.redirected) throw new Error();
      const data: NonNullable<typeof suggestion> = await response.json();
      if (abort.signal.aborted) return;
      setSuggestion(data);
      if (!editedQuestions.current) setSelectedQuestionIds(data.rows.map(row => row.id));
    }).catch(() => { if (!abort.signal.aborted) setSuggestionError('Saran belum tersedia. Pilih soal dari Bank Soal.'); });
    return () => abort.abort();
  }, [sourceSession, sourceStudent]);
  const questionOptions = useMemo(() => [...new Map([
    ...(suggestion?.rows ?? []), ...questions,
  ].map(question => [question.id, question])).values()], [questions, suggestion]);

  const selectedCandidate = candidates.find(candidate => selectedGradeIds.includes(candidate.gradeId));
  const selection = new Set(selectedQuestionIds);
  const chosenQuestions = questionOptions.filter(question => selection.has(question.id));
  const suggestedQuestions = new Map(suggestion?.rows.map(row => [row.id, row]));
  const competencies = new Map<string, { name: string; ids: string[] }>();
  for (const row of suggestion?.rows ?? []) {
    const group = competencies.get(row.competencyKey);
    if (group) group.ids.push(row.id);
    else competencies.set(row.competencyKey, { name: row.competency, ids: [row.id] });
  }

  const questionSelections = useMemo<QuestionSelectionData[]>(
    () => selectedQuestionIds.map((questionId, order) => ({ questionId, order, points: 10 })),
    [selectedQuestionIds],
  );

  const refresh = useCallback(async () => {
    if (!ready) {
      setCandidates([]);
      setSessions([]);
      setQuestions([]);
      return;
    }
    const requestId = requestSeq.current + 1;
    requestSeq.current = requestId;
    setLoading(true);
    setError('');
    try {
      const [candidateRes, sessionRes, questionRes] = await Promise.all([
        fetchRemedialCandidates({
          classId,
          subject,
          academicYear,
          semester,
          search: candidateSearch,
          limit: 50,
        }),
        fetchRemedialSessions({
          scope: 'own',
          classId,
          subject,
          academicYear,
          semester,
          limit: 50,
        }),
        fetchQuestions(subject, { limit: 50 }),
      ]);
      if (requestSeq.current !== requestId) return;
      if (!candidateRes.success) setError(candidateRes.error ?? 'Gagal memuat kandidat remedial.');
      if (!sessionRes.success) setError(sessionRes.error ?? 'Gagal memuat sesi remedial.');
      if (!questionRes.success) setError(questionRes.error ?? 'Gagal memuat Bank Soal.');
      setCandidates(candidateRes.data?.data ?? []);
      setCandidateTotal(candidateRes.data?.total ?? 0);
      if (targetGrade.current && candidateRes.success) {
        const target = targetGrade.current;
        targetGrade.current = undefined;
        if (candidateRes.data?.data.some(candidate => candidate.gradeId === target)) setSelectedGradeIds([target]);
      }
      setSessions(sessionRes.data?.data ?? []);
      const questionData =
        (questionRes.data as { data?: QuestionOption[] } | undefined)?.data ?? [];
      setQuestions(questionData);
    } catch {
      if (requestSeq.current === requestId) setError('Gagal memuat data remedial.');
    } finally {
      if (requestSeq.current === requestId) setLoading(false);
    }
  }, [academicYear, candidateSearch, classId, ready, semester, subject]);

  useEffect(() => {
    const timer = setTimeout(
      () => {
        void refresh();
      },
      candidateSearch ? 300 : 0,
    );
    return () => clearTimeout(timer);
  }, [refresh, candidateSearch]);

  useEffect(() => {
    setSelectedGradeIds([]);
    setSelectedQuestionIds([]);
    setTitle(subject !== 'all' ? `Remedial ${subject} ${className}` : '');
    setMessage('');
  }, [className, classId, subject]);

  const toggle = (value: string, current: string[], setter: (next: string[]) => void) => {
    setter(
      current.includes(value) ? current.filter((item) => item !== value) : [...current, value],
    );
  };

  const run = (fn: () => Promise<{ success: boolean; error?: string }>, successText: string) => {
    setError('');
    setMessage('');
    startTransition(async () => {
      const result = await fn();
      if (!result.success) {
        setError(result.error ?? 'Aksi remedial gagal.');
        return;
      }
      setMessage(successText);
      await refresh();
    });
  };

  const create = (activateNow: boolean) => {
    run(async () => {
      const opening = toWibIso(opensAt);
      const deadline = toWibIso(dueAt);
      if ((opensAt && !opening) || (dueAt && !deadline)) return { success: false, error: 'Periksa tanggal dan jam remedial.' };
      if (opening && (!deadline || +new Date(deadline) - +new Date(opening) < duration * 60_000)) {
        return { success: false, error: 'Waktu tutup harus memberi ruang untuk durasi pengerjaan penuh.' };
      }
      const result = await createRemedialSession({
        title: title.trim(),
        sourceGradeIds: selectedGradeIds,
        questionSelections,
        ...(opening ? { opensAt: opening } : {}),
        ...(deadline ? { dueAt: deadline } : {}),
        ...(instructions.trim() ? { instructions: instructions.trim() } : {}),
        durationMinutes: duration,
        randomizeOrder: true,
      });
      if (!result.success || !result.data?.id) return result.success ? {
        success: false, error: 'Status draf belum dapat dibaca. Perbarui Daftar remedial sebelum menyimpan ulang.',
      } : result;
      setSelectedGradeIds([]);
      setSelectedQuestionIds([]);
      if (!activateNow) return result;
      const activated = await activateRemedialSession(result.data.id);
      if (activated.success) return activated;
      await refresh();
      return { success: false, error: 'Draf tersimpan. Periksa statusnya di Daftar remedial untuk melanjutkan aktivasi.' };
    }, activateNow
      ? opensAt ? 'Remedial terjadwal. Peserta dapat mulai pada waktu buka.' : 'Remedial aktif. Peserta dapat mulai mengerjakan.'
      : 'Draf remedial tersimpan di Daftar remedial.');
  };

  const canCreate = !pending && selectedGradeIds.length > 0 && selectedQuestionIds.length > 0 &&
    title.trim().length >= 3 && Number.isInteger(duration) && duration >= 1 && duration <= 300;

  if (!ready) {
    return (
      <div className="rounded-xl border border-dashed border-[#dfe9e4] p-6 text-center text-[12.5px] font-semibold text-[#6b8079]">
        Pilih mapel dan kelas terlebih dahulu untuk membuka workflow remedial.
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-[12px] font-semibold text-amber-800">
        Remedial memakai Assessment Runtime yang sama. Nilai hanya dinaikkan ke KKTP setelah guru
        memfinalisasi hasil lulus.
      </div>

      {error && (
        <p
          role="alert"
          className="rounded-lg bg-red-50 px-3 py-2 text-sm font-semibold text-red-700"
        >
          {error}
        </p>
      )}
      {message && (
        <p
          role="status"
          className="rounded-lg bg-emerald-50 px-3 py-2 text-sm font-semibold text-emerald-700"
        >
          {message}
        </p>
      )}

      <section className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
        <div className="min-w-0 space-y-3 rounded-xl border border-[var(--staff-line)] bg-[var(--staff-panel)] p-4">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <h4 className="text-sm font-bold">Kandidat di bawah KKTP</h4>
              <p className="text-xs font-semibold text-[var(--staff-muted)]">
                {loading ? 'Memuat daftar…' : candidates.length + ' tampil dari ' + candidateTotal + ' kandidat'}
              </p>
            </div>
            <div className="relative min-w-0">
              <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-[#8aa096]" />
              <Input
                value={candidateSearch}
                onChange={(event) => setCandidateSearch(event.target.value)}
                className="min-h-11 pl-8"
                aria-label="Cari kandidat remedial"
                placeholder="Cari siswa..."
              />
            </div>
          </div>
          <div className="max-h-80 overflow-y-auto rounded-xl border border-[#e6efea]">
            {loading ? (
              <div className="p-5 text-center text-sm text-muted-foreground">Memuat...</div>
            ) : candidates.length === 0 ? (
              <div className="p-5 text-center text-sm text-muted-foreground">
                Tidak ada kandidat remedial untuk filter ini.
              </div>
            ) : (
              candidates.map((candidate) => (
                <label
                  key={candidate.gradeId}
                  className="flex min-h-11 cursor-pointer items-center gap-3 border-b border-[var(--staff-line)] px-3 py-2 last:border-b-0"
                >
                  <input
                    type="checkbox"
                    checked={selectedGradeIds.includes(candidate.gradeId)}
                    onChange={() =>
                      toggle(candidate.gradeId, selectedGradeIds, setSelectedGradeIds)
                    }
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-bold text-[var(--staff-text)]">
                      {candidate.studentName}
                    </span>
                    <span className="block text-xs font-semibold text-[var(--staff-muted)]">
                      {candidate.nis} | {candidate.type.toUpperCase()} | nilai {candidate.score} /
                      KKTP {candidate.kktpValue} ({candidate.kktpProvenance})
                    </span>
                  </span>
                </label>
              ))
            )}
          </div>
        </div>

        <div className="space-y-3 rounded-xl border border-[var(--staff-line)] bg-[var(--staff-panel)] p-4">
          <h4 className="font-bold">{step === 'questions' ? 'Tinjau soal latihan' : 'Atur remedial'}</h4>
          {selectedCandidate && <p className="rounded-lg bg-[var(--staff-inset)] p-3 text-sm">
            <strong>{selectedCandidate.studentName}</strong> · {className} · {subject} · Nilai awal {selectedCandidate.score} · KKTP {selectedCandidate.kktpValue}
            {selectedGradeIds.length > 1 && ' · ' + selectedGradeIds.length + ' peserta terpilih'}
          </p>}
          <ol aria-label="Tahapan remedial" className="flex flex-wrap gap-3 text-sm font-semibold">
            <li aria-current={step === 'questions' ? 'step' : undefined}>1. Tinjau soal</li>
            <li aria-current={step === 'schedule' ? 'step' : undefined}>2. Atur waktu</li>
          </ol>
          {step === 'schedule' && <>
          <p className="text-sm text-[var(--staff-muted)]">{selectedGradeIds.length} peserta · {selectedQuestionIds.length} soal. Nilai mencapai KKTP setelah lulus dan difinalisasi.</p>
          <label className="grid gap-1 text-sm font-semibold">Judul latihan
          <Input
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            placeholder="Judul sesi remedial"
          /></label>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="grid gap-1 text-sm font-semibold">Waktu buka (WIB)
              <Input type="datetime-local" step={60} value={opensAt} className="min-w-0"
                onChange={event => setOpensAt(event.target.value)} aria-describedby="remedial-opening-help" />
              <span id="remedial-opening-help" className="font-normal text-[var(--staff-muted)]">Kosongkan untuk buka saat diaktifkan.</span>
            </label>
            <label className="grid content-start gap-1 text-sm font-semibold">Waktu tutup (WIB)
              <Input type="datetime-local" step={60} value={dueAt} min={opensAt || undefined}
                required={Boolean(opensAt)} className="min-w-0" onChange={event => setDueAt(event.target.value)} />
            </label>
            <label className="grid gap-1 text-sm font-semibold">Durasi pengerjaan (menit)
              <Input type="number" min={1} max={300} value={duration || ''} onChange={event => setDuration(Number(event.target.value))} />
            </label>
            <div className="text-sm">
              <p className="font-semibold">Cara mengerjakan</p>
              <p className="mt-2 text-[var(--staff-muted)]">Mandiri di DIIS</p>
            </div>
          </div>
          <label className="grid gap-1 text-sm font-semibold">Petunjuk pengerjaan
          <textarea
            value={instructions}
            onChange={(event) => setInstructions(event.target.value)}
            maxLength={2000}
            className="min-h-20 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
            placeholder="Instruksi untuk siswa..."
          /></label>
          </>}
          {step === 'questions' && <div className="space-y-2">
            {suggestionError && <p role="status" className="text-sm">{suggestionError}</p>}
            {suggestion && <div className="space-y-3">
              <section aria-label="Bukti dari ujian asal" className="space-y-1 rounded-lg bg-[var(--staff-inset)] p-3 text-sm">
                <h5 className="font-bold">Bukti dari ujian asal</h5>
                {suggestion.correct !== null ? <>
                  <p>{suggestion.correct} benar · {suggestion.wrong} salah · {suggestion.partial} bernilai sebagian
                    {suggestion.blank !== null && ' · ' + suggestion.blank + ' kosong'}</p>
                  {Boolean(suggestion.blank) && <p className="text-[var(--staff-muted)]">Tinjau penyebab jawaban kosong sebelum menambahkan latihan.</p>}
                </> : <p>Bukti per soal belum tersedia.</p>}
              </section>
              {competencies.size ? <ul aria-label="Saran per tujuan pembelajaran" className="space-y-2">
                {[...competencies].map(([key, group]) => {
                  const count = group.ids.filter(id => selectedQuestionIds.includes(id)).length;
                  return <li key={key} className="rounded-lg border border-[var(--staff-line)]">
                    <label className="flex min-h-11 cursor-pointer items-center gap-3 px-3 py-2">
                      <input type="checkbox" disabled={Boolean(replacement)} checked={count === group.ids.length} aria-checked={count > 0 && count < group.ids.length ? 'mixed' : count > 0}
                        onChange={() => {
                          editedQuestions.current = true;
                          setSelectedQuestionIds(previous => count === group.ids.length
                            ? previous.filter(id => !group.ids.includes(id))
                            : [...new Set([...previous, ...group.ids])]);
                        }} />
                      <span className="min-w-0 text-sm">
                        <strong className="block break-words">{group.name}</strong>
                        <span className="text-[var(--staff-muted)]">{count} dari {group.ids.length} soal dipilih</span>
                      </span>
                    </label>
                  </li>;
                })}
              </ul> : <p className="text-sm">Pilih latihan dari Bank Soal.</p>}
            </div>}
            {chosenQuestions.length > 0 && <ul aria-label="Soal terpilih" className="divide-y divide-[var(--staff-line)] rounded-lg border border-[var(--staff-line)]">
              {chosenQuestions.map(question => {
                const reason = suggestedQuestions.get(question.id);
                return <li key={question.id} className="flex flex-wrap items-start justify-between gap-2 p-3 text-sm">
                  <div className="min-w-0 flex-1 basis-48"><QuestionContent body={question.body} />
                    {reason && <p className="text-xs text-[var(--staff-muted)]">{reason.competency} · {reason.equivalent ? 'Soal setara' : 'Soal asal'} · {reason.outcome}</p>}
                  </div>
                  <Button id={'ganti-soal-' + question.id} type="button" variant="outline" className="min-h-11" disabled={pending} onClick={() => {
                    setReplacement(question.id);
                    if (questionBank.current) questionBank.current.open = true;
                    requestAnimationFrame(() => questionBank.current?.querySelector('summary')?.focus());
                  }}>Ganti soal</Button>
                </li>;
              })}
            </ul>}
            <details ref={questionBank} open={!competencies.size || undefined} className="rounded-lg border border-[var(--staff-line)]">
              <summary className="min-h-11 cursor-pointer px-3 py-3 text-sm font-bold">Lihat dan ganti soal · {selectedQuestionIds.length} dipilih</summary>
              {replacement && <p role="status" className="px-3 pb-2 text-sm">Pilih satu soal pengganti.
                <button type="button" className="ml-2 min-h-11 underline" onClick={() => {
                  setReplacement(null);
                  requestAnimationFrame(() => document.getElementById('ganti-soal-' + replacement)?.focus());
                }}>Batal mengganti</button>
              </p>}
              {questionOptions.length === 0 ? (
                <div className="p-4 text-center text-xs text-muted-foreground">
                  Belum ada soal untuk mapel ini.
                </div>
              ) : (
                <div className="max-h-72 overflow-y-auto">{questionOptions.map((question) => {
                  const suggested = suggestedQuestions.get(question.id);
                  if (replacement) return <div key={question.id} className="flex flex-wrap items-start justify-between gap-2 border-b border-[var(--staff-line)] px-3 py-2 text-sm">
                    <div className="min-w-0 flex-1 basis-48"><QuestionContent body={question.body} /></div>
                    {selection.has(question.id) ? <span className="text-xs text-[var(--staff-muted)]">Sudah dipilih</span>
                      : <Button type="button" variant="outline" className="min-h-11" disabled={pending || !selection.has(replacement)}
                        onClick={() => {
                          editedQuestions.current = true;
                          setSelectedQuestionIds(previous => previous.map(id => id === replacement ? question.id : id));
                          setReplacement(null);
                          requestAnimationFrame(() => document.getElementById('ganti-soal-' + question.id)?.focus());
                        }}>Gunakan soal ini</Button>}
                  </div>;
                  return <label
                    key={question.id}
                    className="flex min-h-11 cursor-pointer items-start gap-2 border-b border-[var(--staff-line)] px-3 py-2 text-sm last:border-b-0"
                  >
                    <input
                      type="checkbox"
                      checked={selectedQuestionIds.includes(question.id)}
                      onChange={() => { editedQuestions.current = true; toggle(question.id, selectedQuestionIds, setSelectedQuestionIds); }}
                    />
                    <span>
                      {suggested && <span className="block font-semibold text-[var(--staff-muted)]">
                        {suggested.equivalent ? 'Soal setara' : 'Soal asal'} · Jawaban {suggested.outcome}
                      </span>}
                      <span className="block"><QuestionContent body={question.body} /></span>
                    </span>
                  </label>;
                })}</div>
              )}
            </details>
          </div>}
          <div className="flex flex-wrap gap-2">
            {step === 'schedule' && <Button type="button" variant="outline" className="min-h-11" disabled={pending}
              onClick={() => setStep('questions')}>Kembali ke soal</Button>}
            {step === 'questions'
              ? <Button type="button" className="min-h-11" disabled={pending || Boolean(replacement) || !selectedGradeIds.length || !selectedQuestionIds.length}
                onClick={() => setStep('schedule')}>Lanjut ke jadwal</Button>
              : <>
                <Button type="button" variant="outline" className="min-h-11" disabled={!canCreate}
                  onClick={() => create(false)}>Simpan draf</Button>
                <Button type="button" className="min-h-11" disabled={!canCreate}
                  onClick={() => create(true)}>Aktifkan remedial</Button>
              </>}
          </div>
        </div>
      </section>

      <section className="space-y-2">
        <h4 className="font-bold">Daftar remedial</h4>
        {sessions.length === 0 ? (
          <div className="rounded-xl border border-dashed border-[#dfe9e4] p-5 text-center text-sm text-muted-foreground">
            Belum ada sesi remedial.
          </div>
        ) : (
          sessions.map((session) => (
            <article key={session.id} className="rounded-xl border border-[#e6efea] p-3">
              <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                <div>
                  <div className="text-sm font-bold text-[#0f2e25]">{session.title}</div>
                  <div className="text-xs font-semibold text-[#6b8079]">
                    {session.teachingAssignment?.subject ?? subject} |{' '}
                    {session.class?.name ?? className}
                    {session.startedAt && ' · Buka ' + new Date(session.startedAt).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' }) + ' WIB'}
                    {session.dueAt && ' · Tutup ' + new Date(session.dueAt).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' }) + ' WIB'}
                  </div>
                </div>
                <Badge
                  variant={
                    session.status === 'active'
                      ? 'default'
                      : session.status === 'cancelled'
                        ? 'destructive'
                        : 'secondary'
                  }
                >
                  {session.status === 'active' && session.startedAt && +new Date(session.startedAt) > Date.now()
                    ? 'Terjadwal' : STATUS_LABEL[session.status] ?? session.status}
                </Badge>
              </div>
              <div className="mt-3 space-y-2">
                {(session.remedialParticipants ?? []).map((participant) => (
                  <div
                    key={participant.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-[#f8fbf9] px-3 py-2"
                  >
                    <div className="text-xs">
                      <div className="font-bold text-[#0f2e25]">
                        {participant.student.user.fullName} ({participant.student.nis})
                      </div>
                      <div className="font-semibold text-[#6b8079]">
                        sumber {Number(participant.sourceScore)} | hasil{' '}
                        {participant.rawScore ?? '-'} | KKTP {Number(participant.kktpValue)} |{' '}
                        {PARTICIPANT_LABEL[participant.status] ?? participant.status}
                      </div>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {participant.status === 'submitted' && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={pending}
                          onClick={() =>
                            run(
                              () => finalizeRemedialParticipant(session.id, participant.id),
                              'Peserta remedial difinalisasi.',
                            )
                          }
                        >
                          <CheckCircle2 className="mr-1.5 h-3.5 w-3.5" />
                          Finalisasi
                        </Button>
                      )}
                      {participant.status === 'needs_retry' && selectedQuestionIds.length > 0 && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={pending}
                          onClick={() =>
                            run(
                              () =>
                                retryRemedialParticipant(session.id, {
                                  participantId: participant.id,
                                  questionSelections,
                                  title: `Retry ${session.title}`,
                                  ...(dueAt ? { dueAt: toWibIso(dueAt) } : {}),
                                  ...(instructions.trim()
                                    ? { instructions: instructions.trim() }
                                    : {}),
                                }),
                              'Retry remedial dibuat.',
                            )
                          }
                        >
                          <RotateCcw className="mr-1.5 h-3.5 w-3.5" />
                          Retry
                        </Button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
              <div className="mt-3 flex flex-wrap gap-2">
                {session.status === 'draft' && (
                  <Button
                    size="sm"
                    disabled={pending}
                    onClick={() =>
                      run(() => activateRemedialSession(session.id), 'Sesi remedial diaktifkan.')
                    }
                  >
                    Aktifkan
                  </Button>
                )}
                {(session.status === 'draft' || session.status === 'active') && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={pending}
                    onClick={() =>
                      run(
                        () => cancelRemedialSession(session.id, 'Dibatalkan dari panel remedial'),
                        'Sesi remedial dibatalkan.',
                      )
                    }
                  >
                    <XCircle className="mr-1.5 h-3.5 w-3.5" />
                    Batalkan
                  </Button>
                )}
              </div>
            </article>
          ))
        )}
      </section>

      {selectedQuestionIds.length === 0 && (
        <div className="flex gap-2 rounded-lg bg-blue-50 px-3 py-2 text-xs font-semibold text-blue-700">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          Pilih soal dari Bank Soal untuk membuat sesi baru atau retry peserta.
        </div>
      )}
    </div>
  );
}
