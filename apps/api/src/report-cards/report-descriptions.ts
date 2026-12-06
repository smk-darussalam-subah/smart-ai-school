import type { Prisma } from '@prisma/client';
import { z } from 'zod';

const SourceSchema = z.object({
  moduleId: z.string().uuid(),
  version: z.string().datetime(),
  objectiveIndex: z.number().int().min(0).max(49),
  kind: z.enum(['tp', 'cp']).optional(),
}).strict();

const DescriptionFields = z.object({
  subject: z.string().trim().min(1).max(100),
  text: z.string().trim().min(1).max(1000),
  reason: z.string().trim().min(3).max(500).optional(),
  source: SourceSchema.nullable().optional(),
  sources: z.array(SourceSchema).optional(),
}).strict();

export const SaveReportDescriptionSchema = DescriptionFields.extend({
  expectedUpdatedAt: z.string().datetime(),
  expectedGradeRevision: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}).superRefine((value, ctx) => {
  if (value.source && value.sources) {
    ctx.addIssue({ code: 'custom', path: ['sources'], message: 'Gunakan satu bentuk rujukan.' });
  }
  const sources = value.sources ?? (value.source ? [value.source] : []);
  if (sources.some(source => source.kind === 'cp' && source.objectiveIndex !== 0) ||
      new Set(sources.map(reportReferenceKey)).size !== sources.length) {
    ctx.addIssue({ code: 'custom', path: ['sources'], message: 'Periksa rujukan TP atau CP yang dipilih.' });
  }
});

export type SaveReportDescription = z.infer<typeof SaveReportDescriptionSchema>;
type Reference = z.infer<typeof SourceSchema>;
export const reportReferenceKey = ({ moduleId, kind = 'tp', objectiveIndex }: Reference) =>
  `${moduleId}:${kind}:${objectiveIndex}`;

const EntrySchema = DescriptionFields.extend({
  updatedAt: z.string().datetime(),
  actorId: z.string(),
});

export function jsonObject(value: Prisma.JsonValue | undefined): Prisma.JsonObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

export function reportDescriptions(attendance: Prisma.JsonValue) {
  const entries = jsonObject(jsonObject(attendance).document).descriptions;
  if (!Array.isArray(entries)) return [];
  return entries.flatMap(entry => {
    const result = EntrySchema.safeParse(entry);
    return result.success ? [result.data] : [];
  });
}

export function reportObjectives(body: Prisma.JsonValue) {
  const { tp, cp } = jsonObject(body);
  const objectives: { text: string; objectiveIndex: number; kind: 'tp' | 'cp' }[] =
    Array.isArray(tp) ? tp.slice(0, 50).flatMap((text, objectiveIndex) =>
    typeof text === 'string' && text.trim() && text.trim().length <= 1000
      ? [{ text: text.trim(), objectiveIndex, kind: 'tp' as const }] : []) : [];
  if (typeof cp === 'string' && cp.trim() && cp.trim().length <= 10_000) {
    objectives.push({ text: cp.trim(), objectiveIndex: 0, kind: 'cp' });
  }
  return objectives;
}

export function reportSubjectScores(value: Prisma.JsonValue) {
  const scores = new Map<string, number>();
  const ambiguous = new Set<string>();
  if (Array.isArray(value)) for (const item of value) {
    const { subject, average } = jsonObject(item);
    if (typeof subject !== 'string' || typeof average !== 'number' || !Number.isFinite(average) || ambiguous.has(subject)) continue;
    if (scores.has(subject)) {
      scores.delete(subject);
      ambiguous.add(subject);
    } else {
      scores.set(subject, average);
    }
  }
  return scores;
}
