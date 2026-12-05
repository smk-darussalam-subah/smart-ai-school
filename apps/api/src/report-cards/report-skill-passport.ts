import type { Prisma } from '@prisma/client';
import { z } from 'zod';

export const skillWeights = {
  TKJ: { work: 20, practice: 50, theory: 30 },
  TO: { work: 20, practice: 60, theory: 20 },
  AKL: { work: 40, practice: 30, theory: 30 },
} as const;
const components = ['work', 'practice', 'theory'] as const;
type SkillComponent = typeof components[number];
type Profile = keyof typeof skillWeights;
const registeredProfiles: Partial<Record<string, Profile>> = { TKJ: 'TKJ', TJKT: 'TKJ', TO: 'TO', TKRO: 'TO', AKL: 'AKL' };
export const skillProfile = (majorCode: string): Profile | null => registeredProfiles[majorCode] ?? null;
type Period = { classId: string; academicYear: string; semester: number };
const key = z.string().trim().min(1).max(80).regex(/^[a-z0-9_-]+$/i);
const label = z.string().trim().min(1).max(140);
const item = z.object({ key, label, component: z.enum(components),
  sessionId: z.string().uuid().optional(), weight: z.number().int().min(1).max(100).optional() }).strict();
export const skillCompetencies = z.array(z.object({ key, label, items: z.array(item).min(3).max(40) }).strict())
  .min(1).max(20).superRefine((definitions, ctx) => {
    const ids = new Set<string>();
    const sessions = new Set<string>();
    if (new Set(definitions.map(row => row.key)).size !== definitions.length) {
      ctx.addIssue({ code: 'custom', message: 'Kode kompetensi harus unik' });
    }
    for (const row of definitions) {
      for (const source of row.items) {
        if (ids.has(source.key) || (source.sessionId && sessions.has(source.sessionId)) ||
            (source.component === 'theory' && !source.sessionId) || (source.component === 'work' && source.sessionId)) {
          ctx.addIssue({ code: 'custom', message: 'Pemetaan bukti atau ujian pada kompetensi tidak sah' });
        }
        ids.add(source.key);
        if (source.sessionId) sessions.add(source.sessionId);
      }
      for (const component of components) {
        const group = row.items.filter(value => value.component === component);
        const weighted = group.some(value => value.weight !== undefined);
        if (!group.length || (weighted && (group.some(value => !value.weight) ||
          group.reduce((sum, value) => sum + (value.weight ?? 0), 0) !== 100))) {
          ctx.addIssue({ code: 'custom', message: 'Setiap komponen harus terisi dan bobot internal harus berjumlah 100%' });
        }
      }
    }
  });
export type SkillDefinitions = z.infer<typeof skillCompetencies>;
export type SkillEvidence = { score: number; maximum: number; revision: string; source: string };

const rubricRevisionsSchema = z.record(z.number().int().positive());

export function readRubricRevisions(value: Prisma.JsonValue): Map<string, number> {
  const parsed = rubricRevisionsSchema.safeParse(value);
  return new Map(parsed.success ? Object.entries(parsed.data) : []);
}

export function reviseRubrics(next: SkillDefinitions, revision: number, profile: Profile,
  existing: { competencies: Prisma.JsonValue; rubricRevisions: Prisma.JsonValue; revision: number; profile: string } | null) {
  const identities = (definitions: SkillDefinitions) => new Map(definitions.flatMap(competency =>
    competency.items.filter(rubric => !rubric.sessionId).map(rubric =>
      [rubric.key, JSON.stringify([competency.key, competency.label, rubric.component, rubric.label])] as const)));
  const parsed = skillCompetencies.safeParse(existing?.competencies);
  const previous = parsed.success && existing?.profile === profile ? identities(parsed.data) : new Map();
  const bindings = existing ? readRubricRevisions(existing.rubricRevisions) : new Map();
  return Object.fromEntries([...identities(next)].map(([key, identity]) =>
    [key, previous.get(key) === identity ? bindings.get(key) ?? existing!.revision : revision]));
}

export function calculateSkillPassport(profile: Profile, definitions: SkillDefinitions, evidence: Map<string, SkillEvidence>) {
  return definitions.map(definition => {
    const result = components.map(component => {
      const selected = definition.items.filter(item => item.component === component);
      const items = selected.map(item => ({ key: item.key, label: item.label, weight: item.weight ?? null,
        result: evidence.get(item.sessionId ?? item.key) ?? null }));
      const values = items.flatMap(item => item.result && item.result.maximum > 0 && item.result.score >= 0 &&
        item.result.score <= item.result.maximum
        ? [{ normalized: item.result.score / item.result.maximum * 100, weight: item.weight ?? 1 }] : []);
      const score = selected.length > 0 && values.length === selected.length
        ? values.reduce((sum, value) => sum + value.normalized * value.weight, 0) /
          values.reduce((sum, value) => sum + value.weight, 0) : null;
      return { component, weight: skillWeights[profile][component], score, items };
    });
    const score = result.every(value => value.score !== null)
      ? result.reduce((sum, value) => sum + (value.score ?? 0) * value.weight / 100, 0) : null;
    return { key: definition.key, name: definition.label, score, components: result };
  });
}

export async function buildSkillPassports(db: Prisma.TransactionClient, period: Period, studentIds: string[]) {
  const plan = await db.reportSkillPlan.findUnique({ where: { classId_academicYear_semester: period } });
  if (!plan || !['TKJ', 'TO', 'AKL'].includes(plan.profile)) return new Map();
  const parsed = skillCompetencies.safeParse(plan.competencies);
  if (!parsed.success) return new Map();
  const rubricRevisions = readRubricRevisions(plan.rubricRevisions);
  const ownSessions = new Set(parsed.data.flatMap(competency => competency.items.flatMap(item => item.sessionId ? [item.sessionId] : [])));
  const [observations, grades] = await Promise.all([
    db.reportSkillObservation.findMany({ where: { ...period, studentId: { in: studentIds } } }),
    db.grade.findMany({
      where: { academicYear: period.academicYear, semester: period.semester, studentId: { in: studentIds },
        sourceAssessmentSessionId: { in: [...ownSessions] }, assignment: { classId: period.classId } },
      select: { studentId: true, sourceAssessmentSessionId: true, score: true, updatedAt: true },
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
    }),
  ]);
  const evidence = new Map(studentIds.map(id => [id, new Map<string, SkillEvidence>()]));
  for (const row of observations) {
    if (row.rubricRevision !== (rubricRevisions.get(row.evidenceKey) ?? plan.revision)) continue;
    evidence.get(row.studentId)?.set(row.evidenceKey, {
      score: Number(row.score), maximum: Number(row.maximum), source: row.source, revision: row.updatedAt.toISOString(),
    });
  }
  for (const row of grades) {
    const student = evidence.get(row.studentId);
    const id = row.sourceAssessmentSessionId!;
    if (student && !student.has(id)) student.set(id, { score: Number(row.score), maximum: 100, source: id,
      revision: row.updatedAt.toISOString() });
  }
  return new Map([...evidence].map(([student, rows]) => [student, { revision: plan.revision, profile: plan.profile,
    competencies: calculateSkillPassport(plan.profile as Profile, parsed.data, rows) }]));
}
