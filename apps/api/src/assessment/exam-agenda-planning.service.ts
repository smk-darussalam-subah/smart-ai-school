import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { AuthUser } from '@smk/auth';
import { AcademicPeriodService, type AcademicPeriodIdentity } from '../academic-period/academic-period.service';
import { assertFreshMutationAuthority } from '../common/helpers/identity-mutation-lock';
import { PermissionsService } from '../permissions/permissions.service';
import { PrismaService } from '../prisma/prisma.service';
import { programAuthority, requireProgramStaff } from './assessment-program-authority';
import type { z } from 'zod';
import type { ApplyExamRoomPatternSchema, ExamAgendaDraftInput, ExamRoomPatternListSchema, ExamRoomPrintQuerySchema,
  SaveExamAgendaDraftInput, SaveExamRoomPatternSchema } from './exam-contract';
import { ExamOperationsService, assertExamWindowWithinSemester, assertNoDirectProctorConflict, assertNoExamRoomConflict,
  examRoomKey, examStaffWhere, lockExamPlanning } from './exam-operations.service';
import { ExamScheduleService } from './exam-schedule.service';
import { readRoomWorkbook, roomWorkbookKey } from './exam-room-workbook';
import { dayWib, roomPatternLayout, roomPatternLayoutSchema, roomPatternWindow } from './exam-room-pattern';

type Pair = { sessionId: string; packageId: string };
type PrintMember = {
  roomSlotId: string;
  printIdentity: {
    fullName: string; nis: string; className: string;
    number: string | null; seat: string | null; originalRoomSlotId: string;
  } | null;
};
const calendarPermission = 'academic.schedule.edit';
const receiptAction = 'exam.agenda.plan-drafts';
const receiptResource = 'ExamOperations';
const patternSummary = { id: true, name: true, revision: true } as const;
// A print request can span many sessions. Keep the document bounded independently of the draft roster limit.
const maxPrintPlacements = 15_000;

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function questionsById(value: Prisma.JsonValue) {
  if (!Array.isArray(value) || !value.length) return null;
  const result = new Map<string, Prisma.JsonObject>();
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item) ||
        typeof item.id !== 'string' || !item.id || result.has(item.id)) return null;
    result.set(item.id, item);
  }
  return result;
}

export function compareExamPackage(draft: Prisma.JsonValue, pkg: Prisma.JsonValue,
  draftWeight: Prisma.JsonValue, packageWeight: Prisma.JsonValue) {
  const a = questionsById(draft), b = questionsById(pkg);
  if (!a || !b || !isDeepStrictEqual(draftWeight, packageWeight) || !isDeepStrictEqual(a, b)) return 'different';
  return isDeepStrictEqual(draft, pkg) ? 'exact' : 'reordered';
}

@Injectable()
export class ExamAgendaPlanningService {
  constructor(private readonly db: PrismaService, private readonly periods: AcademicPeriodService,
    private readonly permissions: PermissionsService, private readonly operations: ExamOperationsService,
    private readonly exams: ExamScheduleService) {}

  private async requireManager(user: AuthUser) {
    const actor = await requireProgramStaff(this.db, user);
    if (!(await programAuthority(this.db, this.permissions, user, actor)).manager)
      throw new ForbiddenException('Anda tidak memiliki izin menyiapkan jadwal ujian.');
  }

  private async drafts(db: Prisma.TransactionClient, ids: string[]) {
    const drafts = await db.assessmentSession.findMany({ where: { id: { in: ids },
        status: 'draft', purpose: 'regular', type: 'sumatif', program: null,
        durationMinutes: { gt: 0 }, examSchedule: null, scheduleRequest: null, class: { isActive: true },
        responses: { none: {} }, teachingAssignment: { isNot: null } },
        select: { id: true, title: true, updatedAt: true, questions: true, weightConfig: true,
          academicYear: true, semester: true, teacherId: true, classId: true, durationMinutes: true,
          class: { select: { name: true, grade: true, academicYear: true } },
          teachingAssignment: { select: { teacherId: true, classId: true, academicYear: true, subject: true } } } });
    return drafts.flatMap(draft => {
      const assignment = draft.teachingAssignment;
      return draft.class && assignment && draft.class.academicYear === draft.academicYear &&
        assignment.teacherId === draft.teacherId && assignment.classId === draft.classId &&
        assignment.academicYear === draft.academicYear ? [{ ...draft, subject: assignment.subject }] : [];
    });
  }

