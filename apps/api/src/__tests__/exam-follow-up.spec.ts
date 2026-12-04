import { followUpKind } from '../assessment/exam-follow-up';

describe('Triage ujian asal', () => {
  const initial = { completed: true, attendance: null, submitted: false, started: false, late: null,
    hasIncident: false, grade: null, threshold: 75, pendingEssay: false };
  it.each([
    [{ attendance: 'izin' }, 'absence'],
    [{ attendance: 'sakit', started: true }, 'verify'],
    [{ attendance: 'hadir' }, 'verify'],
    [{}, 'verify'],
    [{ completed: false, attendance: 'alpha' }, null],
    [{ submitted: true, attendance: 'sakit' }, 'review'],
    [{ submitted: true, pendingEssay: true }, 'essay'],
    [{ late: 'pending', hasIncident: true }, 'late'],
    [{ late: 'rejected' }, 'incident'],
    [{ hasIncident: true, submitted: true }, 'incident'],
    [{ grade: 0, submitted: true }, 'remedial'],
    [{ grade: 75, submitted: true }, null],
    [{ grade: 70, threshold: null }, null],
  ] as const)('membedakan %j sebagai %s', (changes, expected) => {
    expect(followUpKind({ ...initial, ...changes })).toBe(expected);
  });
});
