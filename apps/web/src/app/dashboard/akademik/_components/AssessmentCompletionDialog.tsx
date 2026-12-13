'use client';

import { useEffect, useRef, useState } from 'react';
import { TriangleAlert } from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { useDialogReturnFocus } from '@/lib/use-dialog-return-focus';
import {
  completeAssessmentSession,
  fetchAssessmentCompletionPreview,
  fetchAssessmentResults,
  fetchAssessmentSession,
  type AssessmentCompletionPreview,
  type CompletionGradebookPreview,
  type AssessmentSessionData,
} from '../actions';
import { assessmentCompletionReadiness } from './assessment-completion-readiness';
import { assessmentCompletionLabel } from './assessment-completion-feedback';

type Readiness = NonNullable<ReturnType<typeof assessmentCompletionReadiness>>;
type Result = NonNullable<Awaited<ReturnType<typeof fetchAssessmentResults>>['data']>;
type CompletionContext = Pick<AssessmentSessionData, 'purpose' | 'type' | 'gradeTarget' | 'gradingSummary'> & {
  status?: AssessmentSessionData['status'];
  title?: AssessmentSessionData['title'];
  examSchedule?: Pick<NonNullable<AssessmentSessionData['examSchedule']>, 'makeupOfSessionId'> | null;
};
function improvementRows(result: Result | undefined) {
  return result?.responses.flatMap(row => row.improvement
    ? [{ id: row.id, name: row.name, score: row.score, ...row.improvement }] : []) ?? [];
}
type Review = Readiness & {
  improvements: ReturnType<typeof improvementRows>;
  impact?: AssessmentCompletionPreview;
  canCorrectEssay: boolean;
};
const scoreLabel = (value: number | null) => value === null ? '—' : value.toLocaleString('id-ID');
type ImpactKind = keyof CompletionGradebookPreview['counts'];
const impactCategories: Record<ImpactKind, { label: string; tone: string }> = {
  new: { label: 'Nilai baru', tone: 'bg-emerald-50 text-emerald-800' },
  updated: { label: 'Akan diperbarui', tone: 'bg-blue-50 text-blue-800' },
  unchanged: { label: 'Nilai tetap', tone: 'bg-[var(--staff-inset,#f1f5f9)]' },
  manual: { label: 'Menunggu koreksi', tone: 'bg-amber-50 text-amber-800' },
  conflict: { label: 'Konflik nilai', tone: 'bg-rose-50 text-rose-800' },
};
const actionFocus = 'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--staff-focus,#0965ab)]';

function impactScores(row: CompletionGradebookPreview['rows'][number]) {
  if (row.kind === 'unchanged') return row.current === null ? null : scoreLabel(row.current);
  const scores = [
    row.current !== null ? `Nilai resmi saat ini: ${scoreLabel(row.current)}` : null,
    row.proposed !== null ? `Hasil sesi ini: ${scoreLabel(row.proposed)}${row.kind === 'conflict' ? ' (tidak disimpan)' : ''}` : null,
  ].filter(Boolean);
  return scores.join(' · ');
}

function GradebookImpact({ preview }: { preview: CompletionGradebookPreview }) {
  return <section aria-label="Dampak pada Gradebook" className="space-y-3 rounded-lg border border-[var(--staff-line,#cbd5e1)] p-3">
    <h3 className="font-bold">Dampak pada Gradebook</h3>
    <dl className="grid grid-cols-2 gap-2 sm:grid-cols-3">
      {(Object.keys(impactCategories) as ImpactKind[]).map(kind => {
        const { label, tone } = impactCategories[kind];
        const count = preview.counts[kind];
        return <div key={kind} className={`flex flex-col justify-between gap-1 rounded-lg px-2.5 py-2 ${count > 0
          ? tone : 'bg-[var(--staff-inset,#f1f5f9)]'}`}>
          <dt className="flex items-start gap-1 text-xs font-semibold leading-tight sm:text-sm">
            {kind === 'conflict' && count > 0 && <TriangleAlert className="h-4 w-4 shrink-0" aria-hidden />}
            {label}
          </dt>
          <dd className="text-lg font-semibold tabular-nums">{count}</dd>
        </div>;
      })}
    </dl>
    {preview.notSubmitted > 0 && <p className="text-sm text-[var(--staff-muted,#475569)]">
      {preview.notSubmitted} siswa belum mengirim. Tidak ada nilai baru untuk siswa tersebut.
    </p>}
    {preview.rows.length > 0 && <details className="border-t border-[var(--staff-line,#cbd5e1)] pt-2">
      <summary className={`min-h-11 cursor-pointer rounded py-2 text-sm font-semibold text-emerald-800 ${actionFocus}`}>Rincian dampak per peserta</summary>
      <ul className="divide-y divide-[var(--staff-line,#cbd5e1)]">
        {preview.rows.map(row => <li key={row.studentId} className="grid gap-1 py-2 text-sm sm:grid-cols-2">
          <strong className="break-words">{row.name}</strong>
          <div className="min-w-0">
            <p className={`mb-1 inline-flex max-w-full items-center gap-1 rounded-full px-2.5 py-1 text-xs font-semibold ${impactCategories[row.kind].tone}`}>
              {row.kind === 'conflict' && <TriangleAlert className="h-3.5 w-3.5 shrink-0" aria-hidden />}
              {impactCategories[row.kind].label}
            </p>
            {(row.current !== null || row.proposed !== null) && <p className="tabular-nums">{impactScores(row)}</p>}
            {row.reason && <p className="text-[var(--staff-muted,#475569)]">{row.reason}</p>}
          </div>
        </li>)}
      </ul>
    </details>}
  </section>;
}

