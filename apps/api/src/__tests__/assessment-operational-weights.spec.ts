import { allocateAssessmentWeights, type AssessmentWeightConfig } from '@smk/types';

const questions = (count: number, type: string) =>
  Array.from({ length: count }, (_, index) => ({ id: type + '-' + index, type }));
const pg = questions(20, 'multiple_choice');
const essays = questions(5, 'essay');
const mixed = [...pg, ...essays];
const automatic = (locked: Record<string, number> = {}) => ({ mode: 'auto' as const, maximum: 100, locked });

function values(rows: typeof mixed, result: ReturnType<typeof allocateAssessmentWeights>) {
  if (!result.ok) throw new Error(result.message);
  return rows.map(({ id }) => result.points[id]);
}

describe('Operasional ujian: pembobotan asesmen', () => {
  it('membagi 100 pada soal PG atau campuran', () => {
    expect(values(pg, allocateAssessmentWeights(pg, automatic()))).toEqual(Array(20).fill(5));
    expect(values(mixed, allocateAssessmentWeights(mixed, automatic()))).toEqual(Array(25).fill(4));
  });

  it('menahan bobot esai dan hanya membagi sisa pada soal lain', () => {
    const locked = Object.fromEntries(essays.map(({ id }) => [id, 5]));
    const result = allocateAssessmentWeights(mixed, automatic(locked));
    expect(values(mixed, result)).toEqual([...Array(20).fill(3.75), ...Array(5).fill(5)]);
  });

  it('membagi porsi jenis dan menjaga skala maksimum paket', () => {
    const result = allocateAssessmentWeights(mixed, { mode: 'groups', maximum: 80, essayPercent: 40, objectivePercent: 60 });
    expect(result).toMatchObject({ ok: true, total: 80, objectiveTotal: 48, essayTotal: 32 });
  });

  it('menetapkan sisa pembulatan menurut urutan', () => {
    const rows = questions(3, 'essay');
    expect(values(rows, allocateAssessmentWeights(rows, automatic()))).toEqual([33.34, 33.33, 33.33]);
    expect(values(rows, allocateAssessmentWeights([...rows].reverse(), automatic()))).toEqual([33.33, 33.33, 33.34]);
  });

  it.each<AssessmentWeightConfig>([
    { mode: 'groups', maximum: 100, essayPercent: 20, objectivePercent: 79 },
    { mode: 'groups', maximum: 100, essayPercent: 100, objectivePercent: 0 },
    { mode: 'auto', maximum: 0.01, locked: {} },
    { mode: 'auto', maximum: 100, locked: { 'essay-0': 100 } },
  ])('menolak pengaturan bobot tidak sah (%j)', (config) => {
    expect(allocateAssessmentWeights(mixed, config).ok).toBe(false);
  });
});

