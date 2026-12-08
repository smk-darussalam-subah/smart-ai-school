import { z } from 'zod';

const uuid = z.string().uuid();
const iso = z.string().datetime({ offset: true });
export const ExamPlanningPackagesSchema = z.object({
  scope: z.enum(['draft', 'other']).default('draft'),
  after: uuid.optional(),
}).strict();
export type ExamPlanningPackages = z.infer<typeof ExamPlanningPackagesSchema>;
export const ExamPlanningDraftsSchema = z.object({
  q: z.string().trim().max(100).default(''),
  academicYear: z.string().regex(/^\d{4}\/\d{4}$/).optional(),
  semester: z.coerce.number().int().min(1).max(2).optional(),
  grade: z.coerce.number().int().min(10).max(12).optional(),
  scope: z.enum(['single', 'batch', 'queue']).default('single'),
  after: z.string().regex(/^[0-9a-f-]{36}\.[0-9a-f]{64}$/i).refine(value => uuid.safeParse(value.split('.')[0]).success).optional(),
}).strict();
export type ExamPlanningDrafts = z.infer<typeof ExamPlanningDraftsSchema>;

export const ExamListSchema = z.object({
  day: z.string().date(),
  through: z.string().date().optional(),
  view: z.enum(['schedule', 'archive']).optional(),
  status: z.enum(['ongoing', 'upcoming', 'attention', 'draft', 'completed', 'cancelled']).optional(),
  className: z.string().trim().min(1).max(80).optional(),
  subject: z.string().trim().min(1).max(100).optional(),
  search: z.string().trim().min(1).max(100).optional(),
  followUp: z.literal('yes').optional(),
  sort: z.enum(['priority', 'oldest', 'newest', 'title']).optional(),
  asOf: iso.optional(),
  limit: z.coerce.number().int().min(1).max(60).default(30),
  cursor: uuid.optional(),
}).strict().refine(({ day, through }) => !through || (through >= day &&
  (Date.parse(through) - Date.parse(day)) <= 366 * 86_400_000), 'Rentang tanggal ujian tidak valid.');

export const ExamPlanSchema = z.object({
  packageId: uuid,
  createOnly: z.literal(true).optional(),
  room: z.string().trim().min(1).max(80).optional(),
  opensAt: iso,
  latestEntryAt: iso,
  closesAt: iso,
  proctorIds: z.array(uuid).min(1).max(12).optional(),
  agendaId: uuid.optional(),
  roomAssignments: z.array(z.object({
    slotId: uuid, studentIds: z.array(uuid).min(1).max(500),
  }).strict()).min(1).max(30).optional(),
  makeupOfSessionId: uuid.optional(),
  participantIds: z.array(uuid).min(1).max(500).optional(),
  followUp: z.object({ studentId: uuid, version: z.string().regex(/^[a-f0-9]{64}$/) }).strict().optional(),
}).strict().superRefine((value, ctx) => {
  const open = Date.parse(value.opensAt), entry = Date.parse(value.latestEntryAt), close = Date.parse(value.closesAt);
  if (open >= close || open > entry || entry > close || close - open > 12 * 60 * 60_000)
    ctx.addIssue({ code: 'custom', path: ['closesAt'], message: 'Urutkan waktu buka, batas masuk dan tutup pada hari ujian.' });
  const assignmentIds = value.roomAssignments?.flatMap((item) => item.studentIds) ?? [];
  if (value.agendaId
    ? !value.roomAssignments || value.room || value.proctorIds || assignmentIds.length > 500 ||
      new Set(assignmentIds).size !== assignmentIds.length ||
      new Set(value.roomAssignments.map((item) => item.slotId)).size !== value.roomAssignments.length
    : Boolean(value.roomAssignments) || !value.room || !value.proctorIds) {
    ctx.addIssue({ code: 'custom', message: 'Pilih penugasan ruang agenda atau ruang dan proktor sesi.' });
  }
  if (Boolean(value.makeupOfSessionId) !== Boolean(value.participantIds))
    ctx.addIssue({ code: 'custom', path: ['participantIds'], message: 'Pilih peserta dan sesi asal khusus ujian susulan.' });
  if (value.followUp && (!value.makeupOfSessionId || !value.createOnly || !value.participantIds?.includes(value.followUp.studentId)))
    ctx.addIssue({ code: 'custom', path: ['followUp'], message: 'Draf dari usulan harus memuat sesi asal dan siswa yang diusulkan.' });
  if (value.proctorIds && new Set(value.proctorIds).size !== value.proctorIds.length ||
      (value.participantIds && new Set(value.participantIds).size !== value.participantIds.length))
    ctx.addIssue({ code: 'custom', message: 'Proktor dan peserta harus unik.' });
});

