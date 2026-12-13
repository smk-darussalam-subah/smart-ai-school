'use client';
import QuestionContent from '@/components/learning/QuestionContent';

import { useCallback, useEffect, useId, useMemo, useRef, useState, useTransition } from 'react';
import { AlertTriangle, CheckCircle2, ClipboardPenLine, RotateCcw, Search, XCircle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import {
  activateRemedialSession,
  cancelRemedialSession,
  createRemedialSession,
  fetchAssessmentResults,
  fetchQuestions,
  fetchRemedialCandidates,
  fetchRemedialDecisionStatus,
  fetchRemedialSessions,
  finalizeRemedialParticipant,
  reviewLateAssessmentSubmission,
  retryRemedialParticipant,
  type AssessmentSessionData,
  type AssessmentEssayCorrection,
  type QuestionSelectionData,
  type RemedialCandidateData,
} from '../actions';
import EssayGradingModal from './EssayGradingModal';
import RemedialRescheduleDialog, { type RemedialRescheduleTarget } from './RemedialRescheduleDialog';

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

type LateReview = {
  scope: string;
  sessionId: string;
  responseId: string;
  status: 'ready' | 'unknown' | 'confirmed' | 'denied';
  decision: 'accept' | 'reject' | '';
  verifiedName?: string;
  note: string;
  message: string;
};
type SessionReadStatus = 'loading' | 'verified' | 'unverified' | 'denied';

const accessDenied = (status?: number) => status === 401 || status === 403;
const canReviewSession = (status?: string) => status === 'active' || status === 'completed';

const STATUS_LABEL: Record<string, string> = {
  draft: 'Draft',
  active: 'Aktif',
  completed: 'Selesai',
  cancelled: 'Batal',
};

const PARTICIPANT_LABEL: Record<string, string> = {
  assigned: 'Belum mulai',
  in_progress: 'Sedang mengerjakan',
  submitted: 'Terkirim',
  passed: 'Lulus',
  needs_retry: 'Perlu retry',
  cancelled: 'Batal',
};

function participantLabel(
  participant: NonNullable<AssessmentSessionData['remedialParticipants']>[number],
  sessionClosed: boolean,
) {
  if (participant.lateSubmissionStatus === 'pending') return 'Kiriman terlambat menunggu tinjauan';
  if (participant.lateSubmissionStatus === 'rejected') return 'Kiriman terlambat ditolak';
  if (participant.needsEssay) return 'Menunggu koreksi esai';
  if (participant.replacementSessionId) return 'Tidak mengerjakan · Dijadwalkan ulang';
  if (participant.status === 'in_progress' && participant.workTimeExpired) return 'Waktu pengerjaan habis';
  if (sessionClosed && participant.status === 'assigned') return 'Tidak mengerjakan';
  if (sessionClosed && participant.status === 'in_progress') return 'Mulai, belum ada kiriman';
  return PARTICIPANT_LABEL[participant.status] ?? participant.status;
}

const remedialDateTime = new Intl.DateTimeFormat('id-ID', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Jakarta',
});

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
  const scope = JSON.stringify([academicYear, semester, classId, subject]);
  const [candidateSearch, setCandidateSearch] = useState(initialSearch ?? '');
  const [candidates, setCandidates] = useState<RemedialCandidateData[]>([]);
  const [candidateTotal, setCandidateTotal] = useState(0);
  const [sessionList, setSessionList] = useState<{
    scope: string; status: SessionReadStatus; data: AssessmentSessionData[];
  }>({ scope, status: 'loading', data: [] });
  const [deniedSessions, setDeniedSessions] = useState<Set<string>>(() => new Set());
  const sessions = sessionList.scope === scope
    ? sessionList.data.filter(({ id }) => !deniedSessions.has(id)) : [];
  const sessionStatus = sessionList.scope === scope ? sessionList.status : 'loading';
  const sessionRequest = useRef(0);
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
  const [essay, setEssay] = useState<{ sessionId: string; items: AssessmentEssayCorrection[] } | null>(null);
  const [reschedule, setReschedule] = useState<(RemedialRescheduleTarget & { scope: string }) | null>(null);
  const rescheduleOpener = useRef<HTMLButtonElement>(null);
  const [reviews, setReviews] = useState<Record<string, LateReview>>({});
  const [reviewId, setReviewId] = useState<string | null>(null);
  const activeReview = reviewId ? reviews[reviewId] : null;
  const currentReview = activeReview?.scope === scope ? activeReview : null;
  const heldReviews = Object.values(reviews).filter((review) => review.scope === scope && review.status !== 'ready');
  const reviewSession = sessions.find(({ id }) => id === currentReview?.sessionId);
  const reviewParticipant = reviewSession?.remedialParticipants?.find(({ responseId }) =>
    responseId === currentReview?.responseId);
  const reviewName = sessionStatus === 'denied' ? undefined
    : currentReview?.verifiedName ?? reviewParticipant?.student.user.fullName.trim();
  const reviewNeedsCheck = currentReview?.status !== 'ready' || !reviewName || sessionStatus !== 'verified' ||
    (reviewSession != null && (!canReviewSession(reviewSession.status) || reviewParticipant?.lateSubmissionStatus !== 'pending'));
  const reviewDecisionId = useId();
  const reviewFlight = useRef(false);
  const reviewOpener = useRef<HTMLButtonElement | null>(null);
  const checkStatusButton = useRef<HTMLButtonElement | null>(null);
  const saveDecisionButton = useRef<HTMLButtonElement | null>(null);
  const reviewFocus = useRef<'check' | 'save' | null>(null);
  const sessionsHeading = useRef<HTMLHeadingElement | null>(null);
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

  const denySessionRead = useCallback(() => {
    ++sessionRequest.current;
    ++requestSeq.current;
    setSessionList({ scope, status: 'denied', data: [] });
    setCandidates([]);
    setCandidateTotal(0);
    setCandidateSearch('');
    setSelectedGradeIds([]);
    setSuggestion(null);
    setEssay(null);
    setLoading(false);
    setReviews((previous) => Object.fromEntries(Object.entries(previous).map(([id, review]) => [
      id, review.scope === scope
        ? { ...review, status: review.status === 'ready' ? 'unknown' : review.status,
            decision: '', verifiedName: undefined, note: '', message: 'Akses baca ditolak. Cek status setelah akses dipulihkan.' }
        : review,
    ])));
  }, [scope]);

  const loadSessions = useCallback(async () => {
    const requestId = ++sessionRequest.current;
    setSessionList((last) => last.scope === scope && last.status === 'denied'
      ? last : { scope, status: 'loading', data: last.scope === scope ? last.data : [] });
    try {
      const result = await fetchRemedialSessions({
        scope: 'own', classId, subject, academicYear, semester, limit: 50,
      });
      if (requestId !== sessionRequest.current) return null;
      if (accessDenied(result.httpStatus)) {
        denySessionRead();
        return 'denied';
      } else if (result.success && Array.isArray(result.data?.data)) {
        setSessionList({ scope, status: 'verified', data: result.data.data });
        return true;
      }
    } catch {
      // Keep the last verified list visible while its actions are paused.
    }
    if (requestId === sessionRequest.current) {
      setSessionList((last) => last.scope === scope && last.status === 'denied'
        ? last : { scope, status: 'unverified', data: last.scope === scope ? last.data : [] });
    }
    return false;
  }, [academicYear, classId, denySessionRead, scope, semester, subject]);

  const refresh = useCallback(async () => {
    if (!ready) {
      setCandidates([]);
      setQuestions([]);
      return;
    }
    const requestId = requestSeq.current + 1;
    requestSeq.current = requestId;
    setLoading(true);
    setError('');
    try {
      const [candidateRes, questionRes] = await Promise.all([
        fetchRemedialCandidates({
          classId,
          subject,
          academicYear,
          semester,
          search: candidateSearch,
          limit: 50,
        }),
        fetchQuestions(subject, { limit: 50 }),
        loadSessions(),
      ]);
      if (requestSeq.current !== requestId) return;
      if (!candidateRes.success) setError(candidateRes.error ?? 'Gagal memuat kandidat remedial.');
      if (!questionRes.success) setError(questionRes.error ?? 'Gagal memuat Bank Soal.');
      setCandidates(candidateRes.data?.data ?? []);
      setCandidateTotal(candidateRes.data?.total ?? 0);
      if (targetGrade.current && candidateRes.success) {
        const target = targetGrade.current;
        targetGrade.current = undefined;
        if (candidateRes.data?.data.some(candidate => candidate.gradeId === target)) setSelectedGradeIds([target]);
      }
      const questionData =
        (questionRes.data as { data?: QuestionOption[] } | undefined)?.data ?? [];
      setQuestions(questionData);
    } catch {
      if (requestSeq.current === requestId) setError('Gagal memuat data remedial.');
    } finally {
      if (requestSeq.current === requestId) setLoading(false);
    }
  }, [academicYear, candidateSearch, classId, loadSessions, ready, semester, subject]);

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

  useEffect(() => {
    if (pending || !currentReview || !reviewFocus.current) return;
    const target = reviewFocus.current === 'check' ? checkStatusButton.current : saveDecisionButton.current;
    target?.focus();
    reviewFocus.current = null;
  }, [currentReview, pending]);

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

  function openEssay(sessionId: string, responseId: string) {
    setError('');
    startTransition(async () => {
      try {
        const result = await fetchAssessmentResults(sessionId);
        if (!result.success || result.data?.session.id !== sessionId) {
          setError(result.error ?? 'Koreksi esai belum dapat dibuka.');
          return;
        }
        const items = result.data.essayCorrections.filter((item) =>
          item.responseId === responseId && item.status === 'manual_pending');
        if (!items.length) {
          await refresh();
          setMessage('Status koreksi sudah berubah. Periksa kembali baris peserta.');
          return;
        }
        if (items.some((item) => !item.rubric.length)) {
          setError('Ada soal esai tanpa rubrik pada sesi ini. Minta bantuan sebelum memfinalisasi.');
        }
        const supported = items.filter((item) => item.rubric.length > 0);
        if (supported.length) setEssay({ sessionId, items: supported });
      } catch {
        setError('Koreksi esai belum dapat dimuat. Coba lagi.');
      }
    });
  }

  function updateReview(id: string, changes: Partial<Pick<LateReview, 'status' | 'decision' | 'verifiedName' | 'note' | 'message'>>) {
    setReviews((previous) => previous[id] ? { ...previous, [id]: { ...previous[id], ...changes } } : previous);
  }

  function removeReview(id: string) {
    setReviews((previous) => {
      const next = { ...previous };
      delete next[id];
      return next;
    });
    setReviewId(null);
  }

  async function checkLateReview(target: LateReview) {
    const { responseId } = target;
    const result = await fetchRemedialDecisionStatus(target.sessionId, responseId).catch(() => null);
    if (result && !result.success && accessDenied(result.httpStatus)) {
      setDeniedSessions((previous) => new Set(previous).add(target.sessionId));
      denySessionRead();
      reviewFocus.current = 'check';
      return;
    }
    const status = result?.success ? result.data : null;
    const unavailable = (result?.success && !status) || (result && !result.success && result.httpStatus === 404);
    if (result?.success && status) {
      setDeniedSessions((previous) => {
        if (!previous.has(target.sessionId)) return previous;
        const next = new Set(previous);
        next.delete(target.sessionId);
        return next;
      });
    }
    const listStatus = status || unavailable ? await loadSessions() : null;
    if (listStatus === 'denied') {
      reviewFocus.current = 'check';
      return;
    }
    const saved = status?.decision;
    if (saved === 'accepted' || saved === 'rejected') {
      setMessage(saved === 'accepted'
        ? 'Kiriman terlambat tercatat diterima untuk dinilai.'
        : 'Kiriman terlambat tercatat ditolak.');
      reviewOpener.current = null;
      removeReview(responseId);
      return;
    }
    const pendingName = status?.decision === 'pending' ? status.studentName?.trim() : undefined;
    if ((target.status === 'unknown' || target.status === 'ready') && pendingName &&
      canReviewSession(status?.sessionStatus) && listStatus === true) {
      updateReview(responseId, {
        status: 'ready', verifiedName: pendingName,
        message: 'Kiriman masih menunggu tinjauan. Periksa pilihan sebelum menyimpan.',
      });
      reviewFocus.current = 'save';
      return;
    }
    updateReview(responseId, {
      status: target.status === 'ready' ? 'unknown' : target.status,
      verifiedName: undefined,
      message: unavailable
        ? 'Kiriman ini tidak tersedia. Pemeriksaan tetap terbuka untuk peserta lain.'
        : !status ? 'Status belum dapat dibaca. Cek status lagi sebelum menyimpan.'
        : target.status === 'denied' ? 'Izin simpan ditolak. Muat ulang halaman setelah izin dipulihkan.'
        : saved === 'pending' && !pendingName ? 'Nama siswa belum terverifikasi. Cek status sebelum menyimpan.'
        : 'Keputusan belum terkonfirmasi. Cek status lagi.',
    });
    reviewFocus.current = 'check';
  }

  function verifyLateReview() {
    if (!currentReview || !reviewNeedsCheck || reviewFlight.current) return;
    reviewFlight.current = true;
    startTransition(async () => {
      try {
        await checkLateReview(currentReview);
      } finally {
        reviewFlight.current = false;
      }
    });
  }

  function closeLateReview() {
    if (reviewFlight.current || !currentReview) return;
    if (currentReview.status === 'ready' && !reviewNeedsCheck) removeReview(currentReview.responseId);
    else {
      if (currentReview.status === 'ready') updateReview(currentReview.responseId, { status: 'unknown', verifiedName: undefined });
      reviewOpener.current = null;
      setReviewId(null);
    }
  }

  function submitLateReview() {
    const note = currentReview?.note.trim() ?? '';
    if (!currentReview || reviewNeedsCheck || !currentReview.decision || note.length < 3 || reviewFlight.current) return;
    const { sessionId, responseId, decision } = currentReview;
    reviewFlight.current = true;
    ++sessionRequest.current;
    setSessionList((last) => ({ ...last, status: 'unverified' }));
    updateReview(responseId, { status: 'unknown', verifiedName: undefined, message: '' });
    setMessage('');
    startTransition(async () => {
      try {
        const result = await reviewLateAssessmentSubmission(sessionId, responseId, { decision, note });
        if (!result.success) {
          updateReview(responseId, accessDenied(result.httpStatus)
            ? { status: 'denied', message: 'Izin simpan ditolak. Cek status untuk melihat keputusan yang tercatat.' }
            : { message: 'Hasil penyimpanan belum dapat dipastikan. Cek status terlebih dahulu.' });
          reviewFocus.current = 'check';
          return;
        }
        updateReview(responseId, { status: 'confirmed' });
        await checkLateReview({ ...currentReview, status: 'confirmed' });
      } catch {
        updateReview(responseId, { message: 'Hasil penyimpanan belum dapat dipastikan. Cek status terlebih dahulu.' });
        reviewFocus.current = 'check';
      } finally {
        reviewFlight.current = false;
      }
    });
  }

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

      {sessionStatus !== 'denied' && <section className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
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
      </section>}

      <section className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 ref={sessionsHeading} tabIndex={-1} className="font-bold">Daftar remedial</h4>
          <Button type="button" variant="outline" className="min-h-11" disabled={sessionStatus === 'loading' || pending}
            onClick={() => void loadSessions()}>Muat ulang sesi</Button>
        </div>
        {sessionStatus === 'loading' && <p role="status" className="text-sm">Memuat sesi remedial…</p>}
        {sessionStatus === 'unverified' && <p role="status" className="text-sm">
          Status sesi belum terverifikasi. Muat ulang sesi untuk memeriksa data terbaru.
        </p>}
        {sessionStatus === 'denied' && <p role="status" className="text-sm">
          Akses baca daftar remedial ditolak. Muat ulang sesi setelah akses dipulihkan.
        </p>}
        {heldReviews.filter(({ responseId }) => responseId !== reviewId).map(({ sessionId, responseId }, index) => {
          const participant = sessions.find(({ id }) => id === sessionId)?.remedialParticipants
            ?.find((row) => row.responseId === responseId);
          return <div key={responseId} className="flex flex-wrap items-center gap-2">
            {participant && <span className="text-sm">{participant.student.user.fullName}</span>}
            <Button type="button" variant="outline" className="min-h-11" disabled={pending}
              onClick={(event) => {
                reviewOpener.current = event.currentTarget;
                reviewFocus.current = 'check';
                setReviewId(responseId);
              }}>
              Lanjutkan cek status keputusan{heldReviews.length > 1 ? ` ${index + 1}` : ''}
            </Button>
          </div>;
        })}
        {sessions.length === 0 ? (
          sessionStatus === 'verified' && <div className="rounded-xl border border-dashed border-[#dfe9e4] p-5 text-center text-sm text-muted-foreground">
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
                        {participantLabel(participant, session.closedForWork === true)}
                      </div>
                      {participant.status === 'in_progress' && participant.workDeadlineAt && (
                        <div>Tenggat peserta {remedialDateTime.format(new Date(participant.workDeadlineAt))} WIB</div>
                      )}
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {session.closedForWork && participant.status === 'assigned' &&
                        !participant.responseId && !participant.replacementSessionId && (
                        <Button type="button" variant="outline" className="min-h-11"
                          disabled={pending || sessionStatus !== 'verified'}
                          onClick={event => {
                            rescheduleOpener.current = event.currentTarget;
                            setReschedule({ scope, sessionId: session.id, participantId: participant.id,
                              name: participant.student.user.fullName, durationMinutes: session.durationMinutes ?? 30 });
                          }}>
                          Jadwalkan ulang
                        </Button>
                      )}
                      {participant.lateSubmissionStatus === 'pending' && participant.responseId &&
                        canReviewSession(session.status) && !reviews[participant.responseId] && (
                        <Button variant="outline" className="min-h-11"
                          disabled={pending || sessionStatus !== 'verified' || currentReview !== null} onClick={(event) => {
                          reviewOpener.current = event.currentTarget;
                          const responseId = participant.responseId!;
                          setReviews((previous) => ({ ...previous, [responseId]: {
                            scope, sessionId: session.id, responseId, status: 'ready', decision: '', note: '', message: '',
                          } }));
                          setReviewId(responseId);
                        }}>
                          Tinjau kiriman
                        </Button>
                      )}
                      {participant.status === 'submitted' && participant.needsEssay && participant.responseId && (
                        <Button variant="outline" className="min-h-11" disabled={pending || sessionStatus !== 'verified'}
                          onClick={() => openEssay(session.id, participant.responseId!)}>
                          <ClipboardPenLine aria-hidden className="mr-1.5 h-4 w-4" />
                          Koreksi esai
                        </Button>
                      )}
                      {participant.status === 'submitted' && participant.canFinalize && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={pending || sessionStatus !== 'verified'}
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
                          disabled={pending || sessionStatus !== 'verified'}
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
                    disabled={pending || sessionStatus !== 'verified'}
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
                    disabled={pending || sessionStatus !== 'verified'}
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

      {currentReview && (
        <Dialog open onOpenChange={(open) => {
          if (!open) closeLateReview();
        }}>
          <DialogContent className="max-h-[85dvh] w-[calc(100%-2rem)] max-w-md overflow-y-auto"
            closeDisabled={pending}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              const opener = reviewOpener.current;
              (opener?.isConnected ? opener : sessionsHeading.current)?.focus();
            }}
            onInteractOutside={(event) => event.preventDefault()}>
            <DialogTitle>Tinjau kiriman terlambat</DialogTitle>
            <DialogDescription className="break-words">
              {reviewName && <>
                <strong>{reviewName}</strong>
                {reviewParticipant?.lateSubmittedAt && ' · ' + remedialDateTime.format(new Date(reviewParticipant.lateSubmittedAt)) + ' WIB'}.
                {' '}
              </>}
              Konfirmasikan secara lisan, lalu catat alasan keputusan.
            </DialogDescription>
            <form className="space-y-3" onSubmit={(event) => {
              event.preventDefault();
              submitLateReview();
            }}>
              <div>
                <label htmlFor={reviewDecisionId} className="block text-sm font-semibold">Keputusan</label>
                <select id={reviewDecisionId} className="mt-1 min-h-11 w-full rounded-md border bg-background px-2"
                  disabled={pending || reviewNeedsCheck} required value={currentReview.decision}
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    updateReview(currentReview.responseId, { decision: value === 'accept' || value === 'reject' ? value : '' });
                  }}>
                  <option value="">Pilih keputusan</option>
                  <option value="accept">Terima untuk dinilai</option>
                  <option value="reject">Tolak kiriman</option>
                </select>
              </div>
              <label className="block text-sm font-semibold">
                Catatan keputusan
                <textarea className="mt-1 block w-full rounded-md border bg-background p-2"
                  value={currentReview.note} onChange={(event) => updateReview(currentReview.responseId, { note: event.target.value })}
                  rows={3} maxLength={500} disabled={pending || reviewNeedsCheck} required />
              </label>
              {currentReview.message && <p role="status" className="text-sm">{currentReview.message}</p>}
              <div className="flex flex-wrap justify-end gap-2">
                <Button type="button" variant="outline" className="min-h-11" disabled={pending}
                  onClick={closeLateReview}>{reviewNeedsCheck ? 'Tutup' : 'Batal'}</Button>
                {reviewNeedsCheck && <Button ref={checkStatusButton} type="button" className="min-h-11"
                  disabled={pending} onClick={verifyLateReview}>Cek status</Button>}
                <Button ref={saveDecisionButton} type="submit" className="min-h-11"
                  variant={reviewNeedsCheck ? 'outline' : 'default'}
                  disabled={pending || reviewNeedsCheck || !currentReview.decision || currentReview.note.trim().length < 3}>
                  Simpan keputusan
                </Button>
              </div>
            </form>
          </DialogContent>
        </Dialog>
      )}
      {essay && (
        <EssayGradingModal
          sessionId={essay.sessionId}
          questions={essay.items.map(({ questionId, body, rubric }) => ({ questionId, body, rubric }))}
          responses={[{
            responseId: essay.items[0]!.responseId,
            studentName: essay.items[0]!.studentName,
            nis: essay.items[0]!.nis,
            answers: Object.fromEntries(essay.items.map(({ questionId, answer }) => [questionId, answer])),
            documents: Object.fromEntries(essay.items.flatMap(({ questionId, answerDocument }) =>
              answerDocument ? [[questionId, answerDocument]] : [])),
            photoIds: Object.fromEntries(essay.items.flatMap(({ questionId, answerPhotoIds }) =>
              answerPhotoIds ? [[questionId, answerPhotoIds]] : [])),
          }]}
          onClose={() => { setEssay(null); void refresh(); }}
        />
      )}

      {reschedule?.scope === scope && sessionStatus !== 'denied' && <RemedialRescheduleDialog
        target={reschedule} subject={subject} toWibIso={toWibIso}
        onClose={reload => {
          setReschedule(null);
          if (reload) void refresh();
        }}
        onDenied={() => {
          setReschedule(null);
          denySessionRead();
        }}
        onSaved={nextMessage => {
          setReschedule(null);
          setMessage(nextMessage);
          void refresh();
        }}
        returnFocus={() => {
          const opener = rescheduleOpener.current;
          (opener?.isConnected && !opener.disabled ? opener : sessionsHeading.current)?.focus();
        }}
      />}
      {selectedQuestionIds.length === 0 && (
        <div className="flex gap-2 rounded-lg bg-blue-50 px-3 py-2 text-xs font-semibold text-blue-700">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          Pilih soal dari Bank Soal untuk membuat sesi baru atau retry peserta.
        </div>
      )}
    </div>
  );
}
