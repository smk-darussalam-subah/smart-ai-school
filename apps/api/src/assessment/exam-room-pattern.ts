import { z } from 'zod';
import { ExamAgendaDraftSchema, type ExamAgendaDraftInput } from './exam-contract';

const timeZoneOffset = 7 * 3_600_000;
const dayMs = 24 * 3_600_000;
const fields = ExamAgendaDraftSchema.innerType().shape;

export const roomPatternLayoutSchema = z.object({
  opensOffset: z.number().int().min(0).max(dayMs - 1),
  entryOffset: z.number().int().min(0).max(dayMs * 1.5),
  closesOffset: z.number().int().min(0).max(dayMs * 1.5),
  rooms: fields.rooms,
  proctors: fields.proctors,
  printLabels: fields.printLabels,
  classes: z.array(fields.sessions.element.pick({ roomAssignments: true })
    .extend({ classId: z.string().uuid() })).min(1).max(15),
}).strict().refine(({ opensOffset, entryOffset, closesOffset }) =>
  opensOffset <= entryOffset && entryOffset <= closesOffset && closesOffset > opensOffset &&
  closesOffset - opensOffset <= dayMs / 2);

export const dayWib = (value: string | number) => new Date(
  (typeof value === 'number' ? value : Date.parse(value)) + timeZoneOffset,
).toISOString().slice(0, 10);

export function roomPatternLayout(input: ExamAgendaDraftInput, classIds: ReadonlyMap<string, string>) {
  const midnight = Date.parse(dayWib(input.agenda.opensAt) + 'T00:00:00+07:00');
  // Keep class and participant order independent from UI selection order.
  return {
    opensOffset: Date.parse(input.agenda.opensAt) - midnight,
    entryOffset: Date.parse(input.latestEntryAt) - midnight,
    closesOffset: Date.parse(input.agenda.closesAt) - midnight,
    rooms: [...input.rooms].sort((a, b) => a.room.localeCompare(b.room, 'id-ID', { numeric: true })),
    proctors: [...input.proctors].sort((a, b) => a.grade - b.grade),
    ...(input.printLabels?.length && {
      printLabels: [...input.printLabels].sort((a, b) => a.studentId.localeCompare(b.studentId)),
    }),
    classes: input.sessions.map(({ id, roomAssignments }) => ({
      classId: classIds.get(id)!,
      roomAssignments: roomAssignments.map(({ slotId, studentIds }) => ({
        slotId, studentIds: [...studentIds].sort(),
      })).sort((a, b) => a.slotId.localeCompare(b.slotId)),
    })).sort((a, b) => a.classId.localeCompare(b.classId)),
  };
}

export function roomPatternWindow(day: string, layout: z.infer<typeof roomPatternLayoutSchema>) {
  const midnight = Date.parse(day + 'T00:00:00+07:00');
  const at = (offset: number) => new Date(midnight + offset).toISOString();
  return { opensAt: at(layout.opensOffset), latestEntryAt: at(layout.entryOffset), closesAt: at(layout.closesOffset) };
}
