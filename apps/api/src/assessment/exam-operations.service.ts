import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { AuthUser } from '@smk/auth';
import { createHash } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { PermissionsService } from '../permissions/permissions.service';
import { AcademicPeriodService, type AcademicPeriodIdentity } from '../academic-period/academic-period.service';
import { getSchoolDate } from '../common/helpers/school-date.helper';
import { acquireIdentityMutationLock, assertFreshMutationAuthority } from '../common/helpers/identity-mutation-lock';
import type { CohortProctorInput, DeleteExamAgendaInput, EditExamAgendaInput, ExamAgendaInput, ExamAttendanceInput, ExamParticipantIncidentInput, ExamSchoolPeriodInput, ExamSlotInput } from './exam-contract';

export const examRoomKey = (room: string) => room.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');

export const examStaffWhere = {
  isActive: true, deletedAt: null, staff: { is: { deletedAt: null } },
  role: { in: ['GURU', 'TATA_USAHA'] },
} satisfies Prisma.UserWhereInput;

export function lockExamPlanning(tx: Prisma.TransactionClient) {
  return tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('exam-schedule:planning', 0))`;
}

type ExamTimeRange = { opensAt: Date; closesAt: Date };

export function assertExamWindowWithinSemester({ opensAt, closesAt }: ExamTimeRange,
  period: Pick<AcademicPeriodIdentity, 'startDate' | 'endDate'>) {
  if (getSchoolDate(opensAt) < period.startDate || getSchoolDate(new Date(closesAt.getTime() - 1)) > period.endDate)
    throw new BadRequestException('Waktu agenda harus berada dalam semester yang sama.');
}

export async function assertNoExamRoomConflict(db: Prisma.TransactionClient, window: ExamTimeRange,
  roomKeys: string[], supervisorIds: string[], omitSlotId?: string) {
  const overlap = { opensAt: { lt: window.closesAt }, closesAt: { gt: window.opensAt } };
  const [slot, directExam] = await Promise.all([
    db.examRoomSlot.findFirst({ where: { ...overlap, ...(omitSlotId ? { id: { not: omitSlotId } } : {}),
      OR: [{ roomKey: { in: roomKeys } }, { supervisorId: { in: supervisorIds } }],
    }, select: { id: true } }),
    db.examSchedule.findFirst({ where: { ...overlap, agendaId: null, publishedAt: { not: null }, cancelledAt: null,
      OR: [{ roomKey: { in: roomKeys } }, { proctors: { some: { userId: { in: supervisorIds } } } }],
    }, select: { sessionId: true } }),
  ]);
  if (slot || directExam) throw new ConflictException('Ruang fisik atau Pengawas Ruang sudah digunakan pada waktu tersebut.');
}

export async function assertNoDirectProctorConflict(tx: Prisma.TransactionClient, window: ExamTimeRange, userIds: string[]) {
  if (!userIds.length) return;
  const conflict = await tx.examSchedule.findFirst({ where: {
    agendaId: null, cancelledAt: null, session: { status: { in: ['draft', 'active'] } },
    opensAt: { lt: window.closesAt }, closesAt: { gt: window.opensAt },
    proctors: { some: { userId: { in: userIds } } },
  }, select: { sessionId: true } });
  if (conflict) throw new ConflictException('Proktor sudah ditugaskan pada jadwal langsung yang beririsan.');
}

export async function assertNoAgendaProctorConflict(tx: Prisma.TransactionClient, window: ExamTimeRange, userIds: string[]) {
  const conflict = await tx.examCohortProctor.findFirst({ where: {
    userId: { in: userIds }, agenda: { opensAt: { lt: window.closesAt }, closesAt: { gt: window.opensAt } },
  }, select: { agendaId: true } });
  if (conflict) throw new ConflictException('Proktor sudah ditugaskan pada agenda yang beririsan.');
}

export async function canRecoverExamDevice(db: Prisma.TransactionClient, permissions: PermissionsService,
  keycloakId: string, schedule: { agendaId: string | null; cohortGrade: number | null }) {
  const role = await permissions.getAuthoritativePrimaryRole(keycloakId, db);
  if (!role) return false;
  if ((role === 'SUPER_ADMIN' || (await permissions.getActivePositionCodes(keycloakId, undefined, db)).has('WAKA_KURIKULUM')) &&
    await permissions.hasFreshPermission(keycloakId, 'academic.schedule.edit', db)) return true;
  return Boolean(schedule.agendaId && schedule.cohortGrade && await db.examCohortProctor.findFirst({ where: {
    agendaId: schedule.agendaId, grade: schedule.cohortGrade, canTransfer: true,
    user: { keycloakId, ...examStaffWhere },
  }, select: { userId: true } }));
}

const STAFF_PAGE_SIZE = 30;
const academicsRoles = ['SUPER_ADMIN', 'WAKA_KURIKULUM', 'KEPALA_SEKOLAH'];
const canReadSchool = (user: AuthUser) => user.roles.some((role) => academicsRoles.includes(role));
const incidentSelect = {
  id: true, slotId: true, reason: true, createdAt: true, decision: true, decisionNote: true, resolvedAt: true,
} satisfies Prisma.ExamRoomIncidentSelect;
const incidentSelectForParticipant = {
  id: true, kind: true, reason: true, createdAt: true, decisionNote: true, resolvedAt: true,
} satisfies Prisma.ExamIncidentSelect;
const agendaSelect = {
  id: true, title: true, academicYear: true, semester: true, opensAt: true, closesAt: true,
  revision: true,
} satisfies Prisma.ExamAgendaSelect;
type Agenda = Prisma.ExamAgendaGetPayload<{ select: typeof agendaSelect }>;
const agendaCleanupSelect = {
  _count: { select: { schedules: true } },
  slots: { orderBy: { id: 'asc' }, select: {
    id: true, room: true, capacity: true, opensAt: true, closesAt: true, supervisorId: true, readyAt: true,
    _count: { select: { assignments: true, incidents: true } },
  } },
  proctors: { orderBy: { grade: 'asc' }, select: { grade: true, userId: true, canTransfer: true } },
} satisfies Prisma.ExamAgendaSelect;

function agendaSnapshot(agenda: Agenda) {
  return { id: agenda.id, title: agenda.title, academicYear: agenda.academicYear, semester: agenda.semester,
    opensAt: agenda.opensAt.toISOString(), closesAt: agenda.closesAt.toISOString(), revision: agenda.revision };
}

function agendaVersion(value: object) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
const slotSelect = {
  id: true, room: true, opensAt: true, closesAt: true, capacity: true, supervisorId: true, readyAt: true,
  agendaId: true, supervisor: { select: { fullName: true, isActive: true, deletedAt: true,
    staff: { select: { deletedAt: true } } } },
} satisfies Prisma.ExamRoomSlotSelect;

@Injectable()
export class ExamOperationsService {
  constructor(private readonly db: PrismaService, private readonly permissions: PermissionsService,
    private readonly periods: AcademicPeriodService) {}

  private assertManager(tx: Prisma.TransactionClient, user: AuthUser) {
    return assertFreshMutationAuthority(tx, this.permissions, user.keycloakId,
      'academic.schedule.edit', ['SUPER_ADMIN'], ['WAKA_KURIKULUM']);
  }

  private async audit(tx: Prisma.TransactionClient, user: AuthUser, id: string, action: string,
    metadata: Prisma.InputJsonValue, method = 'POST') {
    return tx.auditLog.create({ data: { action, actorId: user.keycloakId, actorRoles: user.roles,
      resourceId: id, resourceType: 'ExamOperations', method, path: '/exam-schedule/operations',
      statusCode: 200, outcome: 'success', metadata } });
  }

  private async getAgenda(tx: Prisma.TransactionClient, id: string) {
    const agenda = await tx.examAgenda.findUnique({ where: { id }, select: agendaSelect });
    if (!agenda) throw new NotFoundException('Agenda ujian tidak ditemukan.');
    return agenda;
  }

  private async assertStaff(tx: Prisma.TransactionClient, userId: string) {
    if (!await tx.user.findFirst({ where: { id: userId, ...examStaffWhere }, select: { id: true } }))
      throw new BadRequestException('Pilih staf aktif yang berwenang.');
  }

  async schoolPeriods(day: string, user: AuthUser) {
    if (!canReadSchool(user)) throw new ForbiddenException('Periode sekolah tersedia untuk petugas akademik.');
    const date = new Date(day);
    const rows = await this.db.academicCalendar.findMany({
      where: { type: 'exam', kbmSuspended: true, academicYear: { startDate: { lte: date }, endDate: { gte: date } } },
      select: { id: true, name: true, startDate: true, endDate: true, updatedAt: true },
      orderBy: [{ startDate: 'desc' }, { id: 'asc' }], take: 101,
    });
    if (rows.length > 100) throw new ConflictException('Terlalu banyak periode pada tahun ajaran ini.');
    return { day, canManage: user.roles.includes('SUPER_ADMIN') || (user.roles.includes('WAKA_KURIKULUM') &&
      await this.permissions.hasFreshPermission(user.keycloakId, 'academic.schedule.edit', this.db)), rows };
  }

  async saveSchoolPeriod(input: ExamSchoolPeriodInput, user: AuthUser, id?: string) {
    return this.db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('school:calendar:mutation'))`;
      const start = new Date(input.start), end = new Date(input.end);
      const context = await this.periods.assertWritableDateWithCutoverLock(tx, start);
      if (end > context.endDate) throw new BadRequestException('Periode ujian harus berada dalam satu semester.');
      await this.assertManager(tx, user);
      const today = getSchoolDate();
      const previous = id ? await tx.academicCalendar.findFirst({ where: { id, type: 'exam', kbmSuspended: true } }) : null;
      if (id && !previous) throw new NotFoundException('Periode ujian tidak ditemukan.');
      if (previous && (input.expectedUpdatedAt !== previous.updatedAt.toISOString() || previous.academicYearId !== context.academicYearId))
        throw new ConflictException('Periode berubah. Muat ulang dan periksa tanggal.');
      if (!previous || previous.startDate > today) {
        if (start <= today) throw new BadRequestException('Pilih tanggal mulai setelah hari ini (WIB).');
      } else if (previous.endDate < today || start.getTime() !== previous.startDate.getTime() || end < today) {
        throw new ConflictException('Tanggal yang sudah berlaku harus tetap utuh. Ubah batas akhir yang masih berlaku.');
      }
      if (await tx.academicCalendar.findFirst({ where: {
        ...(id ? { id: { not: id } } : {}), type: 'exam', kbmSuspended: true,
        startDate: { lte: end }, endDate: { gte: start },
      }, select: { id: true } })) throw new ConflictException('Periode ini bertumpang tindih dengan periode ujian lain.');
      const data = { name: input.name, startDate: start, endDate: end, type: 'exam' as const,
        kbmSuspended: true, academicYearId: context.academicYearId };
      const saved = id ? await tx.academicCalendar.update({ where: { id }, data }) : await tx.academicCalendar.create({ data });
      await this.audit(tx, user, saved.id, id ? 'exam.school-period.revise' : 'exam.school-period.publish', {
        reason: input.reason,
        before: previous ? { start: previous.startDate.toISOString(), end: previous.endDate.toISOString(), name: previous.name } : null,
        after: { start: input.start, end: input.end, name: input.name },
      });
      return { id: saved.id, name: saved.name, startDate: saved.startDate, endDate: saved.endDate, updatedAt: saved.updatedAt };
    });
  }

  async agendas(day: string, user: AuthUser) {
    const start = new Date(day + 'T00:00:00+07:00');
    const end = new Date(start.getTime() + 86_400_000);
    const identity = { keycloakId: user.keycloakId, ...examStaffWhere };
    return this.db.examAgenda.findMany({ where: {
      opensAt: { lt: end }, closesAt: { gt: start },
      ...(canReadSchool(user) ? {} : { OR: [
        { proctors: { some: { user: identity } } },
        { slots: { some: { opensAt: { lt: end }, closesAt: { gt: start }, supervisor: identity } } },
      ] }),
    }, select: { ...agendaSelect, proctors: { where: canReadSchool(user) ? {} : { user: identity },
      select: { grade: true } } }, orderBy: [{ opensAt: 'asc' }, { id: 'asc' }], take: 60 });
  }

  async createAgenda(input: ExamAgendaInput, user: AuthUser, transaction?: Prisma.TransactionClient, id?: string) {
    const create = async (tx: Prisma.TransactionClient) => {
      await lockExamPlanning(tx);
      await this.periods.assertWritablePeriodWithCutoverLock(tx, input);
      await this.assertManager(tx, user);
      const { opensAt, closesAt, ...values } = input;
      if (Date.parse(closesAt) <= Date.now()) throw new BadRequestException('Agenda sudah lewat.');
      const result = await tx.examAgenda.create({ data: { id, ...values, opensAt: new Date(opensAt), closesAt: new Date(closesAt) },
        select: agendaSelect });
      await this.audit(tx, user, result.id, 'exam.agenda.create', input);
      return result;
    };
    return transaction ? create(transaction) : this.db.$transaction(create);
  }

  private async agendaCleanup(db: Prisma.TransactionClient, agenda: Agenda) {
    const setup = await db.examAgenda.findUnique({ where: { id: agenda.id }, select: agendaCleanupSelect });
    if (!setup) throw new NotFoundException('Agenda ujian tidak ditemukan.');
    const hasHistory = setup._count.schedules > 0 || setup.slots.some(({ readyAt, _count }) =>
      readyAt || _count.assignments || _count.incidents);
    const priorReadiness = !hasHistory && setup.slots.length > 0 && await db.auditLog.findFirst({
      where: { resourceType: 'ExamOperations', resourceId: { in: setup.slots.map(({ id }) => id) },
        action: 'exam.room.ready', outcome: 'success' },
      select: { id: true },
    });
    const reason = hasHistory || priorReadiness
      ? 'Agenda memiliki jadwal atau riwayat ruang. Agenda harus dipertahankan.'
      : agenda.opensAt <= new Date() ? 'Agenda sudah mulai. Riwayatnya harus dipertahankan.' : null;
    return {
      version: agendaVersion({ agenda: agendaSnapshot(agenda), setup }),
      reason,
      rooms: setup.slots.length,
      proctors: setup.proctors.length,
    };
  }

  async agendaManagement(agendaId: string, user: AuthUser) {
    return this.db.$transaction(async (tx) => {
      await lockExamPlanning(tx);
      await this.assertManager(tx, user);
      const agenda = await this.getAgenda(tx, agendaId);
      return { agenda, editVersion: agendaVersion(agendaSnapshot(agenda)),
        canChangeWindow: agenda.opensAt > new Date(), removal: await this.agendaCleanup(tx, agenda) };
    });
  }

  async editAgenda(agendaId: string, input: EditExamAgendaInput, user: AuthUser) {
    return this.db.$transaction(async (tx) => {
      await lockExamPlanning(tx);
      const previous = await this.getAgenda(tx, agendaId);
      const period = await this.periods.assertWritablePeriodWithCutoverLock(tx, previous);
      await this.assertManager(tx, user);
      const before = agendaSnapshot(previous);
      if (agendaVersion(before) !== input.version) throw new ConflictException('Agenda berubah. Muat ulang sebelum menyimpan.');

      const opensAt = new Date(input.opensAt);
      const closesAt = new Date(input.closesAt);
      if (opensAt.getTime() !== previous.opensAt.getTime() || closesAt.getTime() !== previous.closesAt.getTime()) {
        const now = new Date();
        if (previous.opensAt <= now || opensAt <= now)
          throw new ConflictException('Waktu hanya bisa diubah untuk agenda yang belum mulai, dengan jam mulai mendatang.');
        assertExamWindowWithinSemester({ opensAt, closesAt }, period);

        const outsideWindow = { OR: [{ opensAt: { lt: opensAt } }, { closesAt: { gt: closesAt } }] };
        const [room, schedule, proctor] = await Promise.all([
          tx.examRoomSlot.findFirst({ where: { agendaId, ...outsideWindow }, select: { id: true } }),
          tx.examSchedule.findFirst({ where: { agendaId, ...outsideWindow }, select: { sessionId: true } }),
          tx.examCohortProctor.findFirst({ where: {
            agendaId: { not: agendaId },
            agenda: { opensAt: { lt: closesAt }, closesAt: { gt: opensAt } },
            user: { examCohorts: { some: { agendaId } } },
          }, select: { userId: true } }),
        ]);
        if (room || schedule) throw new ConflictException('Jam baru harus mencakup seluruh jadwal dan pemakaian ruang agenda.');
        if (proctor) throw new ConflictException('Jam baru bertabrakan dengan penugasan Proktor pada agenda lain.');
        const assigned = await tx.examCohortProctor.findMany({ where: { agendaId }, select: { userId: true } });
        await assertNoDirectProctorConflict(tx, { opensAt, closesAt }, assigned.map(({ userId }) => userId));
        if (previous.opensAt <= new Date() || opensAt <= new Date())
          throw new ConflictException('Jam mulai sudah tercapai. Muat ulang agenda.');
      }

      const updated = await tx.examAgenda.update({ where: { id: agendaId },
        data: { title: input.title, opensAt, closesAt, revision: { increment: 1 } }, select: agendaSelect });
      await this.audit(tx, user, agendaId, 'exam.agenda.edit', { before, after: agendaSnapshot(updated), reason: input.reason }, 'PUT');
      return updated;
    });
  }

  async deleteAgenda(agendaId: string, input: DeleteExamAgendaInput, user: AuthUser) {
    return this.db.$transaction(async (tx) => {
      await lockExamPlanning(tx);
      const agenda = await this.getAgenda(tx, agendaId);
      await this.periods.assertWritablePeriodWithCutoverLock(tx, agenda);
      await this.assertManager(tx, user);
      const cleanup = await this.agendaCleanup(tx, agenda);
      if (cleanup.reason) throw new ConflictException(cleanup.reason);
      if (cleanup.version !== input.version) throw new ConflictException('Agenda atau penugasan berubah. Muat ulang sebelum menghapus.');

      await tx.examCohortProctor.deleteMany({ where: { agendaId } });
      await tx.examRoomSlot.deleteMany({ where: { agendaId } });
      await tx.examAgenda.delete({ where: { id: agendaId } });
      await this.audit(tx, user, agendaId, 'exam.agenda.delete', {
        before: agendaSnapshot(agenda), removedRooms: cleanup.rooms, removedProctors: cleanup.proctors, reason: input.reason,
      }, 'DELETE');
      return { id: agendaId, deleted: true };
    });
  }

  async assignCohort(agendaId: string, input: CohortProctorInput, user: AuthUser, transaction?: Prisma.TransactionClient) {
    const assign = async (tx: Prisma.TransactionClient) => {
      await lockExamPlanning(tx);
      const agenda = await this.getAgenda(tx, agendaId);
      await this.periods.assertWritablePeriodWithCutoverLock(tx, agenda);
      await this.assertManager(tx, user);
      if (agenda.closesAt <= new Date()) throw new ConflictException('Agenda sudah selesai.');
      await this.assertStaff(tx, input.userId);
      const overlap = await tx.examCohortProctor.findFirst({ where: { userId: input.userId,
        OR: [{ agendaId, grade: { not: input.grade } }, { agendaId: { not: agendaId },
          agenda: { opensAt: { lt: agenda.closesAt }, closesAt: { gt: agenda.opensAt } } }],
      }, select: { grade: true } });
      if (overlap) throw new ConflictException('Proktor sudah ditugaskan pada angkatan atau agenda yang beririsan.');
      await assertNoDirectProctorConflict(tx, agenda, [input.userId]);
      const key = { agendaId, grade: input.grade };
      const before = await tx.examCohortProctor.findUnique({ where: { agendaId_grade: key },
        select: { userId: true, canTransfer: true } });
      const after = await tx.examCohortProctor.upsert({
        where: { agendaId_grade: key }, create: { agendaId, ...input },
        update: { userId: input.userId, canTransfer: input.canTransfer },
        select: { grade: true, userId: true, canTransfer: true },
      });
      await tx.examAgenda.update({ where: { id: agendaId }, data: { revision: { increment: 1 } }, select: { id: true } });
      await this.audit(tx, user, agendaId, 'exam.cohort.assign', { grade: input.grade, before, after });
      return after;
    };
    return transaction ? assign(transaction) : this.db.$transaction(assign);
  }

  async createSlot(input: ExamSlotInput, user: AuthUser, transaction?: Prisma.TransactionClient) {
    const create = async (tx: Prisma.TransactionClient) => {
      await lockExamPlanning(tx);
      const agenda = await this.getAgenda(tx, input.agendaId);
      await this.periods.assertWritablePeriodWithCutoverLock(tx, agenda);
      await this.assertManager(tx, user);
      const opensAt = new Date(input.opensAt);
      const closesAt = new Date(input.closesAt);
      if (opensAt <= new Date() || opensAt < agenda.opensAt || closesAt > agenda.closesAt)
        throw new BadRequestException('Waktu ruang harus mendatang dan berada di dalam agenda.');
      const roomKey = examRoomKey(input.room);
      if (!roomKey || roomKey.length > 80) throw new BadRequestException('Nama ruang tidak valid.');
      await this.assertStaff(tx, input.supervisorId);
      await assertNoExamRoomConflict(tx, { opensAt, closesAt }, [roomKey], [input.supervisorId]);
      const result = await tx.examRoomSlot.create({ data: { ...input, opensAt, closesAt, roomKey }, select: slotSelect });
      await tx.examAgenda.update({ where: { id: input.agendaId }, data: { revision: { increment: 1 } }, select: { id: true } });
      await this.audit(tx, user, result.id, 'exam.room.create', { agendaId: agenda.id, roomKey, capacity: input.capacity });
      return result;
    };
    return transaction ? create(transaction) : this.db.$transaction(create);
  }

  async replaceSupervisor(slotId: string, supervisorId: string, user: AuthUser) {
    return this.db.$transaction(async (tx) => {
      await lockExamPlanning(tx);
      const slot = await tx.examRoomSlot.findUnique({ where: { id: slotId }, include: { agenda: true } });
      if (!slot) throw new NotFoundException('Ruang ujian tidak ditemukan.');
      await this.periods.assertWritablePeriodWithCutoverLock(tx, slot.agenda);
      await this.assertManager(tx, user);
      if (slot.closesAt <= new Date()) throw new ConflictException('Pemakaian ruang sudah selesai.');
      if (slot.supervisorId === supervisorId) return tx.examRoomSlot.findUniqueOrThrow({ where: { id: slotId }, select: slotSelect });
      await this.assertStaff(tx, supervisorId);
      await assertNoExamRoomConflict(tx, slot, [slot.roomKey], [supervisorId], slotId);
      const result = await tx.examRoomSlot.update({ where: { id: slotId }, data: { supervisorId, readyAt: null }, select: slotSelect });
      await tx.examAgenda.update({ where: { id: slot.agendaId }, data: { revision: { increment: 1 } }, select: { id: true } });
      await this.audit(tx, user, slotId, 'exam.room.handover', { before: slot.supervisorId, after: supervisorId });
      return result;
    });
  }

  async searchStaff({ q, cursor }: { q: string; cursor?: string }, user: AuthUser) {
    const admin = user.roles.includes('SUPER_ADMIN');
    if (!admin && !await this.permissions.hasFreshPermission(user.keycloakId, 'academic.schedule.edit', this.db))
      throw new ForbiddenException('Pencarian petugas memerlukan izin pengelolaan jadwal.');
    const rows = await this.db.user.findMany({
      where: { ...examStaffWhere, ...(q ? { fullName: { contains: q, mode: 'insensitive' } } : {}) },
      select: { id: true, fullName: true },
      orderBy: [{ fullName: 'asc' }, { id: 'asc' }],
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      take: STAFF_PAGE_SIZE + 1,
    });
    const page = rows.slice(0, STAFF_PAGE_SIZE);
    return { rows: page, nextCursor: rows.length > STAFF_PAGE_SIZE ? page.at(-1)?.id : null };
  }

  async roster(sessionId: string, user: AuthUser) {
    return this.db.$transaction(async (tx) => {
      await this.assertManager(tx, user);
      const session = await tx.assessmentSession.findFirst({ where: {
        id: sessionId, status: 'draft', purpose: 'regular', type: 'sumatif', classId: { not: null },
      }, select: { classId: true } });
      if (!session?.classId) throw new NotFoundException('Draf ujian berkelas tidak tersedia.');
      return tx.student.findMany({ where: { classId: session.classId, status: 'active', deletedAt: null,
        user: { isActive: true, deletedAt: null } }, select: { id: true, nis: true, user: { select: { fullName: true } } },
        orderBy: [{ user: { fullName: 'asc' } }, { id: 'asc' }], take: 501 });
    });
  }

  async overview(agendaId: string, day: string, user: AuthUser) {
    const start = new Date(day + 'T00:00:00+07:00');
    const end = new Date(start.getTime() + 86_400_000);
    const identity = { keycloakId: user.keycloakId, ...examStaffWhere };
    const agenda = await this.getAgenda(this.db, agendaId);
    const school = canReadSchool(user);
    const mandates = await this.db.examCohortProctor.findMany({ where: { agendaId,
      ...(school ? {} : { user: identity }) },
      select: { grade: true, canTransfer: true, user: { select: { id: true, fullName: true } } } });
    const ownMandate = school ? await this.db.examCohortProctor.findFirst({ where: { agendaId, user: identity },
      select: { grade: true, canTransfer: true } }) : mandates[0];
    const ownGrade = school ? undefined : ownMandate?.grade;
    const transferGrade = ownMandate?.canTransfer ? ownMandate.grade : null;
    const windows = { opensAt: { lt: end }, closesAt: { gt: start } };
    const slots = await this.db.examRoomSlot.findMany({ where: { agendaId, ...windows,
      ...(school ? {} : { OR: [{ supervisor: identity }, ...(ownGrade ? [{ assignments: { some: {
        schedule: { agendaId, cohortGrade: ownGrade, publishedAt: { not: null }, cancelledAt: null },
      } } }] : [])] }),
    }, select: {
      ...slotSelect,
      supervisor: { select: { ...slotSelect.supervisor.select, keycloakId: true, role: true } },
      incidents: { select: incidentSelect, orderBy: { createdAt: 'desc' }, take: 5 },
    },
      orderBy: [{ opensAt: 'asc' }, { room: 'asc' }, { id: 'asc' }], take: 120 });
    if (!school && !mandates.length && !slots.length) throw new NotFoundException('Agenda tidak tersedia untuk penugasan Anda.');
    // Aggregate rows only. Individual names and responses stay behind room detail.
    const counts = slots.length ? await this.db.$queryRaw<{
      slotId: string; grade: number; registered: number; working: number; submitted: number;
    }[]>(Prisma.sql`
      SELECT ep.room_slot_id AS "slotId", es.cohort_grade AS grade, count(*)::int AS registered,
        count(*) FILTER (WHERE ar.started_at IS NOT NULL AND ar.submitted_at IS NULL)::int AS working,
        count(*) FILTER (WHERE ar.submitted_at IS NOT NULL)::int AS submitted
      FROM academic.exam_participants ep
      JOIN academic.exam_schedules es ON es.session_id = ep.session_id
      LEFT JOIN academic.assessment_responses ar ON ar.session_id = ep.session_id AND ar.student_id = ep.student_id
      WHERE es.agenda_id = ${agendaId}::uuid AND es.published_at IS NOT NULL AND es.cancelled_at IS NULL
        AND ep.room_slot_id IN (${Prisma.join(slots.map(({ id }) => Prisma.sql`${id}::uuid`))})
      GROUP BY ep.room_slot_id, es.cohort_grade
    `) : [];
    const bySlot = new Map<string, typeof counts>();
    for (const row of counts) {
      const group = bySlot.get(row.slotId) ?? [];
      group.push(row);
      bySlot.set(row.slotId, group);
    }
    const canManage = user.roles.includes('SUPER_ADMIN') || (user.roles.includes('WAKA_KURIKULUM') &&
      await this.permissions.hasFreshPermission(user.keycloakId, 'academic.schedule.edit', this.db));
    return { agenda, ownGrade, transferGrade, mandates, canManage, asOf: new Date(), slots: slots.map(({ supervisor, ...slot }) => {
      const supervisorActive = supervisor.isActive && !supervisor.deletedAt && supervisor.staff?.deletedAt === null &&
        examStaffWhere.role.in.some((role) => role === supervisor.role);
      const isSupervisor = supervisorActive && supervisor.keycloakId === user.keycloakId;
      const groups = bySlot.get(slot.id) ?? [];
      return { ...slot, supervisorName: supervisor.fullName, supervisorActive,
        readyAllowed: isSupervisor, canReport: isSupervisor, mixed: groups.length > 1,
        canReadParticipants: school || isSupervisor || Boolean(ownGrade && groups.some(({ grade }) => grade === ownGrade)),
        groups: school || isSupervisor ? groups : groups.filter(({ grade }) => grade === ownGrade) };
    }) };
  }

  async roomDetail(slotId: string, user: AuthUser) {
    const slot = await this.db.examRoomSlot.findUnique({ where: { id: slotId }, select: {
      id: true, agendaId: true, opensAt: true, closesAt: true,
    } });
    if (!slot) throw new NotFoundException('Ruang tidak tersedia.');
    const school = canReadSchool(user);
    const mandate = await this.db.examCohortProctor.findFirst({ where: { agendaId: slot.agendaId,
      user: { keycloakId: user.keycloakId, ...examStaffWhere } }, select: { grade: true, canTransfer: true } });
    const supervisor = await this.db.examRoomSlot.count({ where: { id: slotId,
      supervisor: { keycloakId: user.keycloakId, ...examStaffWhere } } }) === 1;
    if (!school && !mandate && !supervisor) throw new NotFoundException('Rincian peserta hanya tersedia sesuai penugasan.');
    const rows = await this.db.$queryRaw<{
      sessionId: string; studentId: string; fullName: string; title: string; className: string; grade: number;
      startedAt: Date | null; submittedAt: Date | null; lastSavedAt: Date | null;
      lastHeartbeatAt: Date | null; lateSubmissionStatus: string | null; deviceVersion: number;
      attendanceStatus: string | null; attendanceRevision: number; answeredCount: number | null; questionCount: number;
    }[]>(Prisma.sql`
      SELECT ep.session_id AS "sessionId", ep.student_id AS "studentId", u.full_name AS "fullName",
        a.title, c.name AS "className", es.cohort_grade AS grade, ep.device_version AS "deviceVersion",
        ar.started_at AS "startedAt", ar.submitted_at AS "submittedAt", ar.last_saved_at AS "lastSavedAt",
        ar.last_heartbeat_at AS "lastHeartbeatAt", ar.late_submission_status AS "lateSubmissionStatus",
        ep.attendance_status::text AS "attendanceStatus", ep.attendance_revision AS "attendanceRevision",
        ar.answered_count AS "answeredCount",
        CASE WHEN jsonb_typeof(a.questions) = 'array' THEN jsonb_array_length(a.questions) ELSE 0 END AS "questionCount"
      FROM academic.exam_participants ep
      JOIN academic.exam_schedules es ON es.session_id = ep.session_id
      JOIN academic.assessment_sessions a ON a.id = ep.session_id
      JOIN academic.classes c ON c.id = a.class_id
      JOIN student.students st ON st.id = ep.student_id
      JOIN auth.users u ON u.id = st.user_id
      LEFT JOIN academic.assessment_responses ar ON ar.session_id = ep.session_id AND ar.student_id = ep.student_id
      WHERE ep.room_slot_id = ${slotId}::uuid AND es.agenda_id = ${slot.agendaId}::uuid
        AND es.published_at IS NOT NULL AND es.cancelled_at IS NULL
        ${!school ? Prisma.sql`AND (
          EXISTS (SELECT 1 FROM academic.exam_room_slots slot JOIN auth.users supervisor ON supervisor.id = slot.supervisor_id
            JOIN school.staff staff ON staff.user_id = supervisor.id
            WHERE slot.id = ep.room_slot_id AND supervisor.keycloak_id = ${user.keycloakId}::uuid
              AND supervisor.role IN ('GURU', 'TATA_USAHA') AND supervisor.is_active AND supervisor.deleted_at IS NULL AND staff.deleted_at IS NULL)
          OR EXISTS (SELECT 1 FROM academic.exam_cohort_proctors cp JOIN auth.users proctor ON proctor.id = cp.user_id
            JOIN school.staff stf ON stf.user_id = proctor.id
            WHERE cp.agenda_id = es.agenda_id AND cp.grade = es.cohort_grade
              AND proctor.keycloak_id = ${user.keycloakId}::uuid AND proctor.role IN ('GURU', 'TATA_USAHA')
              AND proctor.is_active AND proctor.deleted_at IS NULL AND stf.deleted_at IS NULL))` : Prisma.empty}
      ORDER BY c.name, u.full_name, ep.student_id
    `);
    if (!school && !supervisor && !rows.length) throw new NotFoundException('Ruang tidak memuat peserta dalam penugasan Anda.');
    const now = new Date();
    const participants = rows.map((row) => ({
      ...row, canTransfer: mandate?.canTransfer === true && row.grade === mandate.grade,
    }));
    return { rows: participants, canTransfer: participants.some((row) => row.canTransfer),
      canMarkAttendance: supervisor && slot.opensAt <= now && now < slot.closesAt, asOf: now };
  }

  async markParticipantAttendance(slotId: string, sessionId: string, studentId: string, input: ExamAttendanceInput, user: AuthUser) {
    return this.db.$transaction(async (tx) => {
      await lockExamPlanning(tx);
      const schedule = await tx.examSchedule.findFirst({ where: { sessionId, publishedAt: { not: null },
        cancelledAt: null, participants: { some: { studentId, roomSlotId: slotId } } },
      select: { session: { select: { academicYear: true, semester: true } } } });
      if (!schedule) throw new NotFoundException('Peserta tidak tersedia pada sesi dan ruang ini.');
      await this.periods.assertWritablePeriodWithCutoverLock(tx, schedule.session);
      const slot = await this.supervisedSlot(tx, slotId, user);
      const now = new Date();
      if (now < slot.opensAt || now >= slot.closesAt) throw new ConflictException('Presensi hanya tersedia selama pemakaian ruang.');
      const participant = await tx.examParticipant.findFirst({ where: {
        sessionId, studentId, roomSlotId: slotId, student: { deletedAt: null, status: 'active', user: { isActive: true, deletedAt: null } },
        schedule: { publishedAt: { not: null }, cancelledAt: null },
      }, select: { attendanceStatus: true, attendanceRevision: true } });
      if (!participant) throw new NotFoundException('Peserta tidak tersedia pada sesi dan ruang ini.');
      if (input.revision !== participant.attendanceRevision) throw new ConflictException('Presensi berubah. Muat ulang daftar peserta.');
      if (input.status === participant.attendanceStatus) return participant;
      if (participant.attendanceStatus && !input.reason) throw new BadRequestException('Isi alasan koreksi presensi.');
      const after = await tx.examParticipant.update({ where: { sessionId_studentId: { sessionId, studentId } },
        data: { attendanceStatus: input.status, attendanceRevision: { increment: 1 }, attendanceRecordedAt: now },
        select: { attendanceStatus: true, attendanceRevision: true } });
      await this.audit(tx, user, sessionId, 'exam.participant.attendance', { slotId, studentId,
        before: participant, after, reason: input.reason ?? null });
      return after;
    });
  }

  private async scopedParticipant(db: Prisma.TransactionClient, sessionId: string, studentId: string, user: AuthUser) {
    const identity = { keycloakId: user.keycloakId, ...examStaffWhere };
    const participant = await db.examParticipant.findFirst({ where: {
      sessionId, studentId, schedule: { publishedAt: { not: null }, cancelledAt: null },
    }, select: { attendanceStatus: true, roomSlotId: true, deviceRecovery: true, deviceVersion: true,
      roomSlot: { select: { supervisorId: true } },
      schedule: { select: { agendaId: true, cohortGrade: true, publishedAt: true, closesAt: true,
        session: { select: { academicYear: true, semester: true, status: true,
          teacher: { select: { userId: true } }, program: { select: { ownerId: true } } } } } },
    } });
    if (!participant) throw new NotFoundException('Rincian peserta di luar penugasan.');
    const actor = await db.user.findFirst({ where: identity, select: { id: true } });
    const supervisor = Boolean(actor && participant.roomSlot?.supervisorId === actor.id);
    const { agendaId, cohortGrade } = participant.schedule;
    const mandate = actor && (agendaId && cohortGrade
      ? await db.examCohortProctor.findUnique({ where: { agendaId_grade: { agendaId, grade: cohortGrade } },
        select: { userId: true } })
      : await db.examProctor.findUnique({ where: { sessionId_userId: { sessionId, userId: actor.id } },
        select: { userId: true } }));
    const proctor = Boolean(actor && mandate?.userId === actor.id);
    const owner = Boolean(actor && [participant.schedule.session.teacher.userId,
      participant.schedule.session.program?.ownerId].includes(actor.id));
    if (!canReadSchool(user) && !supervisor && !proctor && !owner) throw new NotFoundException('Rincian peserta di luar penugasan.');
    return { participant, supervisor, proctor };
  }

  async participantIncidents(sessionId: string, studentId: string, user: AuthUser) {
    return this.db.$transaction(async (tx) => {
      const scope = await this.scopedParticipant(tx, sessionId, studentId, user);
      const response = await tx.assessmentResponse.findUnique({ where: { sessionId_studentId: { sessionId, studentId } },
        select: { id: true } });
      const filters = ['visibility_hidden', 'window_blur', 'offline', 'online', 'fullscreen_exit', 'pagehide'];
      const where = response ? { responseId: response.id, type: { in: filters } } : null;
      const [counts, signals, incidents] = await Promise.all([
        where ? tx.assessmentIntegrityEvent.groupBy({ by: ['type'], where, _count: { _all: true } }) : [],
        where ? tx.assessmentIntegrityEvent.findMany({ where, orderBy: [{ receivedAt: 'desc' }, { id: 'desc' }],
          select: { id: true, type: true, occurredAt: true, receivedAt: true }, take: 40 }) : [],
        tx.examIncident.findMany({ where: { sessionId, studentId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: incidentSelectForParticipant, take: 40 }),
      ]);
      const recovery = scope.participant.deviceRecovery;
      const active = recovery && typeof recovery === 'object' && !Array.isArray(recovery) &&
        recovery.version === scope.participant.deviceVersion && typeof recovery.expiresAt === 'string' &&
        Date.parse(recovery.expiresAt) > Date.now();
      const manager = await this.canModifyParticipant(tx, user);
      return { counts: Object.fromEntries(counts.map(c => [c.type, c._count._all])),
        signals, incidents, canReport: scope.supervisor || scope.proctor || manager, canResolve: scope.proctor || manager,
        recovery: active ? (typeof recovery.codeHash === 'string' ? 'issued' : 'requested') : null,
        canIssueRecovery: active ? await canRecoverExamDevice(tx, this.permissions, user.keycloakId, scope.participant.schedule) : false };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

  private async canModifyParticipant(tx: Prisma.TransactionClient, user: AuthUser) {
    return user.roles.some(role => ['SUPER_ADMIN', 'WAKA_KURIKULUM'].includes(role)) &&
      await this.permissions.hasFreshPermission(user.keycloakId, 'academic.schedule.edit', tx);
  }

  async recordParticipantIncident(sessionId: string, studentId: string, input: ExamParticipantIncidentInput, user: AuthUser) {
    return this.db.$transaction(async (tx) => {
      await lockExamPlanning(tx);
      const { participant } = await this.scopedParticipant(tx, sessionId, studentId, user);
      await this.periods.assertWritablePeriodWithCutoverLock(tx, participant.schedule.session);
      await acquireIdentityMutationLock(tx);
      const scope = await this.scopedParticipant(tx, sessionId, studentId, user);
      if (!scope.supervisor && !scope.proctor) await this.assertManager(tx, user);
      const incident = await tx.examIncident.create({ data: { sessionId, studentId, ...input, createdBy: user.keycloakId },
        select: incidentSelectForParticipant });
      await this.audit(tx, user, sessionId, 'exam.participant.incident', { studentId, incidentId: incident.id, kind: input.kind });
      return incident;
    });
  }

  async resolveParticipantIncident(sessionId: string, studentId: string, incidentId: string, reason: string, user: AuthUser) {
    return this.db.$transaction(async (tx) => {
      await lockExamPlanning(tx);
      const { participant } = await this.scopedParticipant(tx, sessionId, studentId, user);
      await this.periods.assertWritablePeriodWithCutoverLock(tx, participant.schedule.session);
      await acquireIdentityMutationLock(tx);
      const scope = await this.scopedParticipant(tx, sessionId, studentId, user);
      if (!scope.proctor) await this.assertManager(tx, user);
      const incident = await tx.examIncident.findFirst({ where: { id: incidentId, sessionId, studentId }, select: incidentSelectForParticipant });
      if (!incident) throw new NotFoundException('Catatan peserta tidak ditemukan.');
      if (incident.resolvedAt) throw new ConflictException('Catatan peserta sudah ditangani.');
      const resolved = await tx.examIncident.update({ where: { id: incidentId }, data: {
        resolvedAt: new Date(), resolvedBy: user.keycloakId, decision: 'observed', decisionNote: reason,
      }, select: incidentSelectForParticipant });
      await this.audit(tx, user, sessionId, 'exam.participant.incident.resolve', { studentId, incidentId, reason });
      return resolved;
    });
  }

  private async supervisedSlot(tx: Prisma.TransactionClient, slotId: string, user: AuthUser) {
    await acquireIdentityMutationLock(tx);
    const slot = await tx.examRoomSlot.findFirst({ where: { id: slotId,
      supervisor: { keycloakId: user.keycloakId, ...examStaffWhere } }, select: slotSelect });
    if (!slot) throw new NotFoundException('Ruang tidak tersedia untuk Pengawas ini.');
    return slot;
  }

  async roomReady(slotId: string, user: AuthUser) {
    return this.db.$transaction(async (tx) => {
      await lockExamPlanning(tx);
      const slot = await this.supervisedSlot(tx, slotId, user);
      if (slot.closesAt <= new Date()) throw new ConflictException('Pemakaian ruang sudah selesai.');
      if (slot.readyAt) return { readyAt: slot.readyAt };
      const readyAt = new Date();
      await tx.examRoomSlot.update({ where: { id: slotId }, data: { readyAt } });
      await tx.examAgenda.update({ where: { id: slot.agendaId }, data: { revision: { increment: 1 } }, select: { id: true } });
      await this.audit(tx, user, slotId, 'exam.room.ready', { readyAt: readyAt.toISOString() });
      return { readyAt };
    });
  }

  async reportRoom(slotId: string, input: { intentId: string; reason: string }, user: AuthUser) {
    return this.db.$transaction(async (tx) => {
      await lockExamPlanning(tx);
      const slot = await this.supervisedSlot(tx, slotId, user);
      const key = { slotId, createdBy: user.keycloakId, intentId: input.intentId };
      const previous = await tx.examRoomIncident.findUnique({ where: { slotId_createdBy_intentId: key }, select: incidentSelect });
      if (previous) {
        if (previous.reason !== input.reason) throw new ConflictException('Isi catatan berbeda dari pengiriman sebelumnya.');
        return previous;
      }
      if (slot.closesAt <= new Date()) throw new ConflictException('Pemakaian ruang sudah selesai.');
      const open = await tx.examRoomIncident.findFirst({ where: { slotId, resolvedAt: null }, select: { id: true } });
      if (open) throw new ConflictException('Satu insiden ruang masih terbuka. Periksa catatan yang sudah ada.');
      if (!await tx.examParticipant.findFirst({ where: { roomSlotId: slotId,
        schedule: { publishedAt: { not: null }, cancelledAt: null } }, select: { studentId: true } }))
        throw new ConflictException('Belum ada jadwal terbit di ruang ini.');
      const incident = await tx.examRoomIncident.create({ data: { ...key, reason: input.reason }, select: incidentSelect });
      await this.audit(tx, user, slotId, 'exam.room.incident', { incidentId: incident.id });
      return incident;
    });
  }

  async resolveRoom(slotId: string, incidentId: string, input: { decision: 'resume' | 'makeup'; reason: string }, user: AuthUser) {
    return this.db.$transaction(async (tx) => {
      await lockExamPlanning(tx);
      await this.assertManager(tx, user);
      const current = await tx.examRoomIncident.findFirst({ where: { id: incidentId, slotId },
        select: { id: true, createdBy: true, resolvedAt: true, resolvedBy: true, decision: true, decisionNote: true } });
      if (!current) throw new NotFoundException('Insiden ruang tidak ditemukan.');
      if (current.createdBy === user.keycloakId) throw new ForbiddenException('Keputusan ruang memerlukan petugas kedua.');
      if (current.resolvedAt) {
        if (current.resolvedBy === user.keycloakId && current.decision === input.decision && current.decisionNote === input.reason)
          return tx.examRoomIncident.findUniqueOrThrow({ where: { id: current.id }, select: incidentSelect });
        throw new ConflictException('Insiden ruang sudah diputuskan.');
      }
      const result = await tx.examRoomIncident.update({ where: { id: incidentId },
        data: { decision: input.decision, decisionNote: input.reason, resolvedAt: new Date(), resolvedBy: user.keycloakId },
        select: incidentSelect });
      await this.audit(tx, user, slotId, 'exam.room.resolve', { incidentId, decision: input.decision, reason: input.reason });
      return result;
    });
  }

}