export const RescheduleExamSchema = z.object({
  opensAt: iso, latestEntryAt: iso, closesAt: iso,
  room: z.string().trim().min(1).max(80).optional(),
  proctorIds: z.array(uuid).min(1).max(12).refine((ids) => new Set(ids).size === ids.length).optional(),
  agendaId: uuid.optional(),
  roomAssignments: ExamPlanSchema.innerType().shape.roomAssignments,
  reason: z.string().trim().min(8).max(500),
  version: z.string().regex(/^[a-f0-9]{64}$/),
}).strict().refine(({ opensAt, latestEntryAt, closesAt, agendaId, roomAssignments, room, proctorIds }) => {
  const open = Date.parse(opensAt), entry = Date.parse(latestEntryAt), close = Date.parse(closesAt);
  return open <= entry && entry <= close && open < close && close - open <= 12 * 60 * 60_000 &&
    Boolean(agendaId) === Boolean(roomAssignments) && !(agendaId && (room || proctorIds));
}, 'Periksa urutan waktu, durasi jadwal, serta penempatan ruang dan Proktor.');

export type RescheduleExam = z.infer<typeof RescheduleExamSchema>;

export const ExamIncidentSchema = z.object({
  kind: z.enum(['device', 'room', 'school']),
  reason: z.string().trim().min(8).max(500),
}).strict();
export const ExamCancelSchema = z.object({ reason: z.string().trim().min(8).max(500) }).strict();
export const PublishExamNowSchema = ExamCancelSchema.extend({ version: z.string().regex(/^[a-f0-9]{64}$/) });
export const PublishRequestNowSchema = ExamCancelSchema.extend({
  revision: z.number().int().min(1),
  rosterVersion: z.string().regex(/^[0-9a-f]{64}$/),
});
export const ExamDecisionSchema = z.object({
  decision: z.enum(['resume', 'extra_time', 'makeup', 'transfer']),
  reason: z.string().trim().min(8).max(500),
  studentIds: z.array(uuid).min(1).max(500).refine((ids) => new Set(ids).size === ids.length),
  extraMinutes: z.number().int().min(1).max(120).optional(),
  newDeviceId: uuid.optional(),
}).strict().refine(
  (value) => (value.decision === 'extra_time') === Boolean(value.extraMinutes) &&
    (value.decision === 'transfer') === Boolean(value.newDeviceId) &&
    (value.decision !== 'transfer' || value.studentIds.length === 1),
  { message: 'Tambahan waktu dan perpindahan perangkat harus memakai peserta yang sesuai.' },
);

export type ExamList = z.infer<typeof ExamListSchema>;
export type ExamPlan = z.infer<typeof ExamPlanSchema>;
export type ExamIncidentInput = z.infer<typeof ExamIncidentSchema>;
export type ExamDecision = z.infer<typeof ExamDecisionSchema>;

const hourWindow = <T extends { opensAt: string; closesAt: string }>(value: T) =>
  Date.parse(value.opensAt) < Date.parse(value.closesAt);