  async suggest(sessionIds: string[], user: AuthUser) {
    await this.requireManager(user);
    const drafts = await this.drafts(this.db, sessionIds);
    if (!drafts.length) return [];
    const packages = await this.db.examPackage.findMany({ where: { OR: drafts.map(({ teacherId, subject, title }) =>
      ({ teacherId, subject, title })) },
      select: { id: true, title: true, version: true, teacherId: true, subject: true, questions: true, weightConfig: true },
      take: 151 });
    if (packages.length > 150) return []; // Manual selection remains available when uniqueness cannot be established.
    return drafts.flatMap(draft => {
      const matches = packages.filter(pkg => pkg.teacherId === draft.teacherId &&
        pkg.subject === draft.subject && pkg.title === draft.title &&
        compareExamPackage(draft.questions, pkg.questions, draft.weightConfig, pkg.weightConfig) !== 'different');
      const pkg = matches.length === 1 ? matches[0] : undefined;
      return pkg ? [{ sessionId: draft.id, packageId: pkg.id, title: pkg.title, version: pkg.version }] : [];
    });
  }

  private async packages(db: Prisma.TransactionClient, pairs: Pair[]) {
    const [drafts, packages] = await Promise.all([
      this.drafts(db, pairs.map(({ sessionId }) => sessionId)),
      db.examPackage.findMany({ where: { id: { in: pairs.map(({ packageId }) => packageId) } },
        select: { id: true, title: true, version: true, teacherId: true, subject: true,
          questions: true, weightConfig: true } }),
    ]);
    const draftById = new Map(drafts.map((row) => [row.id, row]));
    const packageById = new Map(packages.map((row) => [row.id, row]));
    return pairs.map(({ sessionId, packageId }) => {
      const draft = draftById.get(sessionId), pkg = packageById.get(packageId);
      if (!draft || !pkg || pkg.teacherId !== draft.teacherId || pkg.subject !== draft.subject)
        return { sessionId, status: 'unavailable' as const };
      return { sessionId, draft, content: digest([draft.questions, draft.weightConfig, pkg.questions, pkg.weightConfig]),
        status: compareExamPackage(draft.questions, pkg.questions, draft.weightConfig, pkg.weightConfig),
        package: { title: pkg.title, version: pkg.version, count: Array.isArray(pkg.questions) ? pkg.questions.length : 0 } };
    });
  }

  async compare(pairs: Pair[], user: AuthUser) {
    await this.requireManager(user);
    return (await this.packages(this.db, pairs)).map(({ sessionId, status, package: pkg }) => ({ sessionId, status, package: pkg }));
  }

  async inspectRoomWorkbook(sessionIds: string[], contentBase64: string, user: AuthUser) {
    await this.requireManager(user);
    const drafts = await this.drafts(this.db, sessionIds);
    const first = drafts[0];
    if (!first || drafts.length !== sessionIds.length || new Set(drafts.map(row => row.classId)).size !== drafts.length ||
      drafts.some(row => row.academicYear !== first.academicYear || row.semester !== first.semester))
      throw new ConflictException('Pilih draf dari satu semester dan satu draf untuk setiap rombel.');
    const [{ rooms, members }, school] = await Promise.all([
      readRoomWorkbook(contentBase64),
      this.db.schoolProfile.findFirst({ select: { name: true } }),
    ]);
    const draftByClass = new Map(drafts.map(row => [roomWorkbookKey(row.class!.name), row]));
    if (draftByClass.size !== drafts.length)
      throw new ConflictException('Nama rombel yang dipilih belum unik. Cek data rombel.');
    const roster = await this.db.student.findMany({
      where: {
        classId: { in: drafts.flatMap(row => row.classId ? [row.classId] : []) },
        status: 'active', deletedAt: null, user: { isActive: true, deletedAt: null },
      },
      select: { id: true, nis: true, classId: true, user: { select: { fullName: true } } },
      take: 501,
    });
    await this.requireManager(user);
    if (roster.length > 500) throw new ConflictException('Satu rencana maksimal 500 peserta.');
    const byNis = new Map(roster.map(row => [row.nis, row]));
    const byName = new Map<string, typeof roster>();
    for (const person of roster) {
      const key = JSON.stringify([person.classId, roomWorkbookKey(person.user.fullName)]);
      const same = byName.get(key);
      if (same) same.push(person);
      else byName.set(key, [person]);
    }
    const issues: string[] = [];
    const used = new Set<string>();
    const placements = members.flatMap(({ source, number, className, name, nis, room, seat }) => {
      const draft = draftByClass.get(roomWorkbookKey(className));
      if (!draft) return [];
      const named = byName.get(JSON.stringify([draft.classId, roomWorkbookKey(name)]));
      const person = nis ? byNis.get(nis) : named?.length === 1 ? named[0] : undefined;
      if (!person || person.classId !== draft.classId ||
        (name && roomWorkbookKey(name) !== roomWorkbookKey(person.user.fullName))) {
        issues.push(source + ': padanan akun aktif tidak tunggal atau identitas berbeda. Periksa NIS, nama, dan rombel.');
        return [];
      }
      if (used.has(person.id)) {
        issues.push(source + ': peserta yang sama sudah ditetapkan.');
        return [];
      }
      used.add(person.id);
      return [{ source, studentId: person.id, name: person.user.fullName, nis: person.nis, className: draft.class!.name,
        sessionId: draft.id, number, room, seat, confirm: !nis }];
    });
    const uncovered = drafts.flatMap(draft => {
      const active = roster.filter(person => person.classId === draft.classId);
      const count = active.filter(({ id }) => !used.has(id)).length;
      return count || !active.length ? [{ className: draft.class!.name, count, active: active.length }] : [];
    });
    const usedRooms = new Set(placements.map(row => row.room));
    return {
      rooms: rooms.filter(row => usedRooms.has(row.code)), placements, issues, uncovered,
      otherClasses: members.filter(row => !draftByClass.has(roomWorkbookKey(row.className))).length,
      schoolName: school?.name ?? 'DIIS', academicYear: first.academicYear, semester: first.semester,
    };
  }

