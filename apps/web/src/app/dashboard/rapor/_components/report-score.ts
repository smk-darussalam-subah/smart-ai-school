const units = ['nol', 'satu', 'dua', 'tiga', 'empat', 'lima', 'enam', 'tujuh', 'delapan', 'sembilan'];

function spellInteger(value: number): string {
  if (value < 10) return units[value]!;
  if (value === 10) return 'sepuluh';
  if (value === 11) return 'sebelas';
  if (value < 20) return units[value - 10] + ' belas';
  if (value === 100) return 'seratus';
  const remainder = value % 10;
  return units[Math.floor(value / 10)] + ' puluh' + (remainder ? ' ' + units[remainder] : '');
}

const display = new Intl.NumberFormat('id-ID', { minimumFractionDigits: 1, maximumFractionDigits: 1 });

export function reportAverage(scores: readonly number[]) {
  if (!scores.length || scores.some(score => !Number.isFinite(score) || score < 0 || score > 100)) return null;
  const average = scores.reduce((sum, score) => sum + score, 0) / scores.length;
  const tenths = Math.round((average + Number.EPSILON * 100) * 10);
  const score = tenths / 10;
  const words = spellInteger(Math.floor(score)) + ' koma ' + units[tenths % 10];
  return {
    display: display.format(score),
    words: words.replace(/\b\p{L}/gu, start => start.toLocaleUpperCase('id-ID')),
    category: tenths >= 900 ? 'Sangat Baik' : tenths >= 800 ? 'Baik' : tenths >= 700 ? 'Cukup' : 'Perlu Penguatan',
  };
}
