import { createHash } from 'node:crypto';
import { z } from 'zod';
import { type Prisma } from '@prisma/client';

const uuid = z.string().uuid();
const version = z.string().regex(/^[a-f0-9]{64}$/);
export const MixedFollowUpSchema = z.object({
  placements: z.array(z.object({
    sessionId: uuid, studentId: uuid, slotId: uuid, version,
  }).strict()).min(1).max(100),
  entryLimit: z.object({ slotId: uuid, latestEntryAt: z.string().datetime({ offset: true }) }).strict().optional(),
}).strict().refine(({ placements }) =>
  new Set(placements.map(row => row.sessionId + '/' + row.studentId)).size === placements.length,
  'Setiap usulan hanya dapat diberi satu penempatan.');
export const SaveMixedFollowUpSchema = z.object({
  plan: MixedFollowUpSchema, version, requestId: uuid,
}).strict();
export type MixedFollowUp = z.infer<typeof MixedFollowUpSchema>;
export type SaveMixedFollowUp = z.infer<typeof SaveMixedFollowUpSchema>;

const directSelection = {
  slotId: uuid.optional(),
  ownWindow: z.object({ opensAt: z.string().datetime({ offset: true }), room: z.string().trim().min(1).max(80).optional() }).strict().optional(),
  participants: z.array(z.object({ studentId: uuid, version }).strict()).min(1).max(50),
};
export const DirectFollowUpSchema = z.discriminatedUnion('choice', [
  z.object({ ...directSelection, choice: z.literal('absence'), packageId: uuid,
    teacherConfirmedUnstarted: z.literal(true).optional(), note: z.string().trim().max(500).optional() }).strict(),
  z.object({ ...directSelection, choice: z.literal('continuation'), confirmed: z.literal(true) }).strict(),
  z.object({ ...directSelection, choice: z.literal('improvement'), packageId: uuid }).strict(),
]).refine(({ slotId, ownWindow }) => Boolean(slotId) !== Boolean(ownWindow), 'Pilih satu slot atau tentukan waktu sendiri.').refine(({ participants }) => new Set(participants.map(row => row.studentId)).size === participants.length,
  'Setiap peserta hanya dapat dipilih satu kali.');
export const PublishDirectFollowUpSchema = z.object({
  plan: DirectFollowUpSchema, version, requestId: uuid,
}).strict();
export type DirectFollowUp = z.infer<typeof DirectFollowUpSchema>;
export type PublishDirectFollowUp = z.infer<typeof PublishDirectFollowUpSchema>;

export type StudentWindow = { studentId: string; slotId: string | null; opensAt: Date; closesAt: Date };
export function followUpWindowConflict(a: StudentWindow, b: StudentWindow) {
  return a.studentId === b.studentId &&
    ((a.slotId !== null && a.slotId === b.slotId) || (a.opensAt < b.closesAt && b.opensAt < a.closesAt));
}

export function followUpPlanVersion(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export async function reservedFollowUpWindows(tx: Prisma.TransactionClient, targets: readonly StudentWindow[],
  excludingSession?: string, publishedOrFollowUp = false) {
  const studentIds = [...new Set(targets.map(row => row.studentId))];
  if (!studentIds.length) return [];
  const start = new Date(Math.min(...targets.map(row => +row.opensAt)));
  const end = new Date(Math.max(...targets.map(row => +row.closesAt)));
  const slots = [...new Set(targets.flatMap(row => row.slotId ? [row.slotId] : []))];
  const windows = await tx.examParticipant.findMany({
    where: { studentId: { in: studentIds }, sessionId: { not: excludingSession },
      schedule: { cancelledAt: null, session: { status: { in: ['draft', 'active'] } } },
      AND: [
        { OR: [{ roomSlotId: { in: slots } }, { schedule: { opensAt: { lt: end }, closesAt: { gt: start } } }] },
        ...(publishedOrFollowUp ? [{ OR: [
          { sourceEvidenceVersion: { not: null } }, { schedule: { publishedAt: { not: null } } },
        ] }] : []),
      ],
    },
    select: { studentId: true, roomSlotId: true, schedule: { select: {
      opensAt: true, closesAt: true, room: true, session: { select: { title: true } },
    } } },
  });
  return windows.map(row => ({ studentId: row.studentId, slotId: row.roomSlotId, opensAt: row.schedule.opensAt,
    closesAt: row.schedule.closesAt, room: row.schedule.room, title: row.schedule.session.title }));
}