  async preview(input: ExamAgendaDraftInput, user: AuthUser) {
    await this.requireManager(user);
    const period = await this.periods.assertWritablePeriod(this.db, input.agenda);
    const { packages, conflicts, participantCount, roomCount, version } = await this.inspect(this.db, input, period);
    return { packages, conflicts, participantCount, roomCount, version };
  }

  async listRoomPatterns(input: z.infer<typeof ExamRoomPatternListSchema>, user: AuthUser) {
    await this.requireManager(user);
    const { q, ...period } = input;
    const patterns = await this.db.examRoomPattern.findMany({
      where: { ...period, ...(q && { name: { contains: q, mode: 'insensitive' } }) },
      select: patternSummary, orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }], take: 51,
    });
    return { patterns: patterns.slice(0, 50), hasMore: patterns.length > 50 };
  }

  private async roomPattern(db: Prisma.TransactionClient, ref: { id: string; revision: number },
    { academicYear, semester }: { academicYear: string; semester: number }, day: string) {
    const head = await db.examRoomPattern.findFirst({ where: { id: ref.id, academicYear, semester }, select: patternSummary });
    if (!head) throw new NotFoundException('Pola ruang belum tersedia untuk semester ini.');
    if (head.revision !== ref.revision) throw new ConflictException('Pola sudah diperbarui. Pilih lagi dari daftar pola.');
    const version = await db.examRoomPatternRevision.findUniqueOrThrow({
      where: { patternId_revision: { patternId: ref.id, revision: ref.revision } },
    });
    const startsOn = version.startsOn.toISOString().slice(0, 10), endsOn = version.endsOn.toISOString().slice(0, 10);
    if (day < startsOn || day > endsOn)
      throw new BadRequestException('Tanggal di luar masa berlaku pola (' + startsOn + ' s.d. ' + endsOn + ').');
    return { ...head, startsOn, endsOn, layout: version.layout };
  }

  async applyRoomPattern(id: string, input: z.infer<typeof ApplyExamRoomPatternSchema>, user: AuthUser) {
    await this.requireManager(user);
    const drafts = await this.drafts(this.db, input.sessionIds);
    const first = drafts[0];
    if (!first || drafts.length !== input.sessionIds.length || new Set(drafts.map(draft => draft.classId)).size !== drafts.length ||
        drafts.some(draft => draft.academicYear !== first.academicYear || draft.semester !== first.semester))
      throw new ConflictException('Pilih draf dari satu semester dan satu draf untuk setiap rombel.');
    const identity = { academicYear: first.academicYear, semester: first.semester };
    const period = await this.periods.assertWritablePeriod(this.db, identity);
    const pattern = await this.roomPattern(this.db, { id, revision: input.revision }, identity, input.day);
    const { layout: raw, ...summary } = pattern;
    const parsed = roomPatternLayoutSchema.safeParse(raw);
    if (!parsed.success) throw new ConflictException('Pola tersimpan perlu diperiksa kembali.');
    const layout = parsed.data;
    const times = roomPatternWindow(input.day, layout);
    const opensAt = new Date(times.opensAt), closesAt = new Date(times.closesAt);
    if (opensAt <= new Date()) throw new BadRequestException('Pilih tanggal dengan jam buka yang masih akan datang.');
    assertExamWindowWithinSemester({ opensAt, closesAt }, period);
    const grades = new Set(drafts.map(draft => draft.class?.grade));
    const proctors = layout.proctors.filter(({ grade }) => grades.has(grade));
    const [roster, staff] = await Promise.all([
      this.db.student.findMany({ where: { classId: { in: drafts.flatMap(({ classId }) => classId ? [classId] : []) },
        deletedAt: null, status: 'active', user: { isActive: true, deletedAt: null } }, select: { id: true, classId: true }, take: 501 }),
      this.db.user.findMany({ where: { ...examStaffWhere, id: { in: [
        ...layout.rooms.map(room => room.supervisorId), ...proctors.map(proctor => proctor.userId),
      ] } }, select: { id: true, fullName: true } }),
    ]);
    if (roster.length > 500) throw new ConflictException('Satu rencana maksimal 500 peserta.');
    const rosterClass = new Map(roster.map(({ id, classId }) => [id, classId]));
    const staffById = new Map(staff.map(person => [person.id, person]));
    const usedRooms = new Set<string>();
    const sessions = drafts.map(({ id: sessionId, classId, class: cls }) => {
      const roomAssignments = (layout.classes.find(row => row.classId === classId)?.roomAssignments ?? []).flatMap(assignment => {
        const studentIds = assignment.studentIds.filter(studentId => rosterClass.get(studentId) === classId);
        if (!studentIds.length) return [];
        usedRooms.add(assignment.slotId);
        return [{ slotId: assignment.slotId, studentIds }];
      });
      const placed = roomAssignments.reduce((count, assignment) => count + assignment.studentIds.length, 0);
      return { sessionId, roomAssignments, className: cls!.name,
        unplaced: roster.filter(person => person.classId === classId).length - placed };
    });
    await this.requireManager(user);
    if (!usedRooms.size) throw new ConflictException('Pola ini belum memuat peserta aktif untuk draf yang dipilih.');
    const rooms = layout.rooms.filter(room => usedRooms.has(room.id)).map(({ supervisorId, ...room }) =>
      ({ ...room, supervisor: staffById.get(supervisorId) ?? null }));
    const placed = new Set(sessions.flatMap(({ roomAssignments }) => roomAssignments.flatMap(({ studentIds }) => studentIds)));
    const printLabels = layout.printLabels?.filter(({ studentId }) => placed.has(studentId)) ?? [];
    return { ...summary, classCount: layout.classes.length, ...times, sessions, rooms, printLabels, proctors: proctors.map(({ userId, ...proctor }) =>
      ({ ...proctor, person: staffById.get(userId) ?? null })) };
  }

  async agendaPrint(agendaId: string, input: z.infer<typeof ExamRoomPrintQuerySchema>, user: AuthUser) {
    await this.requireManager(user);
    const result = await this.db.$transaction(async tx => {
      const agenda = await tx.examAgenda.findUnique({ where: { id: agendaId }, select: {
        title: true, academicYear: true, semester: true, opensAt: true, closesAt: true, roomPatternRevision: true,
        slots: { ...(input.roomId && { where: { id: input.roomId } }),
          select: { id: true, room: true, capacity: true }, orderBy: [{ room: 'asc' }, { id: 'asc' }] },
      } });
      if (!agenda?.slots.length) throw new NotFoundException('Ruang agenda tidak ditemukan.');
      const roomScope = input.roomId ? Prisma.sql`AND ep.room_slot_id = ${input.roomId}::uuid` : Prisma.empty;
      const [members, school] = await Promise.all([
        // Prisma's batch relation read expands a composite key predicate for every placement.
        tx.$queryRaw<PrintMember[]>`
          SELECT ep.room_slot_id AS "roomSlotId",
            CASE WHEN pi.session_id IS NOT NULL THEN jsonb_build_object(
              'fullName', pi.full_name, 'nis', pi.nis, 'className', pi.class_name,
              'number', pi.participant_number, 'seat', pi.seat_label, 'originalRoomSlotId', pi.original_room_slot_id
            ) END AS "printIdentity"
          FROM academic.exam_participants ep
          JOIN academic.exam_schedules es ON es.session_id = ep.session_id
          JOIN academic.exam_room_slots room ON room.id = ep.room_slot_id AND room.agenda_id = es.agenda_id
          LEFT JOIN academic.exam_participant_print_identities pi ON pi.session_id = ep.session_id AND pi.student_id = ep.student_id
          WHERE es.agenda_id = ${agendaId}::uuid AND es.cancelled_at IS NULL ${roomScope}
          LIMIT ${maxPrintPlacements + 1}
        `,
        tx.schoolProfile.findFirst({ select: { name: true } }),
      ]);
      if (members.length > maxPrintPlacements)
        throw new ConflictException(input.roomId
          ? 'Dokumen ruang melebihi batas 15.000 penempatan. Bagi jadwal ke beberapa slot ruang.'
          : 'Dokumen agenda melebihi batas 15.000 penempatan. Cetak per ruang.');
      if (!members.length)
        throw new ConflictException('Belum ada penempatan peserta untuk dicetak.');
      if (members.some(member => !member.printIdentity))
        throw new ConflictException('Identitas cetak jadwal ini belum lengkap. Gunakan agenda yang disimpan melalui penyusunan draf.');
      const personal = input.view !== 'door';
      // Scan the whole agenda even for a one-room print. A free-form label can match a different participant's NIS.
      const protectedIds = personal ? [] : await tx.$queryRaw<{ savedNis: string | null; currentNis: string }[]>`
        SELECT DISTINCT pi.nis AS "savedNis", s.nis AS "currentNis"
        FROM academic.exam_participants ep
        JOIN academic.exam_schedules es ON es.session_id = ep.session_id
        JOIN student.students s ON s.id = ep.student_id
        LEFT JOIN academic.exam_participant_print_identities pi ON pi.session_id = ep.session_id AND pi.student_id = ep.student_id
        WHERE es.agenda_id = ${agendaId}::uuid AND ep.room_slot_id IS NOT NULL
      `;
      const nises = new Set(protectedIds.flatMap(({ savedNis, currentNis }) =>
        [savedNis, currentNis].flatMap(value => value ? [roomWorkbookKey(value)] : [])));
      const label = (value: string | null) => value && !nises.has(roomWorkbookKey(value)) ? value : '';
      const placements = members.map(({ roomSlotId, printIdentity }) => {
        const identity = printIdentity!;
        return {
          room: roomSlotId, seat: roomSlotId === identity.originalRoomSlotId ? label(identity.seat) : '',
          number: label(identity.number),
          ...(personal && { name: identity.fullName, nis: identity.nis, className: identity.className }),
        };
      }).sort((a, b) => a.room.localeCompare(b.room) || a.number.localeCompare(b.number, 'id-ID', { numeric: true }) ||
        (a.name ?? '').localeCompare(b.name ?? '', 'id-ID'));
      const { slots, title, academicYear, semester, opensAt, closesAt, roomPatternRevision } = agenda;
      return { schoolName: school?.name ?? 'DIIS', academicYear, semester, placements,
        rooms: slots.map(({ id, room, capacity }) => ({ code: id, name: room, capacity, location: '' })),
        agenda: { title, opensAt, closesAt, patternRevision: roomPatternRevision } };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    await this.requireManager(user);
    return result;
  }

  saveRoomPattern(input: z.infer<typeof SaveExamRoomPatternSchema>, user: AuthUser) {
    const { id, name, expectedRevision, plan } = input;
    return this.db.$transaction(async tx => {
      await lockExamPlanning(tx);
      const period = await this.periods.assertWritablePeriodWithCutoverLock(tx, plan.agenda);
      await assertFreshMutationAuthority(tx, this.permissions, user.keycloakId, calendarPermission,
        ['SUPER_ADMIN'], ['WAKA_KURIKULUM']);
      const identity = { academicYear: period.academicYear, semester: period.semester };
      const nameKey = examRoomKey(name);
      if (nameKey.length > 240) throw new BadRequestException('Gunakan nama pola yang lebih pendek.');
      const startsOn = new Date(input.startsOn);
      const endsOn = input.endsOn ? new Date(input.endsOn) : period.endDate;
      if (startsOn < period.startDate || endsOn > period.endDate || startsOn > endsOn)
        throw new BadRequestException('Masa berlaku pola harus berada dalam semester yang dipilih.');
      const head = await tx.examRoomPattern.findUnique({ where: { id } });
      if ((!head && expectedRevision !== 0) || (head && (head.academicYear !== identity.academicYear || head.semester !== identity.semester)))
        throw new ConflictException('Pola sudah berubah. Periksa daftar pola periode ini.');
      const review = await this.inspect(tx, plan, period, true);
      if (review.version !== input.reviewVersion ||
          review.packages.some(({ status }) => status === 'different' || status === 'unavailable'))
        throw new ConflictException('Rencana berubah. Jalankan Periksa rencana lagi sebelum menyimpan pola.');
      const printLabels = review.identities.flatMap(({ studentId, number, seat }) => number || seat
        ? [{ studentId, ...(number && { number }), ...(seat && { seat }) }] : []);
      const layout = roomPatternLayout({ ...plan, printLabels }, review.classBySession);
      const selection = { id, name, startsOn: input.startsOn, endsOn: endsOn.toISOString().slice(0, 10),
        classCount: layout.classes.length };
      if (head) {
        const last = await tx.examRoomPatternRevision.findUniqueOrThrow({ where: {
          patternId_revision: { patternId: id, revision: head.revision },
        } });
        const same = name === last.name && startsOn.getTime() === last.startsOn.getTime() &&
          endsOn.getTime() === last.endsOn.getTime() && isDeepStrictEqual(layout, last.layout);
        if (same && (head.revision === expectedRevision ||
            (head.revision === expectedRevision + 1 && last.createdBy === user.keycloakId))) {
          return { ...selection, revision: head.revision };
        }
        if (head.revision !== expectedRevision) throw new ConflictException('Pola sudah diperbarui. Pilih lagi dari daftar pola.');
        const previous = roomPatternLayoutSchema.safeParse(last.layout);
        if (!previous.success || !isDeepStrictEqual(previous.data.classes.map(({ classId }) => classId),
            layout.classes.map(({ classId }) => classId)))
          throw new ConflictException('Pilih seluruh rombel pola untuk memperbaruinya, atau simpan sebagai pola baru.');
      }
      if (await tx.examRoomPattern.findFirst({ where: { ...identity, nameKey, id: { not: id } }, select: { id: true } }))
        throw new ConflictException('Nama pola sudah dipakai pada semester ini.');
      const revision = expectedRevision + 1;
      await tx.examRoomPattern.upsert({ where: { id }, create: { id, name, nameKey, revision, ...identity },
        update: { name, nameKey, revision } });
      await tx.examRoomPatternRevision.create({ data: { patternId: id, revision, name, startsOn, endsOn, layout, createdBy: user.keycloakId } });
      return { ...selection, revision };
    }, { timeout: 20_000 });
  }

  private async inspect(db: Prisma.TransactionClient, input: ExamAgendaDraftInput, period: AcademicPeriodIdentity, updatingPattern = false) {
    const { agenda, rooms, sessions, proctors } = input;
    const opensAt = new Date(agenda.opensAt), closesAt = new Date(agenda.closesAt);
    const roomKeys = rooms.map(({ room }) => examRoomKey(room));
    if (opensAt <= new Date() || roomKeys.some((key) => !key || key.length > 80) || new Set(roomKeys).size !== rooms.length)
      throw new ConflictException('Gunakan jam buka mendatang dan nama ruang yang berbeda.');
    assertExamWindowWithinSemester({ opensAt, closesAt }, period);
    if (input.pattern && !updatingPattern) await this.roomPattern(db, input.pattern, agenda, dayWib(agenda.opensAt));
    const checks = await this.packages(db, sessions.map(({ id, packageId }) => ({ sessionId: id, packageId })));
    const drafts = new Map(checks.flatMap(({ draft }) => draft ? [[draft.id, draft] as const] : []));
    const draftRows = [...drafts.values()];
    if (drafts.size !== sessions.length || new Set(draftRows.map(({ classId }) => classId)).size !== drafts.size ||
        draftRows.some((draft) => draft.academicYear !== agenda.academicYear || draft.semester !== agenda.semester))
      throw new ConflictException('Periksa ulang draf, paket, rombel, dan periode yang dipilih. Jadwal yang sudah ada tetap dapat diedit melalui daftar.');
    const grades = new Set(draftRows.map((draft) => draft.class?.grade));
    if (grades.size !== proctors.length || proctors.some(({ grade }) => !grades.has(grade)))
      throw new ConflictException('Pilih satu proktor per angkatan yang dipilih.');
    const seats = new Map(rooms.map((room) => [room.id, { room, count: 0 }]));
    const staffIds = [...new Set([...proctors.map(({ userId }) => userId), ...rooms.map(({ supervisorId }) => supervisorId)])];
    const intersect = { opensAt: { lt: closesAt }, closesAt: { gt: opensAt } };
    const [roster, staffCount, mandates, directSchedule] = await Promise.all([
      db.student.findMany({ where: { classId: { in: draftRows.flatMap(({ classId }) => classId ? [classId] : []) },
        deletedAt: null, status: 'active', user: { isActive: true, deletedAt: null } },
      select: { id: true, classId: true, nis: true, user: { select: { fullName: true } } }, take: 501 }),
      db.user.count({ where: { ...examStaffWhere, id: { in: staffIds } } }),
      db.examCohortProctor.findMany({ where: { userId: { in: proctors.map(({ userId }) => userId) }, agenda: intersect },
        select: { userId: true, grade: true, canTransfer: true, agenda: { select: { id: true, title: true, revision: true,
          academicYear: true, semester: true, opensAt: true, closesAt: true } } },
        orderBy: [{ agendaId: 'asc' }, { grade: 'asc' }] }),
      db.examSchedule.findFirst({ where: { ...intersect, publishedAt: { not: null }, cancelledAt: null, OR: [
        { participants: { some: { studentId: { in: sessions.flatMap(({ roomAssignments }) => roomAssignments.flatMap(({ studentIds }) => studentIds)) } } } },
        { proctors: { some: { userId: { in: proctors.map(({ userId }) => userId) } } } },
      ] }, select: { sessionId: true } }),
    ]);
    if (staffIds.length !== staffCount) throw new ConflictException('Gunakan petugas yang masih aktif.');
    if (directSchedule) throw new ConflictException('Peserta atau petugas sudah memiliki jadwal yang beririsan.');
    await Promise.all([
      assertNoExamRoomConflict(db, { opensAt, closesAt }, roomKeys, rooms.map(({ supervisorId }) => supervisorId)),
      assertNoDirectProctorConflict(db, { opensAt, closesAt }, proctors.map(({ userId }) => userId)),
    ]);
    const rosterById = new Map(roster.map(person => [person.id, person]));
    const nises = new Set(roster.map(person => roomWorkbookKey(person.nis)));
    const printLabels = new Map(input.printLabels?.map(row => [row.studentId, row]));
    const numbers = new Set<string>();
    const seatLabels = new Set<string>();
    const identities: Prisma.ExamParticipantPrintIdentityCreateManyInput[] = [];
    let participantCount = 0;
    for (const session of sessions) {
      const draft = drafts.get(session.id);
      for (const { slotId, studentIds } of session.roomAssignments) {
        const seat = seats.get(slotId);
        if (!seat || !draft?.classId || !draft.class || studentIds.some(id => rosterById.get(id)?.classId !== draft.classId))
          throw new ConflictException('Penempatan peserta berubah. Periksa lagi daftar rombel dan ruang.');
        seat.count += studentIds.length;
        participantCount += studentIds.length;
        for (const studentId of studentIds) {
          const person = rosterById.get(studentId)!;
          const label = printLabels.get(studentId);
          const number = label?.number && !nises.has(roomWorkbookKey(label.number)) ? label.number : null;
          const numberKey = number && roomWorkbookKey(number);
          const seatKey = label?.seat && slotId + ':' + roomWorkbookKey(label.seat);
          if ((numberKey && numbers.has(numberKey)) || (seatKey && seatLabels.has(seatKey)))
            throw new ConflictException('Nomor peserta atau kursi ganda. Periksa kembali pembagian ruang.');
          if (numberKey) numbers.add(numberKey);
          if (seatKey) seatLabels.add(seatKey);
          identities.push({ sessionId: session.id, studentId, nis: person.nis, fullName: person.user.fullName,
            className: draft.class.name, number, seat: label?.seat ?? null, originalRoomSlotId: slotId });
        }
      }
    }
    if (participantCount !== roster.length) throw new ConflictException('Tempatkan seluruh peserta aktif tepat sekali.');
    if ([...seats.values()].some(({ room, count }) => !count || count > room.capacity))
      throw new ConflictException('Pastikan setiap ruang digunakan dan kapasitasnya cukup.');
    const dependencies = mandates.length ? await db.examSchedule.findMany({
      where: { OR: mandates.map(({ agenda: source, grade }) => ({ agendaId: source.id,
        OR: [{ cohortGrade: grade }, { cohortGrade: null }] })) },
      select: { agendaId: true, cohortGrade: true, sessionId: true }, orderBy: { sessionId: 'asc' },
    }) : [];
    const conflicts = mandates.map(({ agenda: source, grade, userId, canTransfer }) => {
      const count = dependencies.filter((row) => row.agendaId === source.id &&
        (row.cohortGrade === grade || row.cohortGrade === null)).length;
      return { agendaId: source.id, title: source.title, revision: source.revision, grade, userId, canTransfer,
        from: new Date(Math.max(opensAt.getTime(), source.opensAt.getTime())).toISOString(),
        through: new Date(Math.min(closesAt.getTime(), source.closesAt.getTime())).toISOString(),
        count, removable: !count && source.opensAt > new Date() &&
          source.academicYear === agenda.academicYear && source.semester === agenda.semester };
    });
    const packages = checks.map(({ sessionId, status, package: pkg }) => ({ sessionId, status, package: pkg }));
    return { packages, conflicts, participantCount, roomCount: rooms.length, identities,
      classBySession: new Map(draftRows.flatMap(row => row.classId ? [[row.id, row.classId] as const] : [])),
      version: digest([input, checks.map(({ draft, content }) => [draft?.updatedAt, content]), conflicts, packages, identities]) };
  }

  private readAgenda(db: Prisma.TransactionClient, id: string) {
    return db.examAgenda.findUnique({ where: { id }, select: {
      title: true, opensAt: true, closesAt: true, academicYear: true, semester: true, revision: true,
      proctors: { select: { grade: true, userId: true, canTransfer: true }, orderBy: { grade: 'asc' } },
      slots: { select: { id: true, room: true, capacity: true, supervisorId: true }, orderBy: { id: 'asc' } },
      schedules: { select: { sessionId: true, packageId: true, opensAt: true, latestEntryAt: true, closesAt: true,
        publishedAt: true, cancelledAt: true, session: { select: { status: true } },
        participants: { select: { studentId: true, roomSlotId: true }, orderBy: { studentId: 'asc' } },
      }, orderBy: { sessionId: 'asc' } },
    } });
  }

  save({ version, reason, ...input }: SaveExamAgendaDraftInput, user: AuthUser) {
    return this.db.$transaction(async (tx) => {
      await lockExamPlanning(tx);
      for (const id of input.sessions.map(({ id }) => id).sort()) {
        await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${'assessment-session:' + id}, 0))`);
      }
      const period = await this.periods.assertWritablePeriodWithCutoverLock(tx, input.agenda);
      await assertFreshMutationAuthority(tx, this.permissions, user.keycloakId, calendarPermission,
        ['SUPER_ADMIN'], ['WAKA_KURIKULUM']);

      const requestHash = digest([input, version, reason]);
      const receipt = await tx.auditLog.findFirst({ where: { resourceType: receiptResource, resourceId: input.intentId,
        action: receiptAction, outcome: 'success' }, select: { metadata: true, actorId: true } });
      if (receipt) {
        const metadata = receipt.metadata;
        const state = await this.readAgenda(tx, input.intentId);
        if (receipt.actorId !== user.keycloakId || !metadata || typeof metadata !== 'object' || Array.isArray(metadata) ||
            metadata.requestHash !== requestHash || !state || metadata.stateHash !== digest(state))
          throw new ConflictException('Rencana sudah berubah. Periksa hasilnya di daftar jadwal.');
        return { agendaId: input.intentId, draftCount: state.schedules.length, replayed: true };
      }

      const review = await this.inspect(tx, input, period);
      if (review.version !== version) throw new ConflictException('Rencana berubah. Periksa ulang sebelum menyimpan.');
      if (review.packages.some(({ status }) => status === 'different' || status === 'unavailable'))
        throw new ConflictException('Pilih paket yang isi dan bobotnya sesuai dengan draf.');
      if (review.conflicts.some(({ removable }) => !removable) || (review.conflicts.length > 0 && !reason))
        throw new ConflictException('Selesaikan benturan proktor pada ringkasan sebelum menyimpan.');
      if (await tx.examAgenda.findUnique({ where: { id: input.intentId }, select: { id: true } }))
        throw new ConflictException('Rencana sudah memiliki agenda. Periksa daftar jadwal.');
      for (const { agendaId, grade } of review.conflicts) {
        await tx.examCohortProctor.delete({ where: { agendaId_grade: { agendaId, grade } } });
      }
      const sources = [...new Set(review.conflicts.map(({ agendaId }) => agendaId))];
      if (sources.length) await tx.examAgenda.updateMany({ where: { id: { in: sources } }, data: { revision: { increment: 1 } } });
      const agenda = await this.operations.createAgenda(input.agenda, user, tx, input.intentId);
      if (input.pattern) await tx.examAgenda.update({ where: { id: agenda.id },
        data: { roomPatternId: input.pattern.id, roomPatternRevision: input.pattern.revision } });
      for (const proctor of input.proctors) await this.operations.assignCohort(agenda.id, proctor, user, tx);
      const window = { opensAt: input.agenda.opensAt, closesAt: input.agenda.closesAt };
      const slots = new Map<string, string>();
      for (const { id, ...room } of input.rooms) {
        const saved = await this.operations.createSlot({ ...room, ...window, agendaId: agenda.id }, user, tx);
        slots.set(id, saved.id);
      }
      for (const { id, packageId, roomAssignments } of input.sessions) {
        const preparedPrintIdentities = review.identities.filter(identity => identity.sessionId === id).map(identity => {
          const slotId = slots.get(identity.originalRoomSlotId);
          if (!slotId) throw new ConflictException('Ruang untuk identitas cetak belum tersedia.');
          return { ...identity, originalRoomSlotId: slotId };
        });
        await this.exams.plan(id, { packageId, ...window, latestEntryAt: input.latestEntryAt, agendaId: agenda.id,
          roomAssignments: roomAssignments.map(({ slotId, studentIds }) => ({
            slotId: slots.get(slotId) ?? slotId, studentIds,
          })) }, user, tx, { preparedPrintIdentities });
      }
      const state = await this.readAgenda(tx, agenda.id);
      await tx.auditLog.create({ data: { actorId: user.keycloakId, actorRoles: user.roles, action: receiptAction,
        resourceType: receiptResource, resourceId: agenda.id, method: 'POST', path: '/exam-schedule/operations/agenda-drafts',
        statusCode: 201, outcome: 'success', metadata: { requestHash, stateHash: digest(state), reason: reason ?? null,
          before: review.conflicts.map(({ agendaId, grade, userId, canTransfer }) => ({ agendaId, grade, userId, canTransfer })),
          after: input.proctors, draftCount: input.sessions.length, participantCount: review.participantCount } } });
      return { agendaId: agenda.id, draftCount: input.sessions.length, replayed: false };
    }, { timeout: 20_000 });
  }
}
