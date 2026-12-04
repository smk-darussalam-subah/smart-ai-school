import type { Prisma } from '@prisma/client';
import { z } from 'zod';

const SourceSchema = z.object({
  moduleId: z.string().uuid(),
  version: z.string().datetime(),
  objectiveIndex: z.number().int().min(0).max(49),
}).strict();

export const SaveReportDescriptionSchema = z.object({
  subject: z.string().trim().min(1).max(100),
  text: z.string().trim().min(1).max(1000),
  reason: z.string().trim().min(3).max(500),
  expectedUpdatedAt: z.string().datetime(),
  source: SourceSchema.nullable(),
}).strict();

export type SaveReportDescription = z.infer<typeof SaveReportDescriptionSchema>;

const EntrySchema = SaveReportDescriptionSchema.omit({ expectedUpdatedAt: true }).extend({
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
  const objectives = jsonObject(body).tp;
  return Array.isArray(objectives) ? objectives.slice(0, 50).flatMap((text, objectiveIndex) =>
    typeof text === 'string' && text.trim() && text.trim().length <= 1000
      ? [{ text: text.trim(), objectiveIndex }] : []) : [];
}