const examAgendaFields = z.object({
  title: z.string().trim().min(2).max(120),
  academicYear: z.string().regex(/^\d{4}\/\d{4}$/),
  semester: z.union([z.literal(1), z.literal(2)]),
  opensAt: iso, closesAt: iso,
}).strict();
export const ExamAgendaSchema = examAgendaFields.refine(hourWindow, 'Jam tutup agenda harus setelah jam buka.');
const agendaMutation = {
  version: z.string().regex(/^[a-f0-9]{64}$/),
  reason: z.string().trim().min(8).max(500),
};
export const EditExamAgendaSchema = examAgendaFields.omit({ academicYear: true, semester: true })
  .extend(agendaMutation).refine(hourWindow, 'Jam tutup agenda harus setelah jam buka.');
export const DeleteExamAgendaSchema = z.object(agendaMutation).strict();

export const ExamSlotSchema = z.object({
  agendaId: uuid, room: z.string().trim().min(1).max(80),
  opensAt: iso, closesAt: iso, capacity: z.number().int().min(1).max(500), supervisorId: uuid,
}).strict().refine(hourWindow, 'Jam tutup ruang harus setelah jam buka.');

export const CohortProctorSchema = z.object({
  grade: z.union([z.literal(10), z.literal(11), z.literal(12)]),
  userId: uuid, canTransfer: z.boolean().default(false),
}).strict();

export const ExamRoomPatternRefSchema = z.object({
  id: uuid, revision: z.number().int().positive(),
}).strict();

export const ExamRoomPrintQuerySchema = z.object({
  view: z.enum(['roster', 'door', 'cards']),
  roomId: uuid.optional(),
}).strict();

const printText = (limit: number) => z.string().trim().min(1).max(limit)
  .refine(value => [...value].every(char => char.charCodeAt(0) >= 32));

const examAgendaDraftFields = z.object({
  intentId: uuid,
  agenda: ExamAgendaSchema,
  latestEntryAt: iso,
  pattern: ExamRoomPatternRefSchema.optional(),
  printLabels: z.array(z.object({
    studentId: uuid, number: printText(64).optional(), seat: printText(16).optional(),
  }).strict().refine(({ number, seat }) => Boolean(number || seat))).max(500).optional(),
  proctors: z.array(CohortProctorSchema).min(1).max(3),
  rooms: z.array(ExamSlotSchema.innerType().omit({ agendaId: true, opensAt: true, closesAt: true })
    .extend({ id: uuid })).min(1).max(30),
  sessions: z.array(z.object({
    id: uuid,
    packageId: uuid,
    roomAssignments: ExamPlanSchema.innerType().shape.roomAssignments.unwrap(),
  }).strict()).min(1).max(15),
}).strict();
function validAgendaDraft(input: z.infer<typeof examAgendaDraftFields>) {
  const open = Date.parse(input.agenda.opensAt), close = Date.parse(input.agenda.closesAt);
  const entry = Date.parse(input.latestEntryAt);
  const unique = (values: readonly (string | number)[]) => new Set(values).size === values.length;
  const seats = input.sessions.flatMap(({ roomAssignments }) => roomAssignments.flatMap(({ studentIds }) => studentIds));
  const printable = input.printLabels?.map(({ studentId }) => studentId) ?? [];
  const placedStudents = new Set(seats);
  return open <= entry && entry <= close && close - open <= 12 * 3_600_000 &&
    unique(input.proctors.map(p => p.grade)) && unique(input.proctors.map(p => p.userId)) &&
    unique(input.rooms.map(r => r.id)) && unique(input.rooms.map(r => r.supervisorId)) &&
    unique(input.sessions.map(s => s.id)) && seats.length <= 500 && unique(seats) &&
    unique(printable) && printable.every(id => placedStudents.has(id)) &&
    input.sessions.every(s => unique(s.roomAssignments.map(r => r.slotId)));
}
const invalidAgendaDraft = 'Periksa waktu, rombel, peserta, ruangan, dan penugasan yang ganda.';
export const ExamAgendaDraftSchema = examAgendaDraftFields.refine(validAgendaDraft, invalidAgendaDraft);
export const SaveExamAgendaDraftSchema = examAgendaDraftFields.extend({
  version: agendaMutation.version,
  reason: agendaMutation.reason.optional(),
}).refine(validAgendaDraft, invalidAgendaDraft);
export type ExamAgendaDraftInput = z.infer<typeof ExamAgendaDraftSchema>;
export type SaveExamAgendaDraftInput = z.infer<typeof SaveExamAgendaDraftSchema>;

