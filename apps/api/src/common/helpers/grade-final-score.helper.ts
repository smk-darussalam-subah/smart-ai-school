const FINAL_SCORE_WEIGHTS = {
  uh: 0.20,
  praktik: 0.25,
  sikap: 0.15,
  uts: 0.20,
  uas: 0.20,
} as const;

type WeightedGradeType = keyof typeof FINAL_SCORE_WEIGHTS;
// Gradebook adds repeated records in ascending score order before weighting.
const mean = (scores: readonly number[]) =>
  [...scores].sort((a, b) => a - b).reduce((sum, score) => sum + score, 0) / scores.length;

const round = (value: number, digits: number) => {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};

export function averageScores(scores: number[]): number {
  if (scores.length === 0) return 0;
  return round(mean(scores), 2);
}

/** Same normalized formula as web `naOf`: absent components do not count in the denominator. */
export function calculateWeightedFinalScore(byType: ReadonlyMap<string, number[]>): number {
  let weighted = 0;
  let weightTotal = 0;
  // Match Gradebook's component order even if PostgreSQL returns rows in another order.
  for (const type of Object.keys(FINAL_SCORE_WEIGHTS) as WeightedGradeType[]) {
    const scores = byType.get(type);
    if (!scores?.length) continue;
    const weight = FINAL_SCORE_WEIGHTS[type];
    weighted += mean(scores) * weight;
    weightTotal += weight;
  }
  return weightTotal > 0 ? round(weighted / weightTotal, 1) : 0;
}
