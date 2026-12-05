import { assertNoLearningRemedialForMakeup, decisionSelect, followUpSource, makeupFollowUpWhere, plannerFollowUps, teacherFollowUps, type ReviewExamFollowUp, type SaveExamFollowUp } from './exam-follow-up';
import { createHash } from 'node:crypto';
import { examListPlan } from './exam-list-query';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuthUser } from '@smk/auth';
import { AcademicPeriodService } from '../academic-period/academic-period.service';
import { resolveKktpThreshold } from '../academic/kktp-resolver';
import { acquireIdentityMutationLock, assertFreshMutationAuthority } from '../common/helpers/identity-mutation-lock';
import { OPERATIONAL_TEACHER_WHERE } from '../common/helpers/operational-teacher';
import { PermissionsService } from '../permissions/permissions.service';
import { PrismaService } from '../prisma/prisma.service';
import { parseSnapshotQuestions, secureMatchingSnapshot } from './assessment-runtime';
import { ExamDecision, ExamIncidentInput, ExamList, ExamPlan, ExamPlanSchema, TransferDeviceInput, RescheduleExam,
  type ExamPlanningDrafts, type ExamPlanningPackages } from './exam-contract';
import { requireProgramStaff, programAuthority } from './assessment-program-authority';
import type { ScheduleRequest } from './assessment-program-contract';
import { readMakeupGradeSnapshot, type ExamMakeupGradeSnapshot } from './exam-makeup-grade';
import { effectiveExamClose, examDeadline, examDeviceHash, latePublicationState } from './scheduled-exam-runtime';
import {
  assertNoAgendaProctorConflict, assertNoDirectProctorConflict, examRoomKey, examStaffWhere, lockExamPlanning,
} from './exam-operations.service';

const managerRoles = ['SUPER_ADMIN', 'WAKA_KURIKULUM'];
type MakeupCandidate = { fullName: string; gradeId?: string; snapshot?: ExamMakeupGradeSnapshot };
const programSelect = {
  ownerId: true, packageId: true, kind: { select: { category: true, allowsGrade: true } },
  classes: { select: { classId: true, assignmentId: true,
    class: { select: { isActive: true, academicYear: true } } } },
} satisfies Prisma.AssessmentProgramSelect;
const scheduleRequestDraftSelect = {
  status: true, type: true, purpose: true, durationMinutes: true, teacherId: true,
  academicYear: true, semester: true, teacher: { select: { userId: true } },
  teachingAssignment: { select: { subject: true } },
  program: { select: { ownerId: true, packageId: true } },
  examSchedule: { select: { sessionId: true } },
} satisfies Prisma.AssessmentSessionSelect;
type ScheduleRequestDraft = Prisma.AssessmentSessionGetPayload<{ select: typeof scheduleRequestDraftSelect }>;

function rosterVersion(rows: readonly { id: string; classId: string | null }[]) {
  return createHash('sha256')
    .update(JSON.stringify(rows.map(({ id, classId }) => [classId, id].join(':')).sort()))
    .digest('hex');
}
const requestPackageSelect = { id: true, title: true, version: true } satisfies Prisma.ExamPackageSelect;
const planningPackageSelect = { ...requestPackageSelect, subject: true } satisfies Prisma.ExamPackageSelect;
const planningDraftSelect = {
  id: true, title: true, class: { select: { name: true, grade: true } },
  durationMinutes: true, academicYear: true, semester: true, classId: true,
  teachingAssignment: { select: { subject: true } },
} satisfies Prisma.AssessmentSessionSelect;

function requestPackageScope(session: ScheduleRequestDraft): Prisma.ExamPackageWhereInput {
  return { teacherId: session.teacherId, subject: session.teachingAssignment!.subject };
}

const examWindowSelect = {
  sessionId: true, room: true, opensAt: true, latestEntryAt: true, closesAt: true, agendaId: true, cohortGrade: true,
  publishedAt: true, cancelledAt: true, makeupOfSessionId: true,
  package: { select: { id: true, title: true, version: true, subject: true } },
  session: { select: { title: true, durationMinutes: true, status: true, dueAt: true, completedAt: true, academicYear: true, semester: true, class: { select: { name: true } },
    gradeTarget: true, program: { select: { kind: { select: { name: true } }, _count: { select: { classes: true } } } },
    teacher: { select: { user: { select: { fullName: true } } } } } },
  _count: { select: { participants: true, incidents: true } },
} satisfies Prisma.ExamScheduleSelect;

@Injectable()
export class ExamScheduleService {
  constructor(private readonly db: PrismaService, private readonly periods: AcademicPeriodService,
    private readonly permissions: PermissionsService) {}

  private scope(user: AuthUser, monitor = false): Prisma.ExamScheduleWhereInput {
    if (user.roles.some((role) => [...managerRoles, 'KEPALA_SEKOLAH'].includes(role))) return {};
    const identity = { keycloakId: user.keycloakId, isActive: true, deletedAt: null };
    if (user.roles.includes('SISWA') && !monitor) return {
      publishedAt: { not: null },
      participants: { some: { student: { user: identity, deletedAt: null, status: 'active' } } },
    };
    if (user.roles.includes('SISWA')) throw new ForbiddenException('Monitor khusus pengawas ujian.');
    return { OR: [
      { session: { teacher: { ...OPERATIONAL_TEACHER_WHERE, user: { ...OPERATIONAL_TEACHER_WHERE.user, ...identity } } } },
      { session: { program: { owner: identity } } },
      { publishedAt: { not: null }, proctors: { some: { user: { ...identity, staff: { is: { deletedAt: null } } } } } },
      ...this.cohortScope(user.keycloakId, false, !monitor),
    ] };
  }

  private cohortScope(keycloakId: string, transfer = false, includeCancelled = false): Prisma.ExamScheduleWhereInput[] {
    return [10, 11, 12].map((grade) => ({
      cohortGrade: grade, publishedAt: { not: null }, ...(includeCancelled ? {} : { cancelledAt: null }),
      agenda: { proctors: { some: { grade, ...(transfer ? { canTransfer: true } : {}), user: { keycloakId, ...examStaffWhere } } } },
    }));
  }

