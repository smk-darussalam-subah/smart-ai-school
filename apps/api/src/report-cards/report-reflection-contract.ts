import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import questions from './reflection-questions.json';

export const REFLECTION_VERSION = '2026-v1';
export const reflectionKinds = ['student', 'parent'] as const;
export type ReflectionKind = typeof reflectionKinds[number];
export const supportThemes = {
  study: 'Rencana belajar',
  practice: 'Latihan atau bimbingan',
  confidence: 'Kepercayaan diri',
  accessibility: 'Akses belajar',
  family: 'Pendampingan keluarga',
  other: 'Dukungan lain',
} as const;
export const supportThemeSchema = z.object({
  themes: z.array(z.enum(['study', 'practice', 'confidence', 'accessibility', 'family', 'other'])).max(6)
    .refine(themes => new Set(themes).size === themes.length),
}).strict();

const frequency = [
  { value: 'A', label: 'Hampir tidak pernah' },
  { value: 'B', label: 'Kadang-kadang' },
  { value: 'C', label: 'Sering' },
  { value: 'D', label: 'Hampir selalu' },
  { value: 'X', label: 'Belum mendapat kesempatan' },
];

export const reflectionSections = questions.map(({ label, questions }) => ({
  label,
  questions: questions.map(item => ({
    id: String(item.id),
    text: item.text,
    kind: item.kind,
    choices: item.kind === 'frequency' ? frequency :
      item.options.map((label, index) => ({ label, value: 'ABCD'[index] }))
        .concat({ value: 'X', label: 'Tidak dapat membayangkan' }),
  })),
}));

export const studentWriting = [
  { id: '51', text: 'Hal apa dari dirimu yang paling ingin kamu hargai semester ini?' },
  { id: '52', text: 'Hal apa yang ingin kamu latih pelan-pelan semester depan?' },
  { id: '53', text: 'Dukungan apa yang akan membuat langkah berikutnya terasa lebih mudah?' },
];

export const parentChoices = [
  {
    id: 'pride',
    text: 'Hal kecil apa yang paling membuat Anda bangga pada anak Anda semester ini?',
    options: ['Lebih berani mencoba', 'Lebih mandiri', 'Lebih bertanggung jawab',
      'Lebih peduli pada orang lain', 'Hal lain', 'Belum sempat mengamati'],
  },
  {
    id: 'support',
    text: 'Jika ada satu hal yang ingin Anda bantu semester depan, apa yang paling berarti bagi anak Anda?',
    options: ['Mengatur waktu belajar', 'Lebih percaya diri', 'Memahami pelajaran atau praktik',
      'Berkomunikasi dan bekerja sama', 'Menyiapkan PKL atau rencana setelah lulus', 'Belum tahu', 'Hal lain'],
  },
  {
    id: 'schoolSupport',
    text: 'Dukungan apa dari sekolah yang paling membantu Anda mendampingi anak?',
    options: ['Kabar perkembangan yang lebih jelas', 'Saran sederhana untuk mendampingi dari rumah',
      'Kesempatan berbicara dengan Wali Kelas atau BK', 'Informasi PKL dan karier',
      'Dukungan yang ada sudah cukup', 'Belum tahu', 'Hal lain'],
  },
].map(({ options, ...q }) => ({
  ...q,
  choices: options.map((label, index) => ({ label, value: String(index + 1) }))
    .concat({ label: 'Lewati pertanyaan ini', value: 'skip' }),
}));

export const parentWriting = [
  { id: 'message', text: 'Kesan dan pesan',
    help: 'Momen apa yang ingin Anda ingat, atau pesan apa yang ingin Anda sampaikan untuk anak Anda atau sekolah?',
    example: 'Saya senang melihat kamu semakin berani mencoba. Teruslah belajar dari prosesnya.' },
  { id: 'feedback', text: 'Kesan dan ulasan untuk SMK',
    help: 'Ceritakan hal yang Anda hargai atau satu hal yang dapat sekolah perbaiki.',
    example: 'Kami akan sangat terbantu jika jadwal praktik atau PKL diumumkan lebih awal.' },
];
export const parentTopics = ['Komunikasi sekolah', 'Pembelajaran dan praktik', 'Sarana', 'PKL dan karier', 'Layanan', 'Lainnya'];

