import type { AssessmentSessionData } from '../actions';

type Completion = Pick<
  AssessmentSessionData,
  'purpose' | 'type' | 'gradeTarget' | 'gradingSummary'
>;
export type AssessmentGradeColumn = 'uh' | 'uts' | 'uas';

export function assessmentCompletionLabel(session: Completion | null): string {
  return session?.purpose === 'remedial' ||
    session?.type === 'diagnostik' ||
    session?.gradeTarget === null
    ? 'Selesaikan sesi'
    : 'Tutup sesi dan simpan nilai';
}

/** Use the acknowledged summary, including unchanged grades and pending manual scores. */
export function assessmentCompletionOutcome(session: Completion) {
  if (session.purpose === 'remedial') return {
    title: 'Sesi remedial ditutup',
    description: 'Tinjau hasil peserta untuk menetapkan nilai remedial.',
  };
  const summary = session.gradingSummary;
  const target = summary?.gradeTarget;
  const separate = session.type === 'diagnostik' || session.gradeTarget === null;
  const column: AssessmentGradeColumn | undefined = !separate && summary && summary.gradedCount > 0 &&
    (target === 'uh' || target === 'uts' || target === 'uas') && target === session.gradeTarget ? target : undefined;
  const pending = summary?.pendingManualCount ?? 0;
  return {
    title: session.type === 'sumatif' ? 'Sesi ujian ditutup' : 'Asesmen selesai',
    description: column && summary ? `${summary.gradedCount} peserta memiliki nilai ${column.toUpperCase()} di Gradebook.`
      : separate ? 'Hasil asesmen tersedia di luar Gradebook.'
        : summary?.gradedCount === 0 ? 'Belum ada nilai resmi dari sesi ini di Gradebook.'
          : 'Sesi telah ditutup. Lihat hasil peserta untuk mengetahui status nilai.',
    detail: pending > 0 ? `${pending} jawaban menunggu koreksi.` : undefined,
    pending,
    column,
  };
}