export const ExamPackageComparisonSchema = z.object({
  pairs: z.array(z.object({ sessionId: uuid, packageId: uuid }).strict()).min(1).max(15),
}).strict().refine(({ pairs }) => new Set(pairs.map(p => p.sessionId)).size === pairs.length);
export const ExamPackageSuggestionsSchema = z.object({
  sessionIds: z.array(uuid).min(1).max(15).refine(ids => new Set(ids).size === ids.length),
}).strict();
export const ExamRoomPatternListSchema = examAgendaFields.pick({ academicYear: true, semester: true })
  .extend({ semester: z.enum(['1', '2']).transform(value => Number(value)), q: z.string().trim().max(120).default('') });
export const ApplyExamRoomPatternSchema = ExamPackageSuggestionsSchema.extend({
  day: z.string().date(), revision: ExamRoomPatternRefSchema.shape.revision,
});
export const SaveExamRoomPatternSchema = z.object({
  id: uuid,
  expectedRevision: z.number().int().nonnegative(),
  name: z.string().trim().min(2).max(120),
  startsOn: z.string().date(),
  endsOn: z.string().date().optional(),
  plan: ExamAgendaDraftSchema,
  reviewVersion: agendaMutation.version,
}).strict();
export const ExamSupervisorSchema = z.object({ supervisorId: uuid }).strict();
export const RoomIncidentSchema = z.object({ intentId: uuid, reason: z.string().trim().min(8).max(500) }).strict();
export const RoomResolutionSchema = z.object({
  decision: z.enum(['resume', 'makeup']), reason: z.string().trim().min(8).max(500),
}).strict();

export type ExamAgendaInput = z.infer<typeof ExamAgendaSchema>;
export type EditExamAgendaInput = z.infer<typeof EditExamAgendaSchema>;
export type DeleteExamAgendaInput = z.infer<typeof DeleteExamAgendaSchema>;
export const ExamSchoolPeriodSchema = z.object({
  name: z.string().trim().min(3).max(120),
  start: z.string().date(),
  end: z.string().date(),
  reason: z.string().trim().min(8).max(500),
  confirmed: z.literal(true),
  expectedUpdatedAt: iso.optional(),
}).strict().refine(({ start, end }) => start <= end, {
  path: ['end'], message: 'Tanggal selesai harus sama atau setelah tanggal mulai.',
});
export type ExamSchoolPeriodInput = z.infer<typeof ExamSchoolPeriodSchema>;

export const ExamAttendanceSchema = z.object({
  status: z.enum(['hadir', 'izin', 'sakit', 'alpha']),
  revision: z.number().int().min(0),
  reason: z.string().trim().min(8).max(500).optional(),
}).strict();
export type ExamAttendanceInput = z.infer<typeof ExamAttendanceSchema>;
export const ExamParticipantIncidentSchema = z.object({
  kind: z.enum(['observation', 'screenshot_report', 'device_request']),
  reason: z.string().trim().min(8).max(500),
}).strict();
export type ExamParticipantIncidentInput = z.infer<typeof ExamParticipantIncidentSchema>;
export type ExamSlotInput = z.infer<typeof ExamSlotSchema>;
export type CohortProctorInput = z.infer<typeof CohortProctorSchema>;

export const TransferDeviceSchema = z.object({
  studentId: uuid, slotId: uuid, intentId: uuid, expectedVersion: z.number().int().min(1),
  reason: z.string().trim().min(8).max(500),
  newDeviceId: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i),
}).strict();
export type TransferDeviceInput = z.infer<typeof TransferDeviceSchema>;