const allowedStudent = new Map(reflectionSections.flatMap(section =>
  section.questions.map(q => [q.id, new Set(q.choices.map(c => c.value))] as const)));
const allowedParent = new Map(parentChoices.map(q => [q.id, new Set(q.choices.map(c => c.value))]));

export const reflectionSaveSchema = z.object({
  revision: z.number().int().nonnegative().max(2_000_000_000),
  submit: z.boolean(),
  answers: z.record(z.string().max(500)).refine(answers =>
    Object.keys(answers).length <= allowedStudent.size + studentWriting.length + 2),
}).strict();

export type ReflectionSave = z.infer<typeof reflectionSaveSchema>;

const homepageNickname = z.string().max(24).regex(/^[\p{L}][\p{L}\p{M}]*(?:[-'’][\p{L}][\p{L}\p{M}]*)*$/u);
const homepageClass = z.string().min(1).max(100).regex(/^[^\p{Cc}\p{Cf}]+$/u);
const namedTestimonial = z.object({
  homepageConsent: z.literal('named'),
  homepageNickname,
  homepageClass,
});

export function readTestimonialAttribution(answers: unknown) {
  const result = namedTestimonial.safeParse(answers);
  return result.success
    ? { nickname: result.data.homepageNickname, className: result.data.homepageClass }
    : null;
}

export function validateReflection(kind: ReflectionKind, answers: ReflectionSave['answers']) {
  const choices = kind === 'student' ? allowedStudent : allowedParent;
  const writing = new Set((kind === 'student' ? studentWriting : parentWriting).map(q => q.id));
  if (kind === 'student') writing.add('feedback');
  const payload: Record<string, string> = {};
  const invalid: string[] = [];
  for (const [id, answer] of Object.entries(answers)) {
    const value = answer.trim();
    if ((id === 'rating' && /^[1-5]$/.test(value)) ||
        (kind === 'parent' && id === 'homepageConsent' && (value === 'yes' || value === 'named')) ||
        (kind === 'parent' && id === 'topic' && parentTopics.includes(value))) {
      payload[id] = value;
    } else if (kind === 'parent' && id === 'homepageNickname' && (value === '' || homepageNickname.safeParse(value).success)) {
      if (value) payload[id] = value;
    } else if (kind === 'parent' && id === 'homepageClass' && homepageClass.safeParse(value).success) {
      payload[id] = value;
    } else if (kind === 'parent' && (id === 'shareMessage' || id === 'contact') && value === 'yes') {
      payload[id] = value;
    } else if (choices.get(id)?.has(value) || (writing.has(id) && value.length > 0)) {
      payload[id] = value;
    } else if (choices.has(id) || !writing.has(id)) {
      invalid.push(id);
    }
  }
  if (!payload.message) delete payload.shareMessage;
  if (!payload.feedback) delete payload.topic;
  if (!payload.feedback || (payload.rating !== '4' && payload.rating !== '5')) delete payload.homepageConsent;
  if (payload.homepageConsent !== 'named') {
    delete payload.homepageNickname;
    delete payload.homepageClass;
  }
  const required = kind === 'student' ? [...choices.keys(), ...studentWriting.map(q => q.id)] : [...choices.keys()];
  return { payload, invalid, missing: required.filter(id => !Object.prototype.hasOwnProperty.call(payload, id)) };
}

export function reportReflectionGate(keycloakId: string, kind: ReflectionKind): Prisma.ReportCardWhereInput {
  return {
    OR: [
      { reflectionVersion: null },
      {
        reflectionVersion: REFLECTION_VERSION,
        reflections: { some: {
          kind, instrumentVersion: REFLECTION_VERSION,
          author: { keycloakId, isActive: true, deletedAt: null },
          OR: [{ submittedAt: { not: null } }, { exemptedAt: { not: null } }],
        } },
      },
    ],
  };
}
