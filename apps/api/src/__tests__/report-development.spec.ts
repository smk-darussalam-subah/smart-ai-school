import { parentChoices, readTestimonialAttribution, reflectionSaveSchema, reflectionSections, studentWriting, validateReflection } from '../report-cards/report-reflection-contract';
import { calculateSkillPassport, skillCompetencies } from '../report-cards/report-skill-passport';

describe('kontrak Refleksi Rapor', () => {
  const choices = reflectionSections.flatMap(group => group.questions);
  const complete = Object.fromEntries([
    ...choices.map(q => [q.id, 'A']), ...studentWriting.map(q => [q.id, 'Jawaban sintetis']),
  ]);
  it('memuat 50 butir asli dan 3 jawaban ketikan', () => {
    expect(new Set(choices.map(q => q.id)).size).toBe(50);
    expect(choices.filter(q => q.kind === 'frequency')).toHaveLength(40);
    const result = validateReflection('student', complete);
    expect(Object.keys(result.payload)).toHaveLength(53);
    expect(result.missing).toEqual([]);
    expect(result.invalid).toEqual([]);
  });
  it('menolak kode lewati, butir asing dan ketikan yang hanya berisi spasi', () => {
    const result = validateReflection('student', { ...complete, '1': 'L', '53': '  ', '54': 'A' });
    expect(result.invalid).toEqual(['1', '54']);
    expect(result.missing).toEqual(['1', '53']);
  });
  it('mengizinkan kolom kesan dan saran kosong untuk orang tua', () => {
    const answers = Object.fromEntries(parentChoices.map(q => [q.id, 'skip']));
    expect(validateReflection('parent', answers)).toEqual({ payload: answers, invalid: [], missing: [] });
  });
  it('memvalidasi 53 jawaban ditambah rating dan kesan pilihan siswa', () => {
    const answers = { ...complete, rating: '2', feedback: ' Perlu lebih banyak waktu praktik. ' };
    expect(reflectionSaveSchema.safeParse({ answers, revision: 1, submit: true }).success).toBe(true);
    expect(validateReflection('student', answers)).toEqual({
      payload: { ...complete, rating: '2', feedback: 'Perlu lebih banyak waktu praktik.' },
      invalid: [],
      missing: [],
    });
    expect(validateReflection('student', { ...complete, feedback: '  ' }).payload).toEqual(complete);
    expect(validateReflection('student', { rating: '5', feedback: 'Bagus' }).missing).toHaveLength(53);
  });
  it.each(['0', '6', '2.5', '05', ''])('menolak rating %p di kedua peran', rating => {
    for (const kind of ['student', 'parent'] as const) {
      expect(validateReflection(kind, { rating }).invalid).toEqual(['rating']);
    }
  });
  it('hanya mempertahankan izin publik untuk ulasan wali dengan teks dan 4–5 bintang', () => {
    const parent = Object.fromEntries(parentChoices.map(q => [q.id, 'skip']));
    const consent = { ...parent, homepageConsent: 'yes', feedback: 'Masukan sintetis.' };
    for (const rating of ['4', '5']) {
      expect(validateReflection('parent', { ...consent, rating }).payload.homepageConsent).toBe('yes');
    }
    for (const rating of ['1', '2', '3']) {
      expect(validateReflection('parent', { ...consent, rating }).payload).toEqual({
        ...parent, rating, feedback: consent.feedback,
      });
    }
    expect(validateReflection('parent', { ...consent, feedback: ' ', rating: '4' }).payload).toEqual({ ...parent, rating: '4' });
    expect(validateReflection('student', { ...complete, homepageConsent: 'yes', rating: '5' }).invalid)
      .toEqual(['homepageConsent']);
  });
  it('membatasi atribusi pada panggilan dan kelas yang disetujui secara khusus', () => {
    const answers = { homepageConsent: 'named', homepageNickname: 'Rani', homepageClass: 'XI TKJ 1',
      rating: '5', feedback: 'Masukan sintetis', message: 'Pesan privat' };
    const named = validateReflection('parent', answers);
    expect(named.invalid).toEqual([]);
    expect(readTestimonialAttribution(named.payload)).toEqual({ nickname: 'Rani', className: 'XI TKJ 1' });
    for (const unapproved of [{ homepageConsent: 'yes' }, { rating: '3' }, { feedback: '' }]) {
      const result = validateReflection('parent', { ...answers, ...unapproved });
      expect(readTestimonialAttribution(result.payload)).toBeNull();
      expect(result.payload.homepageNickname).toBeUndefined();
      expect(result.payload.homepageClass).toBeUndefined();
    }
    expect(validateReflection('student', answers).invalid).toEqual(expect.arrayContaining([
      'homepageConsent', 'homepageNickname', 'homepageClass',
    ]));
    expect(validateReflection('parent', { ...answers, homepageNickname: 'Rani Rahma' }).invalid).toContain('homepageNickname');
    expect(readTestimonialAttribution({ ...answers, homepageNickname: '0812000000' })).toBeNull();
  });
});

describe('pembobotan Paspor Keahlian', () => {
  const sessionId = '9c0222f5-20ee-41c2-bc85-8a750c652222';
  const definitions = skillCompetencies.parse([{ key: 'audit', label: 'Kompetensi sintetis', items: [
    { key: 'work-1', label: 'Rubrik kerja', component: 'work' },
    { key: 'practice-1', label: 'Rubrik praktik', component: 'practice' },
    { key: 'theory-1', label: 'Uji teori efektif', component: 'theory', sessionId },
  ] }]);
  const data = new Map([
    ['work-1', { score: 17, maximum: 20, source: 'rubrik', revision: 'v1' }],
    ['practice-1', { score: 18, maximum: 20, source: 'rubrik', revision: 'v1' }],
    [sessionId, { score: 80, maximum: 100, source: sessionId, revision: 'v1' }],
  ]);
  it.each([['TKJ', 86], ['TO', 87], ['AKL', 85]] as const)('%s menghasilkan %d', (profile, score) => {
    expect(calculateSkillPassport(profile, definitions, data)[0]?.score).toBe(score);
  });
  it('membedakan nilai teori nol dari bukti teori yang belum ada', () => {
    const missing = new Map(data);
    missing.delete(sessionId);
    expect(calculateSkillPassport('TKJ', definitions, missing)[0]?.score).toBeNull();
    missing.set(sessionId, { ...data.get(sessionId)!, score: 0 });
    expect(calculateSkillPassport('TKJ', definitions, missing)[0]?.score).toBe(62);
  });
});
