import type { GradeComponentKey } from './academic';

export type DescriptionSource = { moduleId: string; version: string; objectiveIndex: number; kind?: 'tp' | 'cp' };
export type GradeComponents = { type: GradeComponentKey; score: number; count: number }[];
export type TeacherGradeDetail = {
  score: number | null;
  components: GradeComponents;
  records: {
    id: string; type: GradeComponentKey; score: number; title: string | null; notes: string | null; makeup: boolean;
  }[];
};
export type ReportStatus = 'draft' | 'checked' | 'published' | 'distributed';
export type TeacherCapaianGroup = {
  id: string;
  name: string;
  subjects: string[];
  students: TeacherCapaianStudent[];
};
export type TeacherCapaianStudent = {
  id: string;
  name: string;
  report: { id: string; status: ReportStatus; version: string; editable: boolean } | null;
  cells: { subject: string; assignmentId: string; score: number | null; componentCount: number; reportScore: number | null; description: string | null }[];
};
export type TeacherReportPreview = {
  version: string;
  studentName: string;
  className: string;
  academicYear: string;
  semester: number;
  status: ReportStatus;
  school: { name: string | null; address: string | null; logoUrl: string | null; email: string | null; phone: string | null } | null;
  subjects: { subject: string; score: number; description: string | null }[];
};
export type DescriptionOptions = {
  updatedAt: string;
  subjects: DescriptionSubject[];
};
export type DescriptionSubject = {
  subject: string;
  score: number;
  saved: { text: string; sources?: DescriptionSource[]; source?: DescriptionSource | null } | null;
  options: (DescriptionSource & { title: string; text: string })[];
  gradebook?: { score: number | null; components: GradeComponents; revision: string } | null;
};

export const CAPAIAN_LEVELS = ['Sangat Baik', 'Baik', 'Cukup', 'Perlu Penguatan', 'Belum Ada Nilai'] as const;
export const capaianBand = (score: number | null) => score === null ? 4 : score >= 90 ? 0 : score >= 80 ? 1 : score >= 70 ? 2 : 3;
const number = new Intl.NumberFormat('id-ID', { maximumFractionDigits: 1 });
const decimal = new Intl.NumberFormat('id-ID', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
export const formatCapaian = (score: number | null) => score === null ? '—' : number.format(score);
export const formatMean = (score: number | null) => score === null ? '—' : decimal.format(score);
export const descriptionSourceKey = ({ moduleId, kind = 'tp', objectiveIndex }: DescriptionSource) =>
  `${moduleId}:${kind}:${objectiveIndex}`;

export function capaianMean(values: readonly (number | null)[]) {
  let count = 0;
  let total = 0;
  for (const value of values) {
    if (value === null) continue;
    count++;
    total += value;
  }
  return { count, score: count ? total / count : null };
}

export function capaianDistribution(values: readonly (number | null)[]) {
  const counts = CAPAIAN_LEVELS.map(() => 0);
  for (const value of values) {
    const band = capaianBand(value);
    counts[band] = (counts[band] ?? 0) + 1;
  }
  return CAPAIAN_LEVELS.map((label, index) => {
    const count = counts[index] ?? 0;
    return { label, count, percent: values.length ? count * 100 / values.length : null };
  });
}

export function buildReportSuggestion(
  subject: string, score: number, objectives: readonly string[], observations: GradeComponents = [],
) {
  const level = CAPAIAN_LEVELS[capaianBand(score)].toLocaleLowerCase('id');
  const sentences = [capaianBand(score) === 3
    ? `Nilai akhir ${subject} adalah ${formatCapaian(score)}. Masih perlu penguatan pada pelajaran ini.`
    : `Hasil belajar pada ${subject} tergolong ${level}, dengan nilai akhir ${formatCapaian(score)}.`];
  for (const item of observations) {
    if (item.type === 'praktik' || item.type === 'sikap') {
      sentences.push(`Nilai ${item.type} yang tercatat adalah ${formatCapaian(item.score)}.`);
    }
  }
  const topics = [...new Set(objectives.map(text => text.replace(/\s+/g, ' ').trim()))].filter(Boolean);
  if (topics.length) {
    const reference = topics.slice(0, 3).map(text => text.length <= 175 ? text : text.slice(0, 172).trimEnd() + '…');
    const examples = new Intl.ListFormat('id', { type: 'conjunction' }).format(reference.map(text => '“' + text + '”'));
    sentences.push(`Tujuan belajar yang dirujuk ${topics.length > reference.length ? 'antara lain' : 'mencakup'} ${examples}.`);
  }
  return sentences.join(' ');
}
