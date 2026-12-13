import {
  assessmentCompletionLabel,
  assessmentCompletionOutcome,
} from '../app/dashboard/akademik/_components/assessment-completion-feedback';

describe('assessment completion feedback follows the authoritative grade outcome', () => {
  const base = { type: 'formatif', gradeTarget: 'uh' };
  const summary = { gradedCount: 0, pendingManualCount: 0, skippedCount: 0, gradeTarget: 'uh' };

  it('does not claim a sync for unanswered or pending-only sessions', () => {
    expect(assessmentCompletionOutcome({ ...base, gradingSummary: summary })).toMatchObject({
      description: 'Belum ada nilai resmi dari sesi ini di Gradebook.', column: undefined,
    });
    expect(assessmentCompletionOutcome({
      ...base, gradingSummary: { ...summary, pendingManualCount: 1 },
    })).toMatchObject({ detail: '1 jawaban menunggu koreksi.', pending: 1, column: undefined });
  });
  it('reports participants with an official grade separately from pending corrections', () => {
    expect(assessmentCompletionOutcome({
      ...base, gradingSummary: { ...summary, gradedCount: 3, pendingManualCount: 2 },
    })).toMatchObject({ description: '3 peserta memiliki nilai UH di Gradebook.',
      detail: '2 jawaban menunggu koreksi.', column: 'uh' });
  });

  it('reports held results and identifies recovery without claiming the session was closed again', () => {
    expect(assessmentCompletionOutcome({
      ...base, gradingSummary: { ...summary, gradedCount: 1, heldCount: 1 },
    })).toMatchObject({ detail: expect.stringContaining('1 hasil tertahan') });
    expect(assessmentCompletionOutcome({
      ...base, gradingSummary: { ...summary, gradedCount: 1, recovered: true },
    })).toMatchObject({ title: 'Hasil tertahan tersimpan', column: 'uh' });
  });
  it('does not promise a Grade for diagnostic, untargeted or remedial completion', () => {
    for (const session of [
      { type: 'diagnostik', gradeTarget: null },
      { ...base, gradeTarget: null, gradingSummary: { ...summary, gradeTarget: null } },
    ]) {
      expect(assessmentCompletionOutcome(session)).toMatchObject({
        description: 'Hasil asesmen tersedia di luar Gradebook.', column: undefined,
      });
    }
    expect(assessmentCompletionOutcome({ ...base, purpose: 'remedial' })).toMatchObject({
      title: 'Sesi remedial ditutup', description: 'Tinjau hasil peserta untuk menetapkan nilai remedial.',
    });
  });
  it('uses honest fallback copy when an older API omits the summary', () => {
    expect(assessmentCompletionOutcome(base)).toMatchObject({
      description: 'Sesi telah ditutup. Lihat hasil peserta untuk mengetahui status nilai.', column: undefined,
    });
    expect(assessmentCompletionOutcome({ ...base, gradingSummary: {
      ...summary, gradeTarget: 'uts', gradedCount: 1,
    } }).column).toBeUndefined();
  });
  it('keeps completion action labels consistent with the session target', () => {
    expect(assessmentCompletionLabel(base)).toBe('Tutup sesi dan simpan nilai');
    for (const session of [
      { type: 'diagnostik' },
      { type: 'formatif', gradeTarget: null },
      { type: 'formatif', purpose: 'remedial' as const },
    ]) {
      expect(assessmentCompletionLabel(session)).toBe('Selesaikan sesi');
    }
  });
});
