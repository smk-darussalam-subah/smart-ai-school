import { buildReportSuggestion, capaianBand, capaianDistribution, capaianMean } from '@/lib/teacher-capaian';
import { academicPeriodQuery, academicWorkflowPresentation, resolveAcademicWorkflowView } from '@/lib/academic-workflow-deep-link';

describe('Capaian Guru Mapel', () => {
  it('keeps a valid zero and excludes missing grades from the mean', () => {
    expect(capaianMean([null, 0, 80])).toEqual({ score: 40, count: 2 });
    expect(capaianMean([null, null])).toEqual({ score: null, count: 0 });
    expect(capaianMean([84, 88, 86, 72, 90.5, 78, 86])).toEqual({ score: 83.5, count: 7 });
  });

  it('keeps equal counts equally wide, including missing grades', () => {
    const series = capaianDistribution([90, 80, 0, null, 75, 100, 82]);
    expect(series.map(item => item.count)).toEqual([2, 2, 1, 1, 1]);
    expect(series.map(item => Number(item.percent?.toFixed(1)))).toEqual([28.6, 28.6, 14.3, 14.3, 14.3]);
    expect(series.reduce((sum, item) => sum + (item.percent ?? 0), 0)).toBeCloseTo(100);
    expect(capaianDistribution([]).every(item => item.percent === null)).toBe(true);
    expect(capaianDistribution([null])[4]).toMatchObject({ count: 1, percent: 100 });
  });

  it.each([[0, 3], [69.9, 3], [70, 2], [79.9, 2], [80, 1], [89.9, 1], [90, 0], [null, 4]] as const)(
    'maps %s to the agreed predicate', (score, band) => expect(capaianBand(score)).toBe(band),
  );

  it('generates a score-only statement without asserting mastery', () => {
    expect(buildReportSuggestion('Matematika', 80, [])).toBe(
      'Hasil belajar pada Matematika tergolong baik, dengan nilai akhir 80.',
    );
    expect(buildReportSuggestion('Matematika', 0, [])).toBe(
      'Nilai akhir Matematika adalah 0. Masih perlu penguatan pada pelajaran ini.',
    );
  });

  it('labels objectives as references and includes only available observation values', () => {
    expect(buildReportSuggestion('Jaringan', 80, ['Menguji konektivitas', 'Mengatur alamat IP'], [
      { type: 'praktik', score: 84, count: 2 }, { type: 'uas', score: 75, count: 1 },
    ])).toContain('Nilai praktik yang tercatat adalah 84. Tujuan belajar yang dirujuk mencakup “Menguji konektivitas” dan “Mengatur alamat IP”.');
    const suggestion = buildReportSuggestion('Jaringan', 80, Array.from({ length: 20 }, (_, i) => `${i} ${'a'.repeat(10_000)}`));
    expect(suggestion.length).toBeLessThan(1000);
    expect(suggestion).toContain('antara lain');
  });

  it('can reopen Capaian in a different academic period with teacher scope', () => {
    const view = resolveAcademicWorkflowView('capaian', 'teacher');
    expect(academicWorkflowPresentation(view).teacherScreen).toBe('capaian');
    expect(resolveAcademicWorkflowView('capaian', 'student')).toBeNull();
    expect(academicPeriodQuery('view=capaian&sessionId=old', '2026/2027', 2).toString()).toBe(
      'view=capaian&academicYear=2026%2F2027&semester=2',
    );
  });
});