export default function AssessmentCompletionDialog({
  sessionId,
  session,
  onClose,
  onCompleted,
  onGradebook,
  onNoHeldResults,
}: {
  sessionId: string;
  session: CompletionContext | null;
  onClose: () => void;
  onCompleted: (session: AssessmentSessionData, confirmed: boolean, canCorrectEssay?: boolean) => void;
  onGradebook?: () => void;
  onNoHeldResults?: () => void;
}) {
  const returnFocus = useDialogReturnFocus();
  const [readiness, setReadiness] = useState<Review | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [closing, setClosing] = useState(false);
  const [saveUncertain, setSaveUncertain] = useState(false);
  const mounted = useRef(false);
  const flight = useRef(false);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const gradebookButton = useRef<HTMLButtonElement>(null);
  const refreshButton = useRef<HTMLButtonElement>(null);
  const returnAfterRefresh = useRef(false);
  const recovery = session?.status === 'completed';
  const confirmsGradebook =
    session?.purpose !== 'remedial' &&
    (session?.gradeTarget === 'uh' ||
      session?.gradeTarget === 'uts' ||
      session?.gradeTarget === 'uas');

  const readReadiness = async () => {
    const result = await fetchAssessmentResults(sessionId);
    if (!result.success) throw new Error(result.error ?? 'Ringkasan peserta belum dapat dimuat.');
    if (!recovery && result.data?.session.id === sessionId && result.data.session.status === 'completed') {
      const current = await fetchAssessmentSession(sessionId, confirmsGradebook);
      if (
        !current.success ||
        current.data?.id !== sessionId ||
        current.data.status !== 'completed'
      ) {
        throw new Error('Sesi sudah ditutup. Muat ulang untuk melihat hasilnya.');
      }
      if (mounted.current) onCompleted(current.data, false);
      return null;
    }
    const fresh = assessmentCompletionReadiness(result.data, sessionId, recovery ? 'completed' : 'active');
    if (!fresh)
      throw new Error(
        'Kesiapan sesi belum dapat dipastikan. Muat ulang ringkasan sebelum menutup.',
      );
    const preview = confirmsGradebook
      ? await fetchAssessmentCompletionPreview(sessionId, recovery)
      : undefined;
    if (preview && (!preview.success || (!preview.data?.gradebook && preview.data?.recoveryAvailable !== false)))
      throw new Error(preview.error ?? 'Dampak pada Gradebook belum dapat diperiksa.');
    return {
      ...fresh,
      improvements: improvementRows(result.data),
      impact: preview?.data,
      canCorrectEssay: result.data?.essayCorrections.some(item => item.status === 'manual_pending' && item.rubric.length > 0) ?? false,
    };
  };

  const refresh = async () => {
    if (flight.current) return;
    flight.current = true;
    setBusy(true);
    setError(null);
    try {
      const fresh = await readReadiness();
      if (mounted.current && fresh) {
        setReadiness(fresh);
        setSaveUncertain(false);
        if (fresh.impact?.recoveryAvailable === false) onNoHeldResults?.();
      }
    } catch (failure) {
      if (mounted.current) {
        setReadiness(null);
        setError(
          saveUncertain ? 'Belum bisa memeriksa nilai. Coba lagi.' : failure instanceof Error
            ? failure.message
            : 'Ringkasan peserta belum dapat dimuat. Coba lagi.',
        );
      }
    } finally {
      flight.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  useEffect(() => {
    mounted.current = true;
    void refresh();
    return () => {
      mounted.current = false;
    };
  }, [sessionId]);

  const sourceChanged = readiness?.improvements.some(row => row.sourceChanged) ?? false;
  const hasPendingReview = Boolean(session?.examSchedule?.makeupOfSessionId && readiness &&
    (readiness.pendingManual > 0 || readiness.pendingLate > 0));
  const gradebook = readiness?.impact?.gradebook;
  const noHeldResults = recovery && readiness?.impact?.recoveryAvailable === false;
  const savedCount = recovery ? (gradebook?.rows.filter(row => row.kind === 'unchanged' && row.current !== null).length ?? 0) : 0;
  const writableCount = gradebook ? gradebook.counts.new + gradebook.counts.updated : 0;
  const saveOtherParticipants = !session?.examSchedule?.makeupOfSessionId && writableCount > 0;
  const gradeConflicts = Boolean(gradebook?.counts.conflict) && !saveOtherParticipants;
  const blocked = hasPendingReview || sourceChanged || Boolean(readiness?.impact?.blocker) ||
    (confirmsGradebook && (!gradebook || gradeConflicts || (recovery && writableCount === 0)));
  const allHeldResultsSaved = savedCount > 0 && gradebook?.rows.length === savedCount &&
    !readiness?.impact?.blocker;
  const showRefresh = !noHeldResults && !allHeldResultsSaved && (!readiness || blocked);
  const cannotComplete = busy || !readiness || blocked;

  useEffect(() => {
    if (busy || !returnAfterRefresh.current) return;
    returnAfterRefresh.current = false;
    if (!showRefresh) (gradebookButton.current ?? cancelButton.current)?.focus();
  }, [busy, showRefresh]);

  useEffect(() => {
    if (saveUncertain && !busy) refreshButton.current?.focus();
  }, [saveUncertain, busy]);

  function showUnknownSave() {
    setReadiness(null);
    setSaveUncertain(true);
    setError(null);
  }

  const complete = async () => {
    if (flight.current || !readiness || blocked) return;
    flight.current = true;
    setBusy(true);
    setClosing(true);
    setError(null);
    try {
      if (!gradebook) {
        const fresh = await readReadiness();
        if (!mounted.current || !fresh) return;
        if (JSON.stringify(fresh) !== JSON.stringify(readiness)) {
          setReadiness(fresh);
          setError('Status peserta berubah. Periksa ringkasan terbaru, lalu konfirmasikan kembali.');
          return;
        }
      }
      const result = await completeAssessmentSession(sessionId, gradebook?.version);
      if (!mounted.current) return;
      if (!result.success || result.data?.id !== sessionId || result.data.status !== 'completed') {
        if (recovery && (!result.httpStatus || result.httpStatus >= 500)) {
          showUnknownSave();
          return;
        }
        setReadiness(null);
        setError(result.httpStatus === 409 && result.error?.startsWith('Data peserta atau nilai berubah.')
          ? 'Data peserta atau nilai berubah. Muat ulang pratinjau sebelum melanjutkan.'
          : result.error ?? 'Sesi belum dapat diselesaikan. Periksa kembali lalu coba lagi.');
        return;
      }
      onCompleted(result.data, true, readiness.canCorrectEssay);
    } catch (failure) {
      if (mounted.current) {
        if (recovery) {
          showUnknownSave();
          return;
        }
        setReadiness(null);
        setError(
          failure instanceof Error
            ? failure.message
            : 'Permintaan belum berhasil. Periksa status sesi sebelum mencoba lagi.',
        );
      }
    } finally {
      flight.current = false;
      if (mounted.current) {
        setBusy(false);
        setClosing(false);
      }
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !closing) onClose();
      }}
    >
      <DialogContent
        {...returnFocus}
        className="z-[90] flex max-h-[calc(100dvh-1.5rem)] w-[calc(100%-1.5rem)] max-w-xl flex-col gap-0 overflow-hidden rounded-xl bg-white p-0 text-slate-950 dark:bg-slate-950 dark:text-slate-100"
        closeDisabled={closing}
        onEscapeKeyDown={(event) => {
          if (closing) event.preventDefault();
        }}
        onInteractOutside={(event) => event.preventDefault()}
        onOpenAutoFocus={(event) => {
          returnFocus.onOpenAutoFocus();
          event.preventDefault();
          cancelButton.current?.focus();
        }}
      >
        <header className="shrink-0 space-y-2 border-b border-[var(--staff-line,#cbd5e1)] px-4 pb-3 pt-4 pr-14 sm:px-5 sm:pr-14">
          <DialogTitle className="leading-tight">{recovery ? 'Periksa hasil tertahan' : confirmsGradebook ? 'Tinjau sebelum finalisasi' : 'Tutup sesi asesmen?'}</DialogTitle>
          {session?.title && <p className="break-words text-sm font-semibold">{session.title}</p>}
          {confirmsGradebook && <p className="text-sm text-[var(--staff-muted,#475569)]">Kolom {session?.gradeTarget?.toUpperCase()} di Gradebook</p>}
          <DialogDescription className="text-sm leading-relaxed text-slate-600 dark:text-slate-300">
            {recovery
              ? 'Periksa hasil sesi yang belum masuk Rekap Nilai.'
              : 'Setelah ditutup, siswa tidak dapat mulai atau melanjutkan pengerjaan biasa. Kiriman terlambat memerlukan keputusan Guru.'}
          </DialogDescription>
        </header>
        <div role="region" aria-label="Ringkasan dan rincian finalisasi" tabIndex={0}
          className="min-h-0 space-y-3 overflow-y-auto overscroll-contain px-4 py-3 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--staff-focus,#0965ab)] sm:px-5">
          {busy && !readiness && (
            <p role="status" className="text-sm text-slate-600">
              Memeriksa status peserta…
            </p>
          )}
          {error && <p role="alert" className="rounded-lg bg-amber-50 p-3 text-sm text-amber-800">{error}</p>}
          {saveUncertain && <div role="status" className="space-y-1 rounded-lg bg-amber-50 p-3 text-sm text-amber-900">
            <p className="font-semibold">Status simpan belum diketahui</p>
            <p>Periksa Rekap sebelum mencoba menyimpan lagi.</p>
          </div>}
          {savedCount > 0 && <p role="status" className="rounded-lg bg-emerald-50 p-3 text-sm font-semibold text-emerald-900">
            {savedCount} hasil sudah masuk Rekap
          </p>}
          {noHeldResults && <p role="status" className="rounded-lg bg-[var(--staff-inset,#f1f5f9)] p-3 text-sm font-semibold">
            Tidak ada hasil tertahan
          </p>}
          {gradeConflicts && <div role="alert" className="flex items-start gap-2 rounded-lg bg-rose-50 p-3 text-sm text-rose-800">
            <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
            <div>
              <p className="font-semibold">Finalisasi ditahan. Belum ada nilai yang disimpan dari tindakan ini.</p>
              <p className="mt-1">Periksa alasan pada rincian per peserta sebelum mencoba lagi.</p>
            </div>
          </div>}
          {sourceChanged && <p className="rounded-lg bg-amber-50 p-3 text-sm text-amber-800">
            Nilai asal berubah. Cocokkan nilainya di Gradebook sebelum menutup sesi.
          </p>}
          {readiness?.impact?.blocker && <p className="rounded-lg bg-amber-50 p-3 text-sm text-amber-800">
            {readiness.impact.blocker}
          </p>}
          {hasPendingReview && <p className="rounded-lg bg-amber-50 p-3 text-sm text-amber-800">
            Selesaikan koreksi esai dan tinjau kiriman terlambat sebelum finalisasi tindak lanjut.
          </p>}
          {gradebook && <GradebookImpact preview={gradebook} />}
          {recovery && gradebook && !savedCount && writableCount === 0 && !gradeConflicts && (
            <p role="status" className="text-sm">Tidak ada hasil tertahan yang siap disimpan.</p>
          )}
          {readiness && !recovery && (
            <section aria-label="Status peserta" className="space-y-2 rounded-lg bg-[var(--staff-inset,#f1f5f9)] p-3">
            <h3 className="font-semibold">Status peserta</h3>
            <dl className="grid grid-cols-2 gap-x-3 gap-y-2 text-sm text-slate-700 dark:text-slate-200">
              {[
                [session?.examSchedule?.makeupOfSessionId ? 'Peserta terjadwal' : 'Jumlah peserta', readiness.total],
                ['Sudah mengirim', readiness.submitted],
                ['Perkiraan belum mulai', readiness.notStarted],
                ['Sedang mengerjakan', readiness.inProgress],
                ['Menunggu koreksi', readiness.pendingManual],
                ['Kiriman terlambat perlu ditinjau', readiness.pendingLate],
                ...(readiness.rejectedLate
                  ? [['Kiriman terlambat ditolak', readiness.rejectedLate]]
                  : []),
              ].map(([title, value]) => (
                <div key={title}>
                  <dt>{title}</dt>
                  <dd className="mt-1 font-semibold text-slate-950 dark:text-slate-100">{value}</dd>
                </div>
              ))}
            </dl>
          </section>
          )}
          {Boolean(readiness?.improvements.length) && <section aria-label="Tinjau hasil perbaikan" className="space-y-2 rounded-lg border border-[var(--staff-line,#cbd5e1)] p-3">
            <h3 className="font-bold">Perkiraan nilai resmi</h3>
            <p className="text-sm text-[var(--staff-muted)]">Periksa nilai awal, hasil perbaikan dan KKTP. Nilai resmi dicatat setelah finalisasi berhasil.</p>
            <ul className="divide-y divide-[var(--staff-line,#cbd5e1)]">
              {readiness?.improvements.map(row => <li className="space-y-1 py-2 text-sm" key={row.id}>
                <strong>{row.name}</strong>
                <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  {([
                    ['Nilai awal', row.original], ['Perbaikan', row.score], ['KKTP', row.threshold], ['Perkiraan resmi', row.projected],
                  ] as const).map(([label, value]) =>
                    <div key={label}><dt className="text-slate-600 dark:text-slate-300">{label}</dt>
                      <dd className="font-bold tabular-nums">{scoreLabel(value)}</dd></div>)}
                </dl>
              </li>)}
            </ul>
          </section>}
          {(!recovery || writableCount > 0) && <p className="text-sm text-slate-600 dark:text-slate-300">
            {session?.purpose === 'remedial'
              ? 'Setelah sesi selesai, tinjau hasil peserta untuk menetapkan nilai remedial.'
              : confirmsGradebook
                ? `Nilai final yang siap akan disimpan sebagai ${session?.gradeTarget?.toUpperCase()} di Gradebook.`
                : 'Setelah sesi selesai, hasil tersedia di tab Analisis.'}{' '}
            Koreksi dan keputusan yang tertunda tetap perlu dituntaskan.
          </p>}
        </div>
        <footer className="grid shrink-0 grid-cols-2 gap-2 border-t border-[var(--staff-line,#cbd5e1)] px-4 py-3 sm:flex sm:flex-wrap sm:justify-end sm:px-5">
          <button
            ref={cancelButton}
            type="button"
            disabled={closing}
            onClick={onClose}
            className={`min-h-11 rounded-lg border border-slate-300 px-3 py-2 text-sm font-semibold text-slate-700 disabled:opacity-50 dark:text-slate-100 ${actionFocus}`}
          >
            Kembali ke sesi
          </button>
          {showRefresh && (
            <button
              ref={refreshButton}
              type="button"
              disabled={busy}
              onClick={() => { returnAfterRefresh.current = true; void refresh(); }}
              className={`min-h-11 rounded-lg border border-[var(--staff-line,#cbd5e1)] px-3 py-2 text-sm font-semibold text-emerald-800 disabled:opacity-50 ${actionFocus}`}
            >
              {saveUncertain ? 'Cek nilai di Rekap' : confirmsGradebook ? 'Muat ulang pratinjau' : 'Muat ulang ringkasan'}
            </button>
          )}
          {onGradebook && (noHeldResults || savedCount > 0) && <button
            ref={gradebookButton}
            type="button"
            onClick={onGradebook}
            className={`min-h-11 rounded-lg px-3 py-2 text-sm font-semibold ${actionFocus} ${writableCount > 0
              ? 'border border-[var(--staff-line,#cbd5e1)]' : 'bg-emerald-700 text-white hover:bg-emerald-800'}`}
          >
            Buka Rekap Nilai
          </button>}
          {(!recovery || (writableCount > 0 && !saveUncertain)) && <button
            type="button"
            disabled={cannotComplete}
            onClick={() => void complete()}
            className={`min-h-11 rounded-lg px-3 py-2 text-sm font-semibold ${actionFocus} ${showRefresh ? 'col-span-2' : ''} ${cannotComplete
              ? 'bg-[var(--staff-inset,#f1f5f9)] text-[var(--staff-muted,#475569)]'
              : 'bg-emerald-700 text-white hover:bg-emerald-800'}`}
          >
            {closing ? 'Memproses…' : recovery
              ? writableCount > 0 ? `Simpan ${writableCount} hasil tertahan` : 'Simpan hasil tertahan'
              : confirmsGradebook && writableCount > 0
              ? `Tutup ujian dan simpan ${writableCount} hasil ${session?.gradeTarget?.toUpperCase() ?? 'asesmen'}`
              : assessmentCompletionLabel(session)}
          </button>}
        </footer>
      </DialogContent>
    </Dialog>
  );
}
