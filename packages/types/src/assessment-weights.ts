export type AssessmentWeightConfig = {
  maximum: number;
} & (
  { mode: 'auto'; locked: Record<string, number> } |
  { mode: 'groups'; essayPercent: number; objectivePercent: number }
);

export type WeightedQuestion = { id: string; type: string };

const units = (value: number) => Math.round(value * 100);
const hasPrecision = (value: number) =>
  Number.isFinite(value) && Math.abs(value * 100 - units(value)) < 1e-7;

export function allocateAssessmentWeights(questions: readonly WeightedQuestion[], config: AssessmentWeightConfig) {
  const error = (message: string) => ({ ok: false as const, message });
  if (!questions.length) return error('Pilih minimal satu soal.');
  const ids = new Set(questions.map(question => question.id));
  if (ids.size !== questions.length) return error('Soal tidak boleh duplikat.');
  if (!hasPrecision(config.maximum) || config.maximum < 1 || config.maximum > 1000)
    return error('Nilai maksimum harus 1–1.000 dengan paling banyak dua desimal.');
  const maximum = units(config.maximum);
  const result = new Map<string, number>();
  function distribute(rows: readonly WeightedQuestion[], total: number) {
    if (!rows.length) return total === 0;
    if (total < rows.length) return false;
    const remainder = total % rows.length;
    rows.forEach((question, index) => result.set(question.id, Math.floor(total / rows.length) + Number(index < remainder)));
    return true;
  }
  const essays = questions.filter(question => question.type === 'essay');
  const objective = questions.filter(question => question.type !== 'essay');
  if (config.mode === 'groups') {
    const percentages = [config.essayPercent, config.objectivePercent];
    if (percentages.some(value => !hasPrecision(value) || value < 0 || value > 100) ||
        units(config.essayPercent) + units(config.objectivePercent) !== 10_000)
      return error('Jumlah persentase kedua jenis harus tepat 100%.');
    if ((!essays.length && config.essayPercent > 0) || (!objective.length && config.objectivePercent > 0))
      return error('Jenis tanpa soal harus mendapat porsi 0%.');
    const essayTotal = Math.round(maximum * units(config.essayPercent) / 10_000);
    if (!distribute(essays, essayTotal) || !distribute(objective, maximum - essayTotal))
      return error('Setiap soal perlu mendapat minimal 0,01 poin.');
  } else {
    for (const [id, value] of Object.entries(config.locked)) {
      if (!ids.has(id) || !hasPrecision(value) || value < 0.01 || value > 100)
        return error('Isi bobot kunci yang sah untuk soal terpilih.');
      result.set(id, units(value));
    }
    const locked = Array.from(result.values()).reduce((sum, value) => sum + value, 0);
    if (!distribute(questions.filter(question => !result.has(question.id)), maximum - locked))
      return error('Bobot terkunci tidak menyisakan pembagian yang sah untuk semua soal.');
  }
  if ([...result.values()].some(value => value > 10_000)) return error('Bobot satu soal tidak boleh melebihi 100 poin.');
  const essayTotal = essays.reduce((sum, question) => sum + (result.get(question.id) ?? 0), 0);
  const points = Object.fromEntries(questions.map(({ id }) => [id, (result.get(id) ?? 0) / 100]));
  return { ok: true as const, points, total: maximum / 100, essayTotal: essayTotal / 100,
    objectiveTotal: (maximum - essayTotal) / 100 };
}