  private async lock(tx: Prisma.TransactionClient, sessionId: string) {
    await lockExamPlanning(tx);
    await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${'assessment-session:' + sessionId}, 0))`);
  }

  private assertManager(tx: Prisma.TransactionClient, user: AuthUser) {
    return assertFreshMutationAuthority(tx, this.permissions, user.keycloakId,
      'academic.schedule.edit', ['SUPER_ADMIN'], ['WAKA_KURIKULUM']);
  }

  private async assertScheduler(tx: Prisma.TransactionClient, user: AuthUser,
    program?: { ownerId: string; kind: { category: string } } | null) {
    if (program?.kind.category === 'simulation' &&
        (await requireProgramStaff(tx, user, true)).id === program.ownerId) return;
    await this.assertManager(tx, user);
  }

  private async assertProgramClasses(tx: Prisma.TransactionClient, program: Prisma.AssessmentProgramGetPayload<{ select: typeof programSelect }>,
    session: { teacherId: string; academicYear: string; gradeTarget: string | null }, subject: string) {
    if (!program.classes.length || program.classes.some(({ class: cls }) => !cls.isActive || cls.academicYear !== session.academicYear))
      throw new ConflictException('Rombel program sudah berubah.');
    if (!session.gradeTarget) return;
    if (!program.kind.allowsGrade || program.kind.category !== 'custom')
      throw new ConflictException('Jenis asesmen ini menyimpan hasil terpisah.');
    const rows = await tx.teachingAssignment.findMany({ where: { id: { in: program.classes.flatMap(({ assignmentId }) =>
      assignmentId ? [assignmentId] : []) }, teacherId: session.teacherId, academicYear: session.academicYear, subject },
      select: { id: true, classId: true } });
    const verified = new Map(rows.map((row) => [row.classId, row.id]));
    if (program.classes.some((row) => verified.get(row.classId) !== row.assignmentId || !row.assignmentId))
      throw new ConflictException('Penugasan pengampu berubah. Tinjau seluruh rombel sebelum menerbitkan.');
  }

  private async makeupCandidates(db: Prisma.TransactionClient, originalId: string, studentIds?: string[]) {
    const original = await db.assessmentSession.findFirst({
      where: { id: originalId, status: 'completed', purpose: 'regular', type: 'sumatif',
        gradeTarget: { in: ['uts', 'uas'] },
        OR: [{ examSchedule: null }, { examSchedule: { makeupOfSessionId: null } }] },
      select: { classId: true, academicYear: true, semester: true,
        module: { select: { kktp: true } }, teachingAssignment: { select: { subject: true } },
        examSchedule: { select: { sessionId: true } } },
    });
    if (!original?.classId) throw new NotFoundException('Sesi ujian asal belum selesai atau tidak tersedia.');
    const [students, responses, grades, threshold] = await Promise.all([
      db.student.findMany({
        where: { classId: original.classId, deletedAt: null, status: 'active',
          user: { isActive: true, deletedAt: null }, ...(studentIds ? { id: { in: studentIds } } : {}),
          ...(original.examSchedule ? { examParticipations: { some: { sessionId: originalId } } } : {}) },
        select: { id: true, user: { select: { fullName: true } } }, take: 501, orderBy: { id: 'asc' },
      }),
      db.assessmentResponse.findMany({
        where: { sessionId: originalId, submittedAt: { not: null },
          ...(studentIds ? { studentId: { in: studentIds } } : {}) },
        select: { studentId: true, lateSubmissionStatus: true },
      }),
      db.grade.findMany({
        where: { sourceAssessmentSessionId: originalId, ...(studentIds ? { studentId: { in: studentIds } } : {}) },
        select: { id: true, studentId: true, score: true, updatedAt: true },
      }),
      resolveKktpThreshold(db, { subject: original.teachingAssignment?.subject, moduleKktp: original.module?.kktp,
        academicYear: original.academicYear, semester: original.semester }),
    ]);
    const byStudent = new Map(grades.map((item) => [item.studentId, item]));
    const submitted = new Set(responses.filter((item) => item.lateSubmissionStatus !== 'rejected').map((item) => item.studentId));
    const accepted = new Set(responses.filter((item) =>
      item.lateSubmissionStatus === null || item.lateSubmissionStatus === 'accepted').map((item) => item.studentId));
    const candidates = new Map<string, MakeupCandidate>();
    for (const student of students) {
      const { fullName } = student.user;
      const grade = byStudent.get(student.id);
      if (!grade && !submitted.has(student.id)) {
        candidates.set(student.id, { fullName });
      } else if (grade && accepted.has(student.id) && threshold.value !== null &&
          (threshold.provenance === 'config' || threshold.provenance === 'module') &&
          Number(grade.score) < threshold.value) {
        candidates.set(student.id, { fullName, gradeId: grade.id, snapshot: {
          originalScore: Number(grade.score), originalGradeVersion: grade.updatedAt.toISOString(),
          kktp: threshold.value, provenance: threshold.provenance,
        } });
      }
    }
    return candidates;
  }

  teacherFollowUps(sessionId: string, user: AuthUser) {
    return this.db.$transaction(async tx => {
      if (!await this.permissions.hasFreshPermission(user.keycloakId, 'lms.own.manage', tx)) {
        throw new ForbiddenException('Izin mengelola asesmen sudah tidak berlaku.');
      }
      const source = await followUpSource(tx, sessionId, user.keycloakId);
      return teacherFollowUps(tx, sessionId, source);
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

  saveTeacherFollowUp(sessionId: string, studentId: string, input: SaveExamFollowUp, user: AuthUser) {
    return this.db.$transaction(async tx => {
      await this.lock(tx, sessionId);
      const source = await followUpSource(tx, sessionId, user.keycloakId);
      await this.periods.assertWritablePeriodWithCutoverLock(tx, source);
      await assertFreshMutationAuthority(tx, this.permissions, user.keycloakId, 'lms.own.manage', ['GURU']);
      const [row] = await teacherFollowUps(tx, sessionId, await followUpSource(tx, sessionId, user.keycloakId), studentId);
      if (!row) throw new ConflictException('Kondisi siswa sudah berubah. Muat ulang daftar.');
      const note = input.note || null;
      if (row.decision) {
        if (row.decision.choice === input.choice && row.decision.note === note && row.decision.evidenceVersion === input.version)
          return row;
        throw new ConflictException('Siswa ini sudah memiliki tindak lanjut. Periksa keputusan yang tersimpan.');
      }
      if (row.version !== input.version || !row.choices.includes(input.choice))
        throw new ConflictException('Kondisi siswa sudah berubah. Muat ulang sebelum menyimpan.');
      const decision = await tx.examFollowUp.create({ data: { sessionId, studentId, choice: input.choice, note,
        teacherUserId: source.teacher.userId, evidenceVersion: input.version }, select: decisionSelect });
      await this.audit(tx, user, sessionId, 'exam.follow_up.saved', {
        studentId, choice: decision.choice, attendance: row.attendance,
        hasSubmission: row.submitted, score: row.score, threshold: row.threshold,
      });
      return { ...row, decision };
    });
  }

  reviewFollowUp(sessionId: string, studentId: string, input: ReviewExamFollowUp,
    user: AuthUser, returnToTeacher: boolean) {
    return this.db.$transaction(async tx => {
      await this.lock(tx, sessionId);
      const participantWhere = { sessionId_studentId: { sessionId, studentId } };
      const session = returnToTeacher
        ? await tx.assessmentSession.findUnique({ where: { id: sessionId }, select: { academicYear: true, semester: true } })
        : await followUpSource(tx, sessionId, user.keycloakId);
      if (!session) throw new NotFoundException('Sesi asal tidak tersedia.');
      await this.periods.assertWritablePeriodWithCutoverLock(tx, session);
      if (returnToTeacher) {
        await this.assertManager(tx, user);
        if (!input.reason) throw new BadRequestException('Tulis alasan pengembalian usulan.');
      } else {
        await assertFreshMutationAuthority(tx, this.permissions, user.keycloakId, 'lms.own.manage', ['GURU']);
        await followUpSource(tx, sessionId, user.keycloakId);
      }
      const current = await tx.examFollowUp.findUnique({ where: participantWhere, select: decisionSelect });
      if (!current) return { removed: true };
      if (current.createdAt.toISOString() !== input.createdAt || (returnToTeacher && current.choice === 'remedial'))
        throw new ConflictException('Keputusan berubah. Muat ulang sebelum melanjutkan.');
      const [scheduled, remedial] = await Promise.all([
        tx.examParticipant.findFirst({ where: { studentId, schedule: makeupFollowUpWhere(sessionId) }, select: { sessionId: true } }),
        tx.remedialParticipant.findFirst({
          where: { studentId, sourceGrade: { sourceAssessmentSessionId: sessionId },
            status: { not: 'cancelled' }, session: { status: { not: 'cancelled' } } },
          select: { id: true },
        }),
      ]);
      if (scheduled || remedial) throw new ConflictException('Tindak lanjut sudah memiliki jadwal atau remedial. Buka alur tersebut untuk menanganinya.');
      await tx.examFollowUp.delete({ where: participantWhere });
      await this.audit(tx, user, sessionId, returnToTeacher ? 'exam.follow_up.returned' : 'exam.follow_up.withdrawn',
        { studentId, choice: current.choice, createdAt: input.createdAt, reason: input.reason ?? null });
      return { removed: true };
    });
  }

  plannerFollowUps(user: AuthUser, cursor?: { sessionId: string; studentId: string; createdAt: Date }) {
    return this.db.$transaction(async tx => {
      await this.assertManager(tx, user);
      return plannerFollowUps(tx, cursor);
    });
  }

  async makeupOptions(originalId: string) {
    const participants = await this.makeupCandidates(this.db, originalId);
    return Array.from(participants, ([studentId, item]) => ({
      studentId, fullName: item.fullName, mode: item.snapshot ? 'improvement' : 'absence',
    })).sort((a, b) => a.fullName.localeCompare(b.fullName, 'id'));
  }

  private audit(tx: Prisma.TransactionClient, user: AuthUser, id: string, action: string,
    metadata: Prisma.InputJsonValue) {
    return tx.auditLog.create({ data: {
      action, actorId: user.keycloakId, actorRoles: user.roles, resourceId: id,
      resourceType: 'ExamSchedule', method: 'POST', path: '/exam-schedule',
      statusCode: 200, outcome: 'success', metadata,
    } });
  }

  async list(input: ExamList, user: AuthUser) {
    const student = user.roles.includes('SISWA');
    if (input.cursor && input.asOf && Date.now() - Date.parse(input.asOf) >= 900_000)
      throw new BadRequestException('Daftar ujian perlu diperbarui. Muat ulang dari halaman pertama.');
    const { asOf, filters, sort, groups } = examListPlan(student ? { ...input, className: undefined } : input, new Date(),
      student ? user.keycloakId : undefined);
    const scope = this.scope(user);
    const byGroup = groups.map((group) => ({ AND: [scope, ...filters, group.where] }));
    const select = { ...examWindowSelect, participants: {
      where: { student: { user: { keycloakId: user.keycloakId } } },
      select: { roomSlot: { select: { room: true } } }, take: 1,
    } } satisfies Prisma.ExamScheduleSelect;
    type Row = Prisma.ExamScheduleGetPayload<{ select: typeof select }>;
    const rows: Row[] = [];
    let cursorGroup = 0;
    let anchor: Row | null = null;
    if (input.cursor) {
      cursorGroup = -1;
      for (const [index, where] of byGroup.entries()) {
        anchor = await this.db.examSchedule.findFirst({ where: { AND: [where, { sessionId: input.cursor }] }, select });
        if (anchor) { cursorGroup = index; break; }
      }
      if (!anchor) throw new BadRequestException('Daftar ujian berubah. Muat ulang dari halaman pertama.');
    }
    if (input.view === 'archive' && sort !== 'title') {
      const value = (row: Row, key: 'opensAt' | 'completedAt' | 'cancelledAt') =>
        (key === 'completedAt' ? row.session.completedAt : row[key]) ?? row.opensAt;
      const anchorAt = anchor ? value(anchor, groups[cursorGroup]!.key) : null;
      const direction = sort === 'oldest' ? 'gt' : 'lt';
      const parts = await Promise.all(groups.map(({ key, orderBy }, index) => {
        const at = (value: Prisma.DateTimeNullableFilter): Prisma.ExamScheduleWhereInput =>
          key === 'completedAt' ? { session: { completedAt: value } } : { [key]: value };
        const next: Prisma.ExamScheduleWhereInput = anchorAt && anchor
          ? { OR: [at({ [direction]: anchorAt }), { AND: [at({ equals: anchorAt }), { sessionId: { gt: anchor.sessionId } }] }] }
          : {};
        return this.db.examSchedule.findMany({ where: { AND: [byGroup[index]!, next] }, select, orderBy, take: input.limit + 1 });
      }));
      rows.push(...parts.flatMap((part, index) => part.map((row) => ({ row, at: value(row, groups[index]!.key).getTime() })))
        .sort((a, b) => (sort === 'oldest' ? a.at - b.at : b.at - a.at) || a.row.sessionId.localeCompare(b.row.sessionId))
        .slice(0, input.limit + 1).map(({ row }) => row));
    } else {
      for (const [index, { orderBy }] of groups.entries()) {
        if (index < cursorGroup || rows.length > input.limit) continue;
        rows.push(...await this.db.examSchedule.findMany({
          where: byGroup[index], select, orderBy, take: input.limit + 1 - rows.length,
          ...(anchor && index === cursorGroup ? { cursor: { sessionId: anchor.sessionId }, skip: 1 } : {}),
        }));
      }
    }
    const page = rows.slice(0, input.limit);
    const ids = page.map(({ sessionId }) => sessionId);
    const counts = user.roles.includes('SISWA') || !ids.length ? [] : await this.db.$queryRaw<{
      sessionId: string; working: number; done: number; started: number;
    }[]>(Prisma.sql`
      SELECT session_id AS "sessionId",
        count(*) FILTER (WHERE started_at IS NOT NULL AND submitted_at IS NULL)::int AS working,
        count(*) FILTER (WHERE submitted_at IS NOT NULL AND (late_submission_status IS NULL OR late_submission_status = 'accepted'))::int AS done,
        count(*) FILTER (WHERE started_at IS NOT NULL)::int AS started
      FROM academic.assessment_responses
      WHERE session_id IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))})
      GROUP BY session_id`);
    const stats = new Map(counts.map((row) => [row.sessionId, { working: row.working, done: row.done, started: row.started }]));
    return { rows: page.map(({ participants, ...row }) => ({ ...row, room: participants[0]?.roomSlot?.room ?? row.room, counts: stats.get(row.sessionId) })),
      asOf, nextCursor: rows.length > input.limit ? page.at(-1)?.sessionId : null };
  }

  private selectedSchedule(sessionId: string, scope: Prisma.ExamScheduleWhereInput, db: Prisma.TransactionClient = this.db) {
    return db.examSchedule.findFirst({
      where: { AND: [{ sessionId }, scope] },
      select: {
        ...examWindowSelect,
        roomKey: true,
        proctors: { select: { userId: true, user: { select: { fullName: true } } }, orderBy: { userId: 'asc' } },
      },
    });
  }

  private scheduleVersion(row: Pick<Prisma.ExamScheduleGetPayload<{ select: typeof examWindowSelect }>,
    'opensAt' | 'latestEntryAt' | 'closesAt' | 'room' | 'agendaId' | 'publishedAt' | 'cancelledAt'> & {
      package: { id: string };
      session: { status: string; dueAt: Date | null; durationMinutes: number | null };
      proctors: { userId: string }[];
    }, roster: ReadonlyArray<{ studentId: string; roomSlotId: string | null }>) {
    const assignments = row.agendaId ? roster.map(({ studentId, roomSlotId }) => [studentId, roomSlotId] as const)
      .sort(([a], [b]) => a.localeCompare(b)) : [];
    return createHash('sha256').update(JSON.stringify([row.opensAt, row.latestEntryAt, row.closesAt, row.room,
      row.agendaId, row.package.id, row.session.status, row.session.dueAt, row.session.durationMinutes,
      row.publishedAt, row.cancelledAt, row.proctors.map(({ userId }) => userId).sort(), assignments])).digest('hex');
  }

  async details(sessionId: string, user: AuthUser) {
    const row = await this.selectedSchedule(sessionId, this.scope(user));
    if (!row) throw new NotFoundException('Jadwal ujian tidak tersedia dalam cakupan Anda.');
    const student = user.roles.includes('SISWA');
    const allowed = !student && user.roles.some((role) => managerRoles.includes(role)) && await this.hasManagerAuthority(user);
    const report = allowed && row.publishedAt && !row.cancelledAt && row.session.status === 'active';
    const draft = allowed && !row.publishedAt && !row.cancelledAt && row.session.status === 'draft';
    const [started, accepted] = draft || (!student && row.publishedAt && row.session.status === 'active') ? await Promise.all([
      this.db.assessmentResponse.count({ where: { sessionId, startedAt: { not: null } } }),
      report ? this.db.examParticipant.count({ where: { sessionId, student: {
        assessmentResponses: { some: { sessionId, startedAt: { not: null }, submittedAt: { not: null },
          OR: [{ lateSubmissionStatus: null }, { lateSubmissionStatus: 'accepted' }] } },
      } } }) : 0,
    ]) : [0, 0];
    const now = new Date();
    const beforeClose = now < row.closesAt && (!row.session.dueAt || now < row.session.dueAt);
    const rooms = row.agendaId ? await this.db.examRoomSlot.findMany({
      where: { assignments: { some: { sessionId, ...(student ? { student: { user: { keycloakId: user.keycloakId } } } : {}) } } },
      select: { id: true, room: true, supervisor: { select: { fullName: true } } },
      orderBy: [{ room: 'asc' }, { id: 'asc' }],
    }) : [];
    const cohortProctor = row.agendaId && row.cohortGrade && !student ? await this.db.examCohortProctor.findUnique({
      where: { agendaId_grade: { agendaId: row.agendaId, grade: row.cohortGrade } },
      select: { user: { select: { fullName: true } } },
    }) : null;
    const roster = (report || draft) && started === 0 && row.agendaId ? await this.db.examParticipant.findMany({ where: { sessionId },
      select: { studentId: true, roomSlotId: true, student: { select: { user: { select: { fullName: true } } } } },
      orderBy: [{ student: { user: { fullName: 'asc' } } }, { studentId: 'asc' }],
    }) : [];
    return {
      ...row, roster: roster.map(({ studentId, student }) => ({ id: studentId, fullName: student.user.fullName })), room: student && rooms[0] ? rooms[0].room : row.room, version: this.scheduleVersion(row, roster),
      proctors: student ? [] : row.proctors.map(({ userId, user }) => ({ id: userId, fullName: user.fullName })),
      cohortProctor: cohortProctor?.user.fullName ?? null,
      rooms: rooms.map(({ id, room, supervisor }) => ({ id, room, supervisor: student ? null : supervisor.fullName })),
      canPrintAgenda: Boolean(allowed && row.agendaId && !row.cancelledAt),
      canReschedule: started === 0 && Boolean(draft || (report && (!row.session.dueAt || row.session.dueAt >= row.closesAt))),
      latePublication: draft && started === 0 ? latePublicationState(row, row.session.durationMinutes, now) : null,
      canClose: Boolean(report && now >= row.opensAt && beforeClose && accepted > 0 && accepted === row._count.participants),
      accepted, started, asOf: now,
    };
  }

  async reschedule(sessionId: string, input: RescheduleExam, user: AuthUser) {
    return this.db.$transaction(async (tx) => {
      await this.lock(tx, sessionId);
      const current = await this.selectedSchedule(sessionId, {}, tx);
      if (!current) throw new NotFoundException('Jadwal ujian tidak tersedia.');
      await this.periods.assertWritablePeriodWithCutoverLock(tx, current.session);
      await this.assertManager(tx, user);
      const draft = !current.publishedAt && current.session.status === 'draft';
      const active = current.publishedAt && current.session.status === 'active' &&
        (!current.session.dueAt || current.session.dueAt >= current.closesAt);
      if ((!draft && !active) || current.cancelledAt)
        throw new ConflictException('Status atau versi jadwal berubah. Buka ulang detail ujian.');
      const started = await tx.assessmentResponse.count({ where: { sessionId, startedAt: { not: null } } });
      if (started) throw new ConflictException('Peserta sudah mulai ujian. Gunakan penanganan insiden atau susulan.');
      const opensAt = new Date(input.opensAt), latestEntryAt = new Date(input.latestEntryAt), closesAt = new Date(input.closesAt);
      if (opensAt <= new Date()) throw new BadRequestException('Pilih waktu buka di masa depan.');
      const roster = await tx.examParticipant.findMany({ where: { sessionId }, select: {
        studentId: true, roomSlotId: true,
        student: { select: { status: true, deletedAt: true, user: { select: { isActive: true, deletedAt: true } } } },
      } });
      if (this.scheduleVersion(current, roster) !== input.version)
        throw new ConflictException('Versi jadwal berubah. Buka ulang detail ujian.');
      if (!roster.length || roster.some(({ student }) => student.status !== 'active' || student.deletedAt ||
          !student.user.isActive || student.user.deletedAt))
        throw new ConflictException('Daftar peserta jadwal tidak lagi sesuai.');
      const proctorIds = input.proctorIds ?? current.proctors.map(({ userId }) => userId);
      let room = input.room ?? current.room;
      const agendaId = input.agendaId ?? current.agendaId;
      let placements: Map<string, string> | undefined;
      if (current.agendaId) {
        if (input.room !== undefined || input.proctorIds !== undefined || !current.cohortGrade || !agendaId)
          throw new ConflictException('Gunakan penempatan agenda untuk ruang campuran.');
        const entries = input.roomAssignments?.flatMap(({ slotId, studentIds }) => studentIds.map((id) => [id, slotId] as const)) ??
          roster.flatMap(({ studentId, roomSlotId }) => roomSlotId ? [[studentId, roomSlotId] as const] : []);
        placements = new Map(entries);
        if (entries.length !== roster.length || placements.size !== roster.length || roster.some(({ studentId }) => !placements?.has(studentId)))
          throw new BadRequestException('Tempatkan seluruh peserta jadwal tepat satu kali.');
        const slots = await this.validatePlacement(tx, sessionId, agendaId, current.cohortGrade, current.session, opensAt, closesAt, placements, true);
        room = slots.length === 1 ? slots[0]!.room : 'Beberapa ruang';
      } else {
        if (input.agendaId || input.roomAssignments) throw new BadRequestException('Jadwal ruang biasa memiliki Proktor tersendiri.');
        if (!examRoomKey(room) || examRoomKey(room).length > 80) throw new BadRequestException('Nama ruang tidak valid.');
        if (!proctorIds.length || await tx.user.count({ where: { id: { in: proctorIds }, ...examStaffWhere } }) !== proctorIds.length)
          throw new ConflictException('Pilih Proktor yang masih aktif.');
        await assertNoAgendaProctorConflict(tx, { opensAt, closesAt }, proctorIds);
        const roomReserved = await tx.examRoomSlot.findFirst({ where: {
          opensAt: { lt: closesAt }, closesAt: { gt: opensAt },
          OR: [{ roomKey: examRoomKey(room) }, { supervisorId: { in: proctorIds } }],
        }, select: { id: true } });
        if (roomReserved) throw new ConflictException('Ruang atau Proktor bertabrakan dengan slot agenda.');
      }
      const conflict = await tx.examSchedule.findFirst({ where: {
        sessionId: { not: sessionId }, publishedAt: { not: null }, cancelledAt: null,
        session: { status: 'active' }, opensAt: { lt: closesAt }, closesAt: { gt: opensAt },
        OR: [
          ...(!current.agendaId ? [{ agendaId: null, roomKey: examRoomKey(room) },
            { proctors: { some: { userId: { in: proctorIds } } } }] : []),
          { participants: { some: { studentId: { in: roster.map(({ studentId }) => studentId) } } } },
        ],
      }, select: { sessionId: true } });
      if (conflict) throw new ConflictException('Jadwal bertabrakan dengan ruang, peserta, atau Proktor yang sama.');
      if (input.proctorIds) {
        await tx.examProctor.deleteMany({ where: { sessionId } });
        await tx.examProctor.createMany({ data: input.proctorIds.map((userId) => ({ sessionId, userId })) });
      }
      if (placements && input.roomAssignments) {
        for (const { slotId, studentIds } of input.roomAssignments) {
          await tx.examParticipant.updateMany({ where: { sessionId, studentId: { in: studentIds } }, data: { roomSlotId: slotId } });
        }
      }
      if (!draft) await tx.assessmentSession.update({ where: { id: sessionId }, data: { dueAt: closesAt } });
      const updated = await tx.examSchedule.update({ where: { sessionId },
        data: { opensAt, latestEntryAt, closesAt, room, roomKey: examRoomKey(room), agendaId }, select: examWindowSelect });
      if (agendaId !== current.agendaId) {
        await tx.examAgenda.updateMany({ where: { id: { in: [current.agendaId, agendaId].filter((id) => id !== null) } },
          data: { revision: { increment: 1 } } });
      }
      await tx.examScheduleRequest.updateMany({ where: { sessionId }, data: {
        opensAt, latestEntryAt, closesAt, room, proctorIds, revision: { increment: 1 },
        examDate: new Date(new Date(opensAt.getTime() + 7 * 3_600_000).toISOString().slice(0, 10)),
      } });
      await this.audit(tx, user, sessionId, 'exam.reschedule', { reason: input.reason,
        before: { opensAt: current.opensAt.toISOString(), latestEntryAt: current.latestEntryAt.toISOString(),
          closesAt: current.closesAt.toISOString(), room: current.room, agendaId: current.agendaId,
          roomAssignments: roster.filter(({ roomSlotId }) => roomSlotId).map(({ studentId, roomSlotId }) => ({ studentId, roomSlotId })), proctorIds: current.proctors.map(({ userId }) => userId) },
        after: { opensAt: input.opensAt, latestEntryAt: input.latestEntryAt, closesAt: input.closesAt, room, proctorIds, agendaId,
          roomAssignments: Array.from(placements ?? [], ([studentId, roomSlotId]) => ({ studentId, roomSlotId })) },
      });
      return updated;
    });
  }

  async closeAdmission(sessionId: string, reason: string, user: AuthUser) {
    return this.db.$transaction(async (tx) => {
      await this.lock(tx, sessionId);
      const row = await this.selectedSchedule(sessionId, {}, tx);
      if (!row) throw new NotFoundException('Jadwal ujian tidak tersedia.');
      await this.periods.assertWritablePeriodWithCutoverLock(tx, row.session);
      await this.assertManager(tx, user);
      if (!row.publishedAt || row.cancelledAt || row.session.status !== 'active')
        throw new ConflictException('Hanya ujian aktif yang dapat ditutup.');
      if (row.session.dueAt && row.session.dueAt < row.closesAt) return { closedAt: row.session.dueAt };
      const now = new Date();
      if (now < row.opensAt || now >= row.closesAt) throw new ConflictException('Ujian berada di luar jendela penutupan manual.');
      const remaining = await tx.examParticipant.count({ where: { sessionId, student: {
        assessmentResponses: { none: { sessionId, startedAt: { not: null }, submittedAt: { not: null },
          OR: [{ lateSubmissionStatus: null }, { lateSubmissionStatus: 'accepted' }] } },
      } } });
      if (!row._count.participants || remaining) throw new ConflictException('Masih ada peserta yang belum sah terkirim.');
      await tx.assessmentSession.update({ where: { id: sessionId }, data: { dueAt: now } });
      await this.audit(tx, user, sessionId, 'exam.close-admission', {
        reason, scheduledClosesAt: row.closesAt.toISOString(), closedAt: now.toISOString(), accepted: row._count.participants,
      });
      return { closedAt: now };
    });
  }

  async monitor(sessionId: string, user: AuthUser) {
    const schedule = await this.db.examSchedule.findFirst({
      where: { AND: [{ sessionId }, this.scope(user, true)] },
      select: { ...examWindowSelect, proctors: { where: { user: { keycloakId: user.keycloakId, ...examStaffWhere } }, select: { userId: true } },
        participants: { select: { studentId: true, extraMinutes: true, roomSlotId: true, attendanceStatus: true,
        roomSlot: { select: { room: true } },
        student: { select: { user: { select: { fullName: true } }, class: { select: { name: true } } } },
        _count: { select: { incidents: { where: { resolvedAt: null } } } } } },
        incidents: { where: { studentId: null }, orderBy: { createdAt: 'desc' }, take: 30, select: {
          id: true, kind: true, reason: true, decision: true, decisionNote: true, createdAt: true, resolvedAt: true,
        } } },
    });
    if (!schedule) throw new NotFoundException('Sesi tidak tersedia untuk kewenangan ini.');
    const responses = await this.db.assessmentResponse.findMany({
      where: { sessionId }, select: {
        studentId: true, startedAt: true, submittedAt: true, lastSavedAt: true, lastHeartbeatAt: true,
        lateSubmissionStatus: true, answeredCount: true, _count: { select: { integrityEvents: true } },
      },
    });
    const states = new Map(responses.map((row) => [row.studentId, row]));
    const { proctors, ...data } = schedule;
    const cohort = schedule.agendaId && schedule.cohortGrade
      ? await this.db.examCohortProctor.findFirst({ where: { agendaId: schedule.agendaId, grade: schedule.cohortGrade,
          user: { keycloakId: user.keycloakId, ...examStaffWhere } }, select: { canTransfer: true } }) : null;
    const manager = user.roles.some((role) => managerRoles.includes(role));
    const takingAnswers = Boolean(schedule.publishedAt && !schedule.cancelledAt && schedule.session.status === 'active');
    const canDecide = takingAnswers && manager && await this.hasManagerAuthority(user);
    const [questionTotal] = await this.db.$queryRaw<{ count: number }[]>`
      SELECT CASE WHEN jsonb_typeof(questions) = 'array' THEN jsonb_array_length(questions) ELSE 0 END AS count
      FROM academic.assessment_sessions WHERE id = ${sessionId}::uuid
    `;
    return { ...data, questionCount: questionTotal?.count ?? 0, canDecide, canReport: Boolean(takingAnswers && (canDecide || proctors.length || cohort)),
      canTransfer: takingAnswers && cohort?.canTransfer === true,
      asOf: new Date(), participants: schedule.participants.map((entry) => ({
      ...entry, response: states.get(entry.studentId) ?? null,
    })) };
  }

  private async hasManagerAuthority(user: AuthUser, db: Prisma.TransactionClient = this.db) {
    const role = await this.permissions.getAuthoritativePrimaryRole(user.keycloakId, db);
    if (role === 'SUPER_ADMIN') return true;
    if (!role) return false;
    const positions = await this.permissions.getActivePositionCodes(user.keycloakId, undefined, db);
    return positions.has('WAKA_KURIKULUM') &&
      this.permissions.hasFreshPermission(user.keycloakId, 'academic.schedule.edit', db);
  }

  async ownStatus(sessionId: string, user: AuthUser) {
    const participant = await this.db.examParticipant.findFirst({
      where: { sessionId, student: { status: 'active', deletedAt: null,
        user: { keycloakId: user.keycloakId, role: 'SISWA', isActive: true, deletedAt: null } },
        schedule: { publishedAt: { not: null }, cancelledAt: null } },
      select: { studentId: true, extraMinutes: true, schedule: { select: {
        closesAt: true, session: { select: { durationMinutes: true, dueAt: true } },
      } } },
    });
    if (!participant) throw new NotFoundException('Anda belum terdaftar untuk ujian ini.');
    const response = await this.db.assessmentResponse.findUnique({
      where: { sessionId_studentId: { sessionId, studentId: participant.studentId } },
      select: { startedAt: true, submittedAt: true, clientRevision: true, score: true, lateSubmissionStatus: true },
    });
    const { session } = participant.schedule;
    const closesAt = effectiveExamClose(participant.schedule.closesAt, session.dueAt);
    const deadline = response?.startedAt && session.durationMinutes
      ? examDeadline(closesAt, response.startedAt, session.durationMinutes, participant.extraMinutes) : closesAt;
    const now = new Date();
    return { state: response?.submittedAt ? 'submitted' : now >= deadline ? 'expired' : 'working',
      serverNow: now, deadlineAt: response?.startedAt ? deadline : null,
      confirmedRevision: response?.clientRevision ?? null, score: response?.submittedAt ? response.score : null,
      lateSubmissionStatus: response?.submittedAt ? response.lateSubmissionStatus : null };
  }

  async authorOptions(user: AuthUser, onlyProctors = false) {
    const manager = user.roles.some((role) => managerRoles.includes(role));
    if (onlyProctors) await this.requirePlanningManager(user);
    const owner = { teacher: { ...OPERATIONAL_TEACHER_WHERE, user: {
      ...OPERATIONAL_TEACHER_WHERE.user, keycloakId: user.keycloakId,
    } } };
    const [drafts, packages, proctors] = await Promise.all([
      onlyProctors ? [] : this.db.assessmentSession.findMany({
        where: { ...(manager ? {} : owner), status: 'draft', purpose: 'regular', type: 'sumatif',
          durationMinutes: { not: null }, OR: [{ examSchedule: { is: null } }, { examSchedule: { is: { publishedAt: null } } }] },
        select: { id: true, title: true, class: { select: { name: true } }, durationMinutes: true, academicYear: true, semester: true },
        take: 100, orderBy: { updatedAt: 'desc' },
      }),
      onlyProctors ? [] : this.db.examPackage.findMany({ where: manager ? {} : owner, select: planningPackageSelect,
        take: 100, orderBy: { createdAt: 'desc' } }),
      manager || onlyProctors ? this.db.user.findMany({ where: examStaffWhere,
        select: { id: true, fullName: true }, orderBy: { fullName: 'asc' }, take: 150 }) : [],
    ]);
    return { drafts, packages, proctors };
  }

  private async requirePlanningManager(user: AuthUser) {
    const actor = await requireProgramStaff(this.db, user);
    if (!(await programAuthority(this.db, this.permissions, user, actor)).manager)
      throw new ForbiddenException('Anda tidak memiliki izin menyiapkan jadwal ujian.');
  }

  /** Filter planning drafts before paging, independently of the legacy options list. */
  async planningDrafts(input: ExamPlanningDrafts, user: AuthUser) {
    await this.requirePlanningManager(user);
    const { q, academicYear, semester, grade, after, scope } = input;
    const cursorKey = createHash('sha256').update(JSON.stringify([user.keycloakId, scope, q, academicYear, semester, grade])).digest('hex');
    const [anchor, expectedKey] = after?.split('.') ?? [];
    if (after && (!anchor || expectedKey !== cursorKey)) throw new BadRequestException('Halaman draf telah berubah. Cari kembali.');
    const where: Prisma.AssessmentSessionWhereInput = {
      status: 'draft', purpose: 'regular', type: 'sumatif', durationMinutes: { not: null },
      academicYear, semester, examSchedule: null, program: null, scheduleRequest: null,
      class: { isActive: true, ...(grade && { grade }) }, teachingAssignment: { isNot: null },
      ...(scope === 'batch' && { responses: { none: {} } }),
      ...(q && { OR: [
          { title: { contains: q, mode: 'insensitive' as const } },
          { class: { name: { contains: q, mode: 'insensitive' as const } } },
          { teachingAssignment: { subject: { contains: q, mode: 'insensitive' as const } } },
        ] }),
    };
    const cursor = anchor ? await this.db.assessmentSession.findFirst({
      where: { ...where, id: anchor }, select: { id: true, createdAt: true },
    }) : null;
    if (after && !cursor) throw new BadRequestException('Halaman draf telah berubah. Cari kembali.');
    const limit = 30;
    const rows = await this.db.assessmentSession.findMany({
      where: cursor ? { AND: [where, { OR: [
        { createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { gt: cursor.id } },
      ] }] } : where,
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], take: limit + 1, select: planningDraftSelect,
    });
    const drafts = rows.slice(0, limit);
    const last = drafts.at(-1);
    return { drafts, nextCursor: last && rows.length > limit ? last.id + '.' + cursorKey : null };
  }

  /** List package versions for one plannable draft. */
  async planningPackages(sessionId: string, { scope, after }: ExamPlanningPackages, user: AuthUser) {
    const actor = await requireProgramStaff(this.db, user);
    if (!(await programAuthority(this.db, this.permissions, user, actor)).manager)
      throw new ForbiddenException('Anda tidak memiliki izin menyiapkan jadwal ujian.');

    const draft = await this.db.assessmentSession.findFirst({
      where: { id: sessionId, status: 'draft', purpose: 'regular', type: 'sumatif', durationMinutes: { not: null },
        OR: [{ examSchedule: null }, { examSchedule: { publishedAt: null, cancelledAt: null } }] },
      select: { title: true, teacherId: true, classId: true, academicYear: true, durationMinutes: true,
        teachingAssignment: { select: { subject: true, classId: true, teacherId: true, academicYear: true } },
        program: { select: { packageId: true, ownerId: true } } },
    });
    if (!draft?.durationMinutes) throw new NotFoundException('Draf ujian belum tersedia.');

    if (draft.program) {
      if (after || scope !== 'draft') throw new BadRequestException('Halaman paket soal tidak valid.');
      const pkg = await this.db.examPackage.findFirst({
        where: { id: draft.program.packageId, teacherId: draft.teacherId, teacher: OPERATIONAL_TEACHER_WHERE,
          OR: [{ teacher: { userId: draft.program.ownerId } }, { sharedForPrograms: true }] },
        select: planningPackageSelect,
      });
      return { packages: pkg ? [pkg] : [], nextCursor: null, allowsOtherPackages: false };
    }

    const assignment = draft.teachingAssignment;
    if (!draft.classId || !assignment || assignment.classId !== draft.classId ||
        assignment.teacherId !== draft.teacherId || assignment.academicYear !== draft.academicYear)
      throw new NotFoundException('Penugasan pengampu draf tidak cocok dengan rombel.');

    const where: Prisma.ExamPackageWhereInput = {
      teacherId: draft.teacherId, subject: assignment.subject,
      title: scope === 'draft' ? draft.title : { not: draft.title },
    };
    const anchor = after ? await this.db.examPackage.findFirst({
      where: { ...where, id: after }, select: { id: true, createdAt: true },
    }) : null;
    if (after && !anchor) throw new BadRequestException('Halaman paket soal tidak valid.');

    const limit = 50;
    const rows = await this.db.examPackage.findMany({
      where: anchor ? { ...where, OR: [
        { createdAt: { lt: anchor.createdAt } },
        { createdAt: anchor.createdAt, id: { gt: anchor.id } },
      ] } : where,
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], take: limit + 1, select: planningPackageSelect,
    });
    const packages = rows.slice(0, limit);
    return { packages, nextCursor: rows.length > limit ? packages.at(-1)?.id ?? null : null, allowsOtherPackages: true };
  }

  async freezePackage(sessionId: string, user: AuthUser) {
    return this.db.$transaction(async (tx) => {
      await this.lock(tx, sessionId);
      await assertFreshMutationAuthority(tx, this.permissions, user.keycloakId, 'lms.own.manage', ['GURU']);
      const draft = await tx.assessmentSession.findFirst({
        where: { id: sessionId, status: 'draft', purpose: 'regular', type: 'sumatif',
          teacher: { ...OPERATIONAL_TEACHER_WHERE, user: { ...OPERATIONAL_TEACHER_WHERE.user,
            keycloakId: user.keycloakId } } },
        select: { teacherId: true, title: true, questions: true, weightConfig: true, teachingAssignment: { select: { subject: true } } },
      });
      if (!draft?.teachingAssignment) throw new NotFoundException('Draft sumatif belum tersedia.');
      const snapshots = parseSnapshotQuestions(draft.questions);
      if (!snapshots.length) throw new BadRequestException('Paket memerlukan soal.');
      const key = { teacherId: draft.teacherId, subject: draft.teachingAssignment.subject, title: draft.title };
      const last = await tx.examPackage.findFirst({ where: key, orderBy: { version: 'desc' } });
      const latestQuestions = last ? parseSnapshotQuestions(last.questions) : [];
      // Canonicalize with the runtime parser before comparing persisted jsonb values.
      const withoutChoiceIds = (questions: typeof snapshots) => questions.map((question) => {
        if (question.type !== 'matching') return question;
        const { choiceIds: _choiceIds, ...source } = question;
        return source;
      });
      if (last && JSON.stringify(last.weightConfig) === JSON.stringify(draft.weightConfig) &&
        JSON.stringify(withoutChoiceIds(latestQuestions)) === JSON.stringify(withoutChoiceIds(snapshots))) {
        return { id: last.id, version: last.version };
      }
      return tx.examPackage.create({ data: { ...key,
        questions: snapshots.map(secureMatchingSnapshot) as Prisma.InputJsonValue,
        weightConfig: draft.weightConfig ?? Prisma.DbNull, version: (last?.version ?? 0) + 1 },
        select: { id: true, version: true } });
    });
  }

  async listRequests(user: AuthUser, source?: 'studio' | 'program') {
    const actor = await requireProgramStaff(this.db, user);
    const authority = await programAuthority(this.db, this.permissions, user, actor);
    const requests = await this.db.examScheduleRequest.findMany({
      where: {
        ...(source && { session: { program: source === 'studio' ? { is: null } : { isNot: null } } }),
        ...(!authority.canReadSchool && { OR: [{ requesterId: actor.id },
          { session: { program: { ownerId: actor.id } } }, { session: { program: null, teacher: { userId: actor.id } } }] }),
      },
      orderBy: [{ updatedAt: 'desc' }, { sessionId: 'asc' }], take: 60,
      include: { session: { select: { title: true, academicYear: true, semester: true, status: true, durationMinutes: true, classId: true,
        class: { select: { name: true } },
        program: { select: { ownerId: true, packageId: true, kind: { select: { category: true } },
          classes: { select: { classId: true } } } },
        teacher: { select: { userId: true } }, examSchedule: { select: { publishedAt: true, cancelledAt: true, opensAt: true } } },
      } },
    });
    const classIdsFor = (session: (typeof requests)[number]['session']) =>
      session.program ? session.program.classes.map(({ classId }) => classId) : session.classId ? [session.classId] : [];
    const classIds = [...new Set(requests.flatMap(({ session }) => classIdsFor(session)))];
    const students = classIds.length ? await this.db.student.findMany({
      where: { classId: { in: classIds }, deletedAt: null, status: 'active', user: { deletedAt: null, isActive: true } },
      select: { id: true, classId: true } }) : [];
    const studentsByClass = new Map<string | null, typeof students>();
    for (const student of students) {
      const rows = studentsByClass.get(student.classId);
      if (rows) rows.push(student);
      else studentsByClass.set(student.classId, [student]);
    }
    const asOf = new Date();
    return requests.map(({ session, ...row }) => {
      const roster = classIdsFor(session).flatMap((id) => studentsByClass.get(id) ?? []);
      return {
        ...row, title: session.title, academicYear: session.academicYear, semester: session.semester,
        status: session.status, publishedAt: session.examSchedule?.publishedAt ?? null,
        source: session.program ? 'program' : 'studio',
        boundPackageId: session.program?.packageId ?? null,
        classLabel: session.program ? session.program.classes.length + ' rombel' : session.class?.name ?? null,
        activeParticipants: roster.length, rosterVersion: rosterVersion(roster),
        asOf, durationMinutes: session.durationMinutes, hasPlan: Boolean(session.examSchedule),
        scheduledOpensAt: session.examSchedule?.opensAt ?? null,
        canPublishNow: session.status === 'draft' && authority.manager && !session.examSchedule,
        missing: this.requestMissing(row),
        canEdit: session.status === 'draft' && (authority.manager ||
          (session.program ? session.program.ownerId : session.teacher.userId) === actor.id),
        canPublish: session.status === 'draft' && (authority.manager ||
          (session.program?.kind.category === 'simulation' && session.program.ownerId === actor.id)),
      };
    });
  }

  private requestMissing(row: { packageId: string | null; examDate: Date | null; opensAt: Date | null;
    latestEntryAt: Date | null; closesAt: Date | null; room: string | null; proctorIds: string[] }) {
    return [
      !row.packageId && 'Paket soal', !row.examDate && 'Tanggal', !row.opensAt && 'Jam buka',
      !row.latestEntryAt && 'Batas mulai', !row.closesAt && 'Jam tutup', !row.room && 'Ruang',
      !row.proctorIds.length && 'Proktor',
    ].filter(Boolean);
  }

  private async requestDraft(db: Prisma.TransactionClient, sessionId: string) {
    const session = await db.assessmentSession.findUnique({ where: { id: sessionId }, select: scheduleRequestDraftSelect });
    if (!session || session.status !== 'draft' || session.purpose !== 'regular' || !session.durationMinutes ||
        (!session.program && (session.type !== 'sumatif' || !session.teachingAssignment)))
      throw new NotFoundException('Draf ujian belum tersedia.');
    return session;
  }

  private async assertRequestEditor(db: Prisma.TransactionClient, session: ScheduleRequestDraft, user: AuthUser, write = false) {
    const actor = await requireProgramStaff(db, user, write);
    const authority = await programAuthority(db, this.permissions, user, actor);
    const ownerId = session.program?.ownerId ?? session.teacher.userId;
    if (!authority.manager && (ownerId !== actor.id || (!session.program &&
        !await this.permissions.hasFreshPermission(user.keycloakId, 'lms.own.manage', db))))
      throw new ForbiddenException('Pengajuan ini di luar kewenangan Anda.');
    return actor;
  }

  async requestPackages(sessionId: string, user: AuthUser, after?: string) {
    const session = await this.requestDraft(this.db, sessionId);
    await this.assertRequestEditor(this.db, session, user);
    if (session.program) return { packages: [], nextCursor: null };

    const where = requestPackageScope(session);
    const anchor = after ? await this.db.examPackage.findFirst({
      where: { ...where, id: after }, select: { id: true, createdAt: true },
    }) : null;
    if (after && !anchor) throw new BadRequestException('Halaman paket soal tidak valid.');

    const limit = 100;
    const rows = await this.db.examPackage.findMany({
      where: anchor ? { ...where, OR: [
        { createdAt: { lt: anchor.createdAt } },
        { createdAt: anchor.createdAt, id: { gt: anchor.id } },
      ] } : where,
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], take: limit + 1, select: requestPackageSelect,
    });
    const options = rows.slice(0, limit);
    const nextCursor = rows.length > limit ? options.at(-1)?.id ?? null : null;
    if (!after && nextCursor) {
      const request = await this.db.examScheduleRequest.findUnique({
        where: { sessionId }, select: { packageId: true },
      });
      if (request?.packageId && !options.some(({ id }) => id === request.packageId)) {
        const selected = await this.db.examPackage.findFirst({
          where: { ...where, id: request.packageId }, select: requestPackageSelect,
        });
        if (selected) options.push(selected);
      }
    }
    return { packages: options, nextCursor };
  }

  async saveRequest(sessionId: string, input: ScheduleRequest, user: AuthUser) {
    return this.db.$transaction(async (tx) => {
      await this.lock(tx, sessionId);
      const session = await this.requestDraft(tx, sessionId);
      await this.periods.assertWritablePeriodWithCutoverLock(tx, session);
      const actor = await this.assertRequestEditor(tx, session, user, true);
      if (session.examSchedule) throw new ConflictException('Jadwal sudah tersedia. Ubah melalui detail jadwal.');
      const current = await tx.examScheduleRequest.findUnique({ where: { sessionId }, select: { revision: true } });
      if ((current?.revision ?? 0) !== input.revision) throw new ConflictException('Pengajuan sudah berubah. Muat ulang sebelum menyimpan.');
      const packageId = session.program?.packageId ?? input.packageId ?? null;
      if (!session.program && packageId && !await tx.examPackage.findFirst({
        where: { ...requestPackageScope(session), id: packageId }, select: { id: true },
      })) throw new BadRequestException('Paket soal tidak cocok dengan guru dan mapel sesi.');
      if (input.proctorIds.length && await tx.user.count({ where: { id: { in: input.proctorIds }, ...examStaffWhere } }) !== input.proctorIds.length)
        throw new BadRequestException('Proktor harus staf aktif.');
      const data = { packageId, examDate: input.examDate ? new Date(input.examDate) : null, room: input.room ?? null,
        opensAt: input.opensAt ? new Date(input.opensAt) : null, latestEntryAt: input.latestEntryAt ? new Date(input.latestEntryAt) : null,
        closesAt: input.closesAt ? new Date(input.closesAt) : null, proctorIds: input.proctorIds };
      const saved = await tx.examScheduleRequest.upsert({ where: { sessionId }, create: { sessionId, requesterId: actor.id, ...data },
        update: { ...data, revision: { increment: 1 } } });
      await this.audit(tx, user, sessionId, 'exam.schedule-request', { revision: saved.revision });
      return { ...saved, missing: this.requestMissing(saved) };
    });
  }

  async publishRequest(sessionId: string, confirmation: { revision: number; rosterVersion: string }, user: AuthUser,
    immediateReason?: string) {
    return this.db.$transaction(async (tx) => {
      await this.lock(tx, sessionId);
      const request = await tx.examScheduleRequest.findUnique({ where: { sessionId },
        include: { session: { select: { academicYear: true, semester: true, durationMinutes: true,
          program: { select: programSelect }, examSchedule: { select: { publishedAt: true } } } } } });
      if (!request) throw new NotFoundException('Pengajuan jadwal belum tersedia.');
      await this.periods.assertWritablePeriodWithCutoverLock(tx, request.session);
      if (immediateReason) await this.assertManager(tx, user);
      else await this.assertScheduler(tx, user, request.session.program);
      if (request.revision !== confirmation.revision) throw new ConflictException('Jadwal telah diubah. Periksa ulang rincian pengajuan.');
      if (immediateReason && request.session.examSchedule)
        throw new ConflictException('Jadwal sudah tersedia di daftar Jadwal. Periksa detailnya.');
      if (request.session.examSchedule?.publishedAt) return this.publish(sessionId, user, tx);
      if (this.requestMissing(request).length) throw new ConflictException('Lengkapi semua rincian jadwal sebelum menerbitkan.');
      const parsed = ExamPlanSchema.safeParse({ packageId: request.packageId, room: request.room,
        opensAt: request.opensAt?.toISOString(), latestEntryAt: request.latestEntryAt?.toISOString(),
        closesAt: request.closesAt?.toISOString(), proctorIds: request.proctorIds });
      if (!parsed.success) throw new BadRequestException('Rincian jadwal belum valid.');
      if (immediateReason && latePublicationState({
        opensAt: new Date(parsed.data.opensAt), latestEntryAt: new Date(parsed.data.latestEntryAt),
        closesAt: new Date(parsed.data.closesAt),
      }, request.session.durationMinutes, new Date()) !== 'ready')
        throw new ConflictException('Penerbitan langsung tidak tersedia. Periksa batas masuk dan sisa durasi ujian.');
      await this.plan(sessionId, parsed.data, user, tx, {
        prepareLate: Boolean(immediateReason), confirmedRosterVersion: confirmation.rosterVersion,
      });
      return this.publish(sessionId, user, tx, immediateReason ? { reason: immediateReason } : undefined);
    }, { timeout: 15000 });
  }

  async plan(sessionId: string, input: ExamPlan, user: AuthUser, transaction?: Prisma.TransactionClient,
    { prepareLate = false, confirmedRosterVersion, preparedPrintIdentities }: {
      prepareLate?: boolean;
      confirmedRosterVersion?: string;
      preparedPrintIdentities?: Prisma.ExamParticipantPrintIdentityCreateManyInput[];
    } = {}) {
    const operation = async (tx: Prisma.TransactionClient) => {
      await this.lock(tx, sessionId);
      const session = await tx.assessmentSession.findUnique({
        where: { id: sessionId },
        select: { id: true, classId: true, teacherId: true, status: true, purpose: true, type: true,
          durationMinutes: true, gradeTarget: true, academicYear: true, semester: true, teachingAssignmentId: true,
          class: { select: { grade: true, academicYear: true, isActive: true } },
          teachingAssignment: { select: { subject: true, classId: true, teacherId: true, academicYear: true } },
          examSchedule: { select: { publishedAt: true, agendaId: true } }, program: { select: programSelect },
          scheduleRequest: { select: { sessionId: true } } },
      });
      const assignment = session?.teachingAssignment;
      if (!session?.durationMinutes || session.status !== 'draft' || session.purpose !== 'regular' || session.examSchedule?.publishedAt)
        throw new ConflictException('Pilih draf ujian yang dapat direncanakan.');
      const program = session.program;
      if (!program && (!session.classId || !assignment || session.type !== 'sumatif' ||
          assignment.classId !== session.classId || assignment.teacherId !== session.teacherId ||
          assignment.academicYear !== session.academicYear))
        throw new ConflictException('Pilih draft sumatif berkelas, berdurasi, dan berpenugasan aktif.');
      if (program && (input.packageId !== program.packageId || input.makeupOfSessionId || input.agendaId))
        throw new BadRequestException('Pilih paket program yang tersimpan serta ruang dan proktor sesi.');
      await this.periods.assertWritablePeriodWithCutoverLock(tx, session);
      await this.assertScheduler(tx, user, program);
      if (input.createOnly && (session.examSchedule || session.scheduleRequest))
        throw new ConflictException('Draf ini sudah memiliki pengajuan atau jadwal. Lanjutkan dari rekaman yang tersedia.');
      const opensAt = new Date(input.opensAt), latestEntryAt = new Date(input.latestEntryAt), closesAt = new Date(input.closesAt);
      if (opensAt <= new Date() && !(transaction && prepareLate))
        throw new BadRequestException('Pilih waktu buka di masa depan.');
      const pkg = await tx.examPackage.findFirst({ where: {
        id: input.packageId, teacherId: session.teacherId, ...(assignment ? { subject: assignment.subject } : {}),
        ...(program ? { teacher: OPERATIONAL_TEACHER_WHERE, OR: [
          { teacher: { userId: program.ownerId } }, { sharedForPrograms: true },
        ] } : {}),
      }, select: { id: true, subject: true } });
      if (!pkg) throw new BadRequestException('Paket harus masih tersedia untuk pemilik sesi.');
      if (program) await this.assertProgramClasses(tx, program, session, pkg.subject);
      const proctorIds = input.proctorIds ?? [];
      if (proctorIds.length && await tx.user.count({ where: { id: { in: proctorIds }, ...examStaffWhere } }) !== proctorIds.length)
        throw new BadRequestException('Proktor harus staf aktif.');
      const makeup = input.makeupOfSessionId && input.participantIds;
      let candidates: Map<string, MakeupCandidate> | undefined;
      if (makeup && input.makeupOfSessionId) {
        const original = await tx.assessmentSession.findFirst({ where: {
          id: input.makeupOfSessionId, classId: session.classId, status: 'completed', gradeTarget: session.gradeTarget,
          semester: session.semester, academicYear: session.academicYear,
          teachingAssignmentId: session.teachingAssignmentId,
        }, select: { id: true, teacher: { select: { user: { select: { keycloakId: true } } } } } });
        if (!original) throw new BadRequestException('Sesi asal susulan harus selesai pada penugasan dan target nilai yang sama.');
        if (input.followUp) {
          const { studentId, version } = input.followUp;
          const source = await followUpSource(tx, original.id, original.teacher.user.keycloakId).catch(error => {
            if (error instanceof NotFoundException) return null;
            throw error;
          });
          const [current] = source ? await teacherFollowUps(tx, original.id, source, studentId) : [];
          const decision = current?.decision;
          if (!current || !decision || decision.choice === 'remedial' || decision.evidenceVersion !== version) {
            throw new ConflictException({
              code: 'EXAM_FOLLOW_UP_CHANGED',
              message: 'Usulan Guru sudah berubah. Buka kembali daftar tindak lanjut untuk memeriksa usulan terbaru.',
            });
          }
          if (current.version !== version || !current.choices.includes(decision.choice)) {
            throw new ConflictException({
              code: 'EXAM_FOLLOW_UP_CHANGED',
              message: 'Bukti sumber berubah. Kembalikan usulan agar Guru meninjau dan mengajukannya kembali.',
            });
          }
        }
        await assertNoLearningRemedialForMakeup(tx, original.id, makeup);
        const eligible = await this.makeupCandidates(tx, original.id, makeup);
        if (makeup.some((id) => !eligible.has(id))) {
          throw new ConflictException('Pilih peserta absen atau peserta dengan nilai awal di bawah KKTP resmi.');
        }
        const existing = await tx.examSchedule.findFirst({
          where: { ...makeupFollowUpWhere(original.id), sessionId: { not: sessionId },
            participants: { some: { studentId: { in: makeup } } } }, select: { sessionId: true },
        });
        if (existing) throw new ConflictException('Peserta sudah memiliki draf atau jadwal susulan. Buka jadwal yang tersedia.');
        candidates = eligible;
      }
      const classFilter = program ? { in: program.classes.map(({ classId }) => classId) } : session.classId;
      const roster = await tx.student.findMany({ where: { classId: classFilter, deletedAt: null, status: 'active',
        user: { isActive: true, deletedAt: null }, ...(input.participantIds ? { id: { in: input.participantIds } } : {}) },
        select: { id: true, classId: true }, take: 501 });
      if (confirmedRosterVersion !== undefined && rosterVersion(roster) !== confirmedRosterVersion)
        throw new ConflictException('Daftar peserta berubah. Tinjau ulang daftar sebelum menerbitkan.');
      if (!roster.length || roster.length > 500 || (input.participantIds && roster.length !== input.participantIds.length))
        throw new BadRequestException('Rombel atau peserta susulan tidak valid.');
      const placements = new Map(input.roomAssignments?.flatMap(({ slotId, studentIds }) =>
        studentIds.map((studentId) => [studentId, slotId] as const)) ?? []);
      let room = input.room ?? '';
      let cohortGrade: number | null = null;
      if (input.agendaId) {
        if (!session.class?.isActive || session.class.academicYear !== session.academicYear ||
          placements.size !== roster.length || roster.some(({ id }) => !placements.has(id)))
          throw new BadRequestException('Tempatkan setiap peserta rombel tepat satu kali.');
        cohortGrade = session.class.grade;
        const slots = await this.validatePlacement(tx, sessionId, input.agendaId, cohortGrade, session, opensAt, closesAt, placements, false);
        room = (slots.length === 1 ? slots[0]?.room : null) ?? 'Beberapa ruang';
      } else {
        await assertNoAgendaProctorConflict(tx, { opensAt, closesAt }, proctorIds);
      }
      const roomKey = examRoomKey(room);
      if (!roomKey || roomKey.length > 80) throw new BadRequestException('Nama ruang tidak valid.');
      const values = { packageId: pkg.id, room, roomKey, agendaId: input.agendaId ?? null, cohortGrade,
        opensAt, latestEntryAt, closesAt, makeupOfSessionId: input.makeupOfSessionId ?? null };
      await tx.examSchedule.upsert({ where: { sessionId }, create: { sessionId, ...values }, update: values });
      const priorAgendaId = session.examSchedule?.agendaId ?? null;
      if (priorAgendaId !== values.agendaId) {
        await tx.examAgenda.updateMany({ where: { id: { in: [priorAgendaId, values.agendaId].filter((id) => id !== null) } },
          data: { revision: { increment: 1 } } });
      }
      await tx.examProctor.deleteMany({ where: { sessionId } });
      if (proctorIds.length) await tx.examProctor.createMany({ data: proctorIds.map((userId) => ({ sessionId, userId })) });
      let printIdentities = preparedPrintIdentities;
      if (input.agendaId && !printIdentities) {
        const stored = session.examSchedule ? await tx.examParticipantPrintIdentity.findMany({ where: { sessionId } }) : [];
        const storedByStudent = new Map(stored.map(identity => [identity.studentId, identity]));
        const missingIds = roster.filter(({ id }) => !storedByStudent.has(id)).map(({ id }) => id);
        const missing = missingIds.length ? await tx.student.findMany({
          where: { id: { in: missingIds }, deletedAt: null, status: 'active', user: { isActive: true, deletedAt: null } },
          select: { id: true, nis: true, classId: true, class: { select: { name: true } }, user: { select: { fullName: true } } },
        }) : [];
        const missingByStudent = new Map(missing.map(student => [student.id, student]));
        printIdentities = roster.map(({ id: studentId, classId }) => {
          const original = storedByStudent.get(studentId);
          if (original) return original;
          const student = missingByStudent.get(studentId);
          const slotId = placements.get(studentId);
          if (!student?.class || student.classId !== classId || !slotId)
            throw new ConflictException('Identitas cetak peserta baru berubah. Periksa kembali rencana.');
          return { sessionId, studentId, nis: student.nis, fullName: student.user.fullName, className: student.class.name,
            number: null, seat: null, originalRoomSlotId: slotId };
        });
      }
      await tx.examParticipant.deleteMany({ where: { sessionId } });
      await tx.examParticipant.createMany({ data: roster.map(({ id, classId }) => {
        const item = candidates?.get(id);
        return { sessionId, studentId: id, ...(program ? { rosterClassId: classId } : {}),
          roomSlotId: placements.get(id) ?? null, makeupSourceGradeId: item?.gradeId,
          makeupGradeSnapshot: item?.snapshot };
      }) });
      if (printIdentities?.length) await tx.examParticipantPrintIdentity.createMany({ data: printIdentities });
      await this.audit(tx, user, sessionId, 'exam.plan', { opensAt: input.opensAt, closesAt: input.closesAt, participantCount: roster.length });
      return tx.examSchedule.findUniqueOrThrow({ where: { sessionId }, select: examWindowSelect });
    };
    return transaction ? operation(transaction) : this.db.$transaction(operation);
  }

  private async validatePlacement(tx: Prisma.TransactionClient, sessionId: string, agendaId: string, cohortGrade: number,
    period: { academicYear: string; semester: number }, opensAt: Date, closesAt: Date,
    placements: ReadonlyMap<string, string>, publishing: boolean) {
    const slotIds = [...new Set(placements.values())];
    const schedule = await tx.examAgenda.findFirst({ where: { id: agendaId,
      academicYear: period.academicYear, semester: period.semester,
      opensAt: { lte: opensAt }, closesAt: { gte: closesAt },
      proctors: { some: { grade: cohortGrade, user: examStaffWhere } },
    }, select: { opensAt: true, closesAt: true,
      proctors: { where: { grade: cohortGrade }, select: { userId: true } } } });
    if (!schedule) throw new ConflictException('Agenda atau proktor aktif untuk angkatan belum sesuai.');
    await assertNoDirectProctorConflict(tx, schedule, schedule.proctors.map(({ userId }) => userId));
    const slots = await tx.examRoomSlot.findMany({ where: { id: { in: slotIds }, agendaId,
      opensAt: { lte: opensAt }, closesAt: { gte: closesAt }, supervisor: examStaffWhere },
      select: { id: true, room: true, capacity: true } });
    if (slots.length !== slotIds.length) throw new ConflictException('Slot atau Pengawas Ruang tidak sesuai.');
    const assigned = await tx.examParticipant.findMany({ where: { roomSlotId: { in: slotIds },
      schedule: { sessionId: { not: sessionId }, publishedAt: { not: null }, cancelledAt: null } },
      select: { roomSlotId: true, studentId: true }, take: 15_001 });
    const occupied = new Map(slotIds.map((id) => [id, new Set<string>()]));
    for (const row of assigned) {
      if (row.roomSlotId) occupied.get(row.roomSlotId)?.add(row.studentId);
    }
    for (const [studentId, slotId] of placements) {
      const people = occupied.get(slotId);
      if (!people || people.has(studentId)) throw new ConflictException('Peserta sudah memiliki tempat di slot ini.');
      people.add(studentId);
    }
    if (assigned.length > 15_000 || slots.some(({ id, capacity }) => occupied.get(id)!.size > capacity))
      throw new ConflictException('Jumlah peserta melebihi kapasitas ruang.');
    if (publishing) {
      const prior = await tx.examSchedule.findFirst({ where: { agendaId: null, publishedAt: { not: null }, cancelledAt: null,
        opensAt: { lt: closesAt }, closesAt: { gt: opensAt }, roomKey: { in: slots.map(({ room }) => examRoomKey(room)) },
      }, select: { sessionId: true } });
      if (prior) throw new ConflictException('Slot bertabrakan dengan jadwal lama.');
    }
    return slots;
  }

  private async assertFinalRoster(tx: Prisma.TransactionClient, classIds: string[],
    approved: readonly { id: string; classId: string | null }[], makeup: boolean) {
    const error = new ConflictException('Daftar peserta berubah atau sedang diperbarui. Tinjau ulang sebelum menerbitkan.');
    if (!classIds.length) throw error;
    const scope = Prisma.join(classIds.map(id => Prisma.sql`${id}::uuid`));
    try {
      // Class writes also protect against new members between this read and commit.
      const classes = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        SELECT id FROM academic.classes WHERE id IN (${scope}) ORDER BY id FOR UPDATE NOWAIT`);
      if (classes.length !== classIds.length) throw error;
      // Lock inactive members too, so activation and departures cannot invalidate the confirmed roster.
      const rows = await tx.$queryRaw<Array<{ id: string; classId: string; active: boolean }>>(Prisma.sql`
        SELECT s.id, s.class_id AS "classId",
          (s.status = 'active' AND s.deleted_at IS NULL AND u.is_active AND u.deleted_at IS NULL) AS active
        FROM student.students s JOIN auth.users u ON u.id = s.user_id
        WHERE s.class_id IN (${scope})
        ORDER BY s.id FOR SHARE OF s, u NOWAIT`);
      const approvedIds = new Set(approved.map(({ id }) => id));
      const current = rows.filter(row => row.active && (!makeup || approvedIds.has(row.id)));
      if (rosterVersion(current) !== rosterVersion(approved)) throw error;
    } catch (cause) {
      if (cause instanceof Prisma.PrismaClientKnownRequestError && cause.code === 'P2010' && cause.meta?.code === '55P03')
        throw error;
      throw cause;
    }
  }

  async publish(sessionId: string, user: AuthUser, transaction?: Prisma.TransactionClient,
    immediate?: { reason: string; version?: string }) {
    const operation = async (tx: Prisma.TransactionClient) => {
      await this.lock(tx, sessionId);
      const draft = await tx.examSchedule.findUnique({
        where: { sessionId }, include: { session: { include: { class: { select: { grade: true, academicYear: true, isActive: true } },
          program: { select: programSelect } } }, package: { include: { teacher: { select: { userId: true } } } }, participants: {
          select: { studentId: true, rosterClassId: true, roomSlotId: true, makeupSourceGradeId: true, makeupGradeSnapshot: true,
            student: { select: { deletedAt: true, classId: true, status: true,
            user: { select: { isActive: true, deletedAt: true } } } } },
        }, proctors: { select: { userId: true, user: { select: { isActive: true, deletedAt: true, staff: { select: { deletedAt: true } } } } } } },
      });
      if (!draft || draft.cancelledAt) throw new NotFoundException('Rencana ujian belum tersedia.');
      await this.periods.assertWritablePeriodWithCutoverLock(tx, draft.session);
      const program = draft.session.program;
      if (immediate) await this.assertManager(tx, user);
      else await this.assertScheduler(tx, user, program);
      if (!immediate && draft.publishedAt)
        return tx.examSchedule.findUniqueOrThrow({ where: { sessionId }, select: examWindowSelect });
      const now = new Date();
      if (draft.publishedAt || draft.session.status !== 'draft' || (!immediate && draft.opensAt <= now) ||
          (immediate?.version && this.scheduleVersion(draft, draft.participants) !== immediate.version))
        throw new ConflictException('Status atau waktu ujian berubah. Muat ulang dan periksa rencana.');
      if (immediate && (latePublicationState(draft, draft.session.durationMinutes, now) !== 'ready' ||
          await tx.assessmentResponse.count({ where: { sessionId } })))
        throw new ConflictException('Penerbitan langsung tidak tersedia. Periksa batas masuk, durasi, atau histori pengerjaan.');
      const opensAt = immediate ? now : draft.opensAt;
      const programClasses = new Set(program?.classes.map(({ classId }) => classId));
      const students = draft.participants.filter(({ student, rosterClassId }) => (program
        ? Boolean(rosterClassId && rosterClassId === student.classId && programClasses.has(rosterClassId))
        : student.classId === draft.session.classId) &&
        student.status === 'active' && !student.deletedAt && student.user.isActive && !student.user.deletedAt);
      const currentCount = draft.makeupOfSessionId ? students.length : await tx.student.count({
        where: { classId: program ? { in: [...programClasses] } : draft.session.classId, status: 'active', deletedAt: null,
          user: { isActive: true, deletedAt: null } },
      });
      if (students.length !== draft.participants.length || !students.length ||
          currentCount !== students.length ||
          draft.proctors.some(({ user }) => !user.isActive || user.deletedAt || user.staff?.deletedAt !== null))
        throw new ConflictException('Daftar peserta atau proktor berubah. Simpan ulang rencana.');
      if (draft.makeupOfSessionId) {
        const studentIds = students.map(({ studentId }) => studentId);
        const candidates = await this.makeupCandidates(tx, draft.makeupOfSessionId, studentIds);
        for (const participant of students) {
          const candidate = candidates.get(participant.studentId);
          const stored = participant.makeupSourceGradeId ? readMakeupGradeSnapshot(participant.makeupGradeSnapshot) : null;
          if (!candidate || participant.makeupSourceGradeId !== (candidate.gradeId ?? null) ||
              (stored && (stored.originalGradeVersion !== candidate.snapshot?.originalGradeVersion ||
                stored.kktp !== candidate.snapshot?.kktp || stored.provenance !== candidate.snapshot?.provenance))) {
            throw new ConflictException('Data peserta, nilai awal, atau KKTP berubah. Simpan ulang rencana susulan.');
          }
        }
        await assertNoLearningRemedialForMakeup(tx, draft.makeupOfSessionId, studentIds);
        const scheduledAgain = await tx.examSchedule.findFirst({
          where: { sessionId: { not: sessionId }, publishedAt: { not: null }, cancelledAt: null,
            makeupOfSessionId: draft.makeupOfSessionId,
            participants: { some: { studentId: { in: studentIds } } } },
          select: { sessionId: true },
        });
        if (scheduledAgain) throw new ConflictException('Sebagian peserta sudah terdaftar pada jadwal susulan ujian ini.');
      }
      if (draft.agendaId) {
        if (!draft.session.class?.isActive || draft.cohortGrade !== draft.session.class.grade ||
          draft.session.class.academicYear !== draft.session.academicYear || students.some(({ roomSlotId }) => !roomSlotId)) {
          throw new ConflictException('Angkatan atau penempatan peserta telah berubah.');
        }
        await this.validatePlacement(tx, sessionId, draft.agendaId, draft.cohortGrade!, draft.session, opensAt, draft.closesAt,
          new Map(students.map(({ studentId, roomSlotId }) => [studentId, roomSlotId!])), true);
      } else {
        await assertNoAgendaProctorConflict(tx, { opensAt, closesAt: draft.closesAt }, draft.proctors.map(({ userId }) => userId));
        const roomReserved = await tx.examRoomSlot.findFirst({ where: {
          opensAt: { lt: draft.closesAt }, closesAt: { gt: opensAt }, OR: [
            { roomKey: draft.roomKey }, { supervisorId: { in: draft.proctors.map(({ userId }) => userId) } },
          ],
        }, select: { id: true } });
        if (roomReserved) throw new ConflictException('Waktu ruang atau Pengawas bertabrakan dengan slot agenda.');
      }
      const conflict = await tx.examSchedule.findFirst({ where: {
        sessionId: { not: sessionId }, publishedAt: { not: null }, cancelledAt: null,
        opensAt: { lt: draft.closesAt }, closesAt: { gt: opensAt },
        OR: [
          ...(!draft.agendaId ? [
            { agendaId: null, roomKey: draft.roomKey },
            { proctors: { some: { userId: { in: draft.proctors.map(({ userId }) => userId) } } } },
          ] : []),
          { participants: { some: { studentId: { in: students.map(({ studentId }) => studentId) } } } },
        ],
      }, select: { sessionId: true } });
      if (conflict) throw new ConflictException('Jadwal bertabrakan dengan ruang, peserta, atau proktor yang sama.');
      const assignmentId = draft.session.teachingAssignmentId;
      const classId = draft.session.classId;
      if (draft.package.teacherId !== draft.session.teacherId || (!program && (!classId || !assignmentId)))
        throw new ConflictException('Penugasan ujian berubah. Periksa kembali rencana.');
      if (program) {
        if (program.packageId !== draft.packageId || (!draft.package.sharedForPrograms && draft.package.teacher.userId !== program.ownerId))
          throw new ConflictException('Paket program tidak lagi tersedia untuk pemiliknya.');
        await this.assertProgramClasses(tx, program, draft.session, draft.package.subject);
      }
      const activated = await tx.assessmentSession.updateMany({ where: {
        id: sessionId,
        status: 'draft',
        classId,
        teachingAssignmentId: assignmentId,
        teacher: OPERATIONAL_TEACHER_WHERE,
        ...(!program ? { teachingAssignment: { is: {
          classId: classId!, teacherId: draft.session.teacherId,
          subject: draft.package.subject, academicYear: draft.session.academicYear,
        } } } : {}),
      }, data: {
        status: 'active', dueAt: draft.closesAt, questions: draft.package.questions as Prisma.InputJsonValue,
        weightConfig: draft.package.weightConfig ?? Prisma.DbNull,
      } });
      if (activated.count !== 1) throw new ConflictException('Penugasan atau guru ujian sudah berubah. Periksa kembali rencana.');
      const publishedAt = new Date();
      if (immediate && latePublicationState(draft, draft.session.durationMinutes, publishedAt) !== 'ready')
        throw new ConflictException('Batas masuk atau sisa waktu berubah. Atur jadwal baru sebelum menerbitkan.');
      await this.audit(tx, user, sessionId, 'exam.publish', {
        before: 'draft', after: 'published', packageId: draft.packageId,
        ...(immediate ? { reason: immediate.reason, plannedOpensAt: draft.opensAt.toISOString(),
          actualOpensAt: publishedAt.toISOString(), latestEntryAt: draft.latestEntryAt.toISOString(),
          closesAt: draft.closesAt.toISOString() } : {}),
      });
      const updated = await tx.examSchedule.update({ where: { sessionId },
        data: { publishedAt, ...(immediate ? { opensAt: publishedAt } : {}) }, select: examWindowSelect });
      if (immediate && latePublicationState(draft, draft.session.durationMinutes, new Date()) !== 'ready')
        throw new ConflictException('Batas masuk atau sisa waktu berubah. Atur jadwal baru sebelum menerbitkan.');
      await this.assertFinalRoster(tx, program ? [...programClasses] : classId ? [classId] : [],
        students.map(({ studentId, student }) => ({ id: studentId, classId: student.classId })), Boolean(draft.makeupOfSessionId));
      return updated;
    };
    return transaction ? operation(transaction) : this.db.$transaction(operation);
  }

  async recordIncident(sessionId: string, input: ExamIncidentInput, user: AuthUser) {
    return this.db.$transaction(async (tx) => {
      await this.lock(tx, sessionId);
      const where: Prisma.ExamScheduleWhereInput = { sessionId, publishedAt: { not: null }, cancelledAt: null };
      await acquireIdentityMutationLock(tx);
      const managerRole = user.roles.some((role) => managerRoles.includes(role));
      const canManage = managerRole && await this.hasManagerAuthority(user, tx);
      if (!canManage) {
        if (input.kind === 'school') throw new ForbiddenException('Insiden sekolah memerlukan panitia.');
        where.OR = [
          { proctors: { some: { user: { keycloakId: user.keycloakId, ...examStaffWhere } } } },
          ...(input.kind === 'device' ? this.cohortScope(user.keycloakId) : []),
        ];
      }
      const schedule = await tx.examSchedule.findFirst({ where, select: { agendaId: true } });
      if (!schedule) {
        if (managerRole && !canManage) throw new ForbiddenException('Kewenangan melaporkan insiden tidak berlaku untuk sesi ini.');
        throw new NotFoundException('Insiden hanya untuk sesi dalam cakupan Anda.');
      }
      if (schedule.agendaId && input.kind === 'room')
        throw new BadRequestException('Catat gangguan pada ruang fisik di Operasional Ujian.');
      return tx.examIncident.create({ data: { sessionId, ...input, createdBy: user.keycloakId },
        select: { id: true, kind: true, reason: true, createdAt: true } });
    });
  }


  async transferDevice(sessionId: string, input: TransferDeviceInput, user: AuthUser) {
    return this.db.$transaction(async (tx) => {
      await this.lock(tx, sessionId);
      const period = await tx.examSchedule.findUnique({ where: { sessionId },
        select: { session: { select: { academicYear: true, semester: true } } } });
      if (!period) throw new NotFoundException('Sesi di luar mandat Proktor.');
      await this.periods.assertWritablePeriodWithSharedCutoverLock(tx, period.session);
      await acquireIdentityMutationLock(tx);
      const schedule = await tx.examSchedule.findFirst({ where: { sessionId, OR: this.cohortScope(user.keycloakId, true) },
        select: { closesAt: true, opensAt: true, session: { select: { status: true, durationMinutes: true } } } });
      if (!schedule) throw new NotFoundException('Sesi di luar mandat Proktor.');
      const student = await tx.examParticipant.findFirst({ where: { sessionId, studentId: input.studentId,
        roomSlotId: input.slotId, student: { status: 'active', deletedAt: null, user: { isActive: true, deletedAt: null } },
      }, select: { studentId: true } });
      if (!student) throw new NotFoundException('Peserta tidak berada di ruang dan sesi yang dipilih.');
      await tx.$queryRaw`SELECT student_id FROM academic.exam_participants
        WHERE session_id = ${sessionId}::uuid AND student_id = ${input.studentId}::uuid FOR UPDATE`;
      const current = await tx.examParticipant.findUniqueOrThrow({
        where: { sessionId_studentId: { sessionId, studentId: input.studentId } },
        select: { deviceVersion: true, deviceHash: true, extraMinutes: true },
      });
      const previous = await tx.auditLog.findFirst({ where: {
        actorId: user.keycloakId, resourceId: sessionId, action: 'exam.device.transfer',
        metadata: { path: ['intentId'], equals: input.intentId },
      }, select: { metadata: true } });
      const deviceHash = examDeviceHash(input.newDeviceId);
      if (previous) {
        const metadata = previous.metadata;
        if (metadata && typeof metadata === 'object' && !Array.isArray(metadata) &&
          metadata.studentId === input.studentId && metadata.slotId === input.slotId &&
          metadata.reason === input.reason && metadata.before === input.expectedVersion &&
          current.deviceVersion === input.expectedVersion + 1 && current.deviceHash === deviceHash) {
          return { deviceVersion: current.deviceVersion };
        }
        throw new ConflictException('Permintaan transfer berbeda atau tidak lagi mutakhir.');
      }
      const attempt = await tx.assessmentResponse.findUnique({
        where: { sessionId_studentId: { sessionId, studentId: input.studentId } },
        select: { startedAt: true, submittedAt: true },
      });
      const now = new Date();
      if (schedule.session.status !== 'active' || now < schedule.opensAt || !attempt?.startedAt || attempt.submittedAt ||
        !schedule.session.durationMinutes ||
        now >= examDeadline(schedule.closesAt, attempt.startedAt, schedule.session.durationMinutes, current.extraMinutes))
        throw new ConflictException('Attempt belum mulai, sudah terkirim, atau waktunya habis.');
      if (!current.deviceHash || current.deviceHash === deviceHash || current.deviceVersion !== input.expectedVersion)
        throw new ConflictException('Perangkat atau versi penugasan berubah. Muat ulang rincian.');
      const result = await tx.examParticipant.update({
        where: { sessionId_studentId: { sessionId, studentId: input.studentId } },
        data: { deviceVersion: { increment: 1 }, deviceHash, deviceRecovery: Prisma.DbNull }, select: { deviceVersion: true },
      });
      await this.audit(tx, user, sessionId, 'exam.device.transfer', {
        intentId: input.intentId, studentId: input.studentId, slotId: input.slotId, reason: input.reason,
        before: current.deviceVersion, after: result.deviceVersion,
      });
      return result;
    });
  }

  async cancel(sessionId: string, reason: string, user: AuthUser) {
    return this.db.$transaction(async (tx) => {
      await this.lock(tx, sessionId);
      await this.assertManager(tx, user);
      const schedule = await tx.examSchedule.findUnique({ where: { sessionId },
        select: { cancelledAt: true, session: { select: { status: true, academicYear: true, semester: true } } } });
      if (!schedule) throw new NotFoundException('Jadwal ujian tidak tersedia.');
      if (schedule.cancelledAt) return { cancelledAt: schedule.cancelledAt };
      await this.periods.assertWritablePeriodWithCutoverLock(tx, schedule.session);
      const started = await tx.assessmentResponse.count({ where: { sessionId, startedAt: { not: null } } });
      if (started || !['draft', 'active'].includes(schedule.session.status)) {
        throw new ConflictException('Gunakan catatan insiden bila peserta sudah memulai ujian.');
      }
      const cancelledAt = new Date();
      await tx.assessmentSession.update({ where: { id: sessionId }, data: { status: 'cancelled' } });
      await tx.examSchedule.update({ where: { sessionId }, data: { cancelledAt } });
      await this.audit(tx, user, sessionId, 'exam.cancel', { before: schedule.session.status, after: 'cancelled', reason });
      return { cancelledAt };
    });
  }

  async decide(sessionId: string, incidentId: string, input: ExamDecision, user: AuthUser) {
    return this.db.$transaction(async (tx) => {
      await this.lock(tx, sessionId);
      await this.assertManager(tx, user);
      const incident = await tx.examIncident.findFirst({
        where: { id: incidentId, sessionId, studentId: null, resolvedAt: null, schedule: { cancelledAt: null } },
        select: { id: true, kind: true, createdBy: true, schedule: { select: {
          closesAt: true, session: { select: { status: true } },
        } } },
      });
      if (!incident) throw new ConflictException('Insiden telah diputuskan atau tidak tersedia.');
      if ((incident.kind !== 'device' || input.studentIds.length > 1) && incident.createdBy === user.keycloakId)
        throw new ForbiddenException('Keputusan kelompok memerlukan petugas kedua.');
      const roster = await tx.examParticipant.findMany({ where: { sessionId, studentId: { in: input.studentIds } },
        select: { studentId: true, extraMinutes: true, deviceVersion: true } });
      if (roster.length !== input.studentIds.length) throw new BadRequestException('Peserta berada di luar sesi.');
      if (input.decision === 'extra_time' && roster.some((entry) => entry.extraMinutes + input.extraMinutes! > 120))
        throw new ConflictException('Akumulasi tambahan waktu melebihi 120 menit.');
      if (input.decision === 'extra_time' || input.decision === 'transfer') {
        if (incident.schedule.session.status !== 'active' || incident.schedule.closesAt <= new Date())
          throw new ConflictException('Jendela ujian sudah ditutup. Gunakan tindak lanjut susulan bila diperlukan.');
        const count = await tx.assessmentResponse.count({ where: { sessionId, studentId: { in: input.studentIds },
          submittedAt: { not: null } } });
        if (count) throw new ConflictException('Jawaban yang sudah terkirim tidak dapat dibuka kembali.');
        await tx.examParticipant.updateMany({ where: { sessionId, studentId: { in: input.studentIds } },
          data: input.decision === 'extra_time' ? { extraMinutes: { increment: input.extraMinutes } }
            : { deviceHash: examDeviceHash(input.newDeviceId!), deviceVersion: { increment: 1 }, deviceRecovery: Prisma.DbNull } });
      }
      await this.audit(tx, user, sessionId, 'exam.incident.resolve', {
        incidentId, before: roster, decision: input.decision, reason: input.reason,
        after: roster.map((entry) => ({ ...entry,
          extraMinutes: entry.extraMinutes + (input.extraMinutes ?? 0),
          deviceVersion: entry.deviceVersion + (input.decision === 'transfer' ? 1 : 0),
        })),
      });
      return tx.examIncident.update({ where: { id: incident.id }, data: {
        decision: input.decision, decisionNote: input.reason, resolvedBy: user.keycloakId, resolvedAt: new Date(),
      } });
    });
  }
}
