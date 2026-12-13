import { createHash } from 'node:crypto';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { ExamFollowUpChoice, Prisma } from '@prisma/client';
import { z } from 'zod';
import { resolveKktpThreshold } from '../academic/kktp-resolver';
import { continuationSnapshot } from './exam-continuation';
import { parseSnapshotQuestions } from './assessment-runtime';
import { OPERATIONAL_TEACHER_WHERE } from '../common/helpers/operational-teacher';

export const SaveExamFollowUpSchema = z.object({
  choice: z.enum(['absence', 'remedial', 'improvement', 'continuation']),
  version: z.string().regex(/^[a-f0-9]{64}$/),
  note: z.string().trim().max(500).optional(),
  packageId: z.string().uuid().optional(),
}).strict();
export type SaveExamFollowUp = z.infer<typeof SaveExamFollowUpSchema>;
export const ApproveFollowUpsSchema = z.object({
  choice: z.enum(['absence','improvement']),
  packageId: z.string().uuid(),
  participants: z.array(z.object({ studentId: z.string().uuid(), version: z.string().regex(/^[a-f0-9]{64}$/) }).strict())
    .min(1).max(50).refine(rows => new Set(rows.map(row => row.studentId)).size === rows.length),
}).strict();
export type ApproveFollowUps = z.infer<typeof ApproveFollowUpsSchema>;
export const ReviewExamFollowUpSchema = z.object({
  createdAt: z.string().datetime(),
  reason: z.string().trim().min(1).max(500).optional(),
}).strict();
export type ReviewExamFollowUp = z.infer<typeof ReviewExamFollowUpSchema>;

interface Evidence {
  completed: boolean;
  attendance: string | null;
  submitted: boolean;
  started: boolean;
  late: string | null;
  hasIncident: boolean;
  grade: number | null;
  threshold: number | null;
  pendingEssay: boolean;
}

export function followUpKind(e: Evidence) {
  if (e.late === 'pending') return 'late';
  if (e.hasIncident || e.late === 'rejected') return 'incident';
  if (e.submitted && e.pendingEssay && e.grade === null) return 'essay';
  if (e.grade !== null) return e.threshold !== null && e.grade < e.threshold ? 'remedial' : null;
  if (e.submitted) return 'review';
  if (!e.completed) return null;
  return !e.started && ['izin', 'sakit', 'alpha'].includes(e.attendance ?? '') ? 'absence' : 'verify';
}

export const decisionSelect = { choice: true, note: true, createdAt: true, evidenceVersion: true, packageId: true } satisfies Prisma.ExamFollowUpSelect;
export const makeupFollowUpWhere = (sessionId: string) => ({
  makeupOfSessionId: sessionId, cancelledAt: null, session: { status: { not: 'cancelled' } },
}) satisfies Prisma.ExamScheduleWhereInput;
type SourceGrade = { sourceAssessmentSessionId: string | null; studentId: string };

export async function assertNoOfficialMakeupForRemedial(tx: Prisma.TransactionClient, grades: readonly SourceGrade[]) {
  const sources = grades.flatMap(({ sourceAssessmentSessionId, studentId }) =>
    sourceAssessmentSessionId ? [{ sessionId: sourceAssessmentSessionId, studentId }] : []);
  if (!sources.length) return;

  const [decision, participant] = await Promise.all([
    tx.examFollowUp.findFirst({ where: { choice: 'improvement', OR: sources }, select: { studentId: true } }),
    tx.examParticipant.findFirst({
      where: { OR: sources.map(({ sessionId, studentId }) => ({ studentId, schedule: makeupFollowUpWhere(sessionId) })) },
      select: { sessionId: true },
    }),
  ]);
  if (decision || participant) {
    throw new ConflictException('Peserta sudah memiliki usulan atau jadwal perbaikan UTS/UAS. Lanjutkan dari jalur tersebut.');
  }
}

export async function assertNoLearningRemedialForMakeup(tx: Prisma.TransactionClient, sessionId: string, studentIds: string[]) {
  const [decision, participant] = await Promise.all([
    tx.examFollowUp.findFirst({
      where: { sessionId, studentId: { in: studentIds }, choice: 'remedial' }, select: { studentId: true },
    }),
    tx.remedialParticipant.findFirst({
      where: { sourceGrade: { sourceAssessmentSessionId: sessionId }, studentId: { in: studentIds },
        status: { not: 'cancelled' }, session: { status: { not: 'cancelled' } } },
      select: { id: true },
    }),
  ]);
  if (decision || participant) {
    throw new ConflictException('Peserta sudah memiliki keputusan atau sesi remedial pembelajaran. Lanjutkan dari jalur tersebut.');
  }
}

const linkedSelect = {
  sessionId: true, room: true, opensAt: true, latestEntryAt: true, closesAt: true, publishedAt: true,
} satisfies Prisma.ExamScheduleSelect;
const scheduledChoices = ['absence', 'improvement', 'continuation'] as const;
export const FollowUpQueueGroupSchema = z.object({
  sessionId: z.string().uuid(), packageId: z.string().uuid(), choice: z.enum(scheduledChoices),
});
export const TeacherFollowUpGroupFilterSchema = z.object({
  className: z.string().trim().min(1).max(120).optional(), choice: z.enum(scheduledChoices).optional(),
});
export type TeacherFollowUpGroupFilter = z.infer<typeof TeacherFollowUpGroupFilterSchema>;
export type FollowUpQueueGroup = z.infer<typeof FollowUpQueueGroupSchema>;
export type FollowUpCursor = { createdAt: Date; sessionId: string; studentId: string };

export async function followUpSource(db: Prisma.TransactionClient, sessionId: string, keycloakId: string) {
  const teacher = { ...OPERATIONAL_TEACHER_WHERE, user: { ...OPERATIONAL_TEACHER_WHERE.user, keycloakId } };
  const exam = await db.assessmentSession.findFirst({
    where: { id: sessionId, teacher, teachingAssignment: { teacher }, type: 'sumatif', purpose: 'regular',
      gradeTarget: { in: ['uts','uas'] }, status: { in: ['active','completed'] },
      examSchedule: { publishedAt: { not: null }, cancelledAt: null, makeupOfSessionId: null } },
    select: { status: true, semester: true, academicYear: true, classId: true, teacherId: true, durationMinutes: true,
      gradeTarget: true, class: { select: { grade: true, isActive: true, academicYear: true } },
      questions: true, weightConfig: true, teacher: { select: { userId: true } },
      teachingAssignment: { select: { id: true, subject: true, classId: true, academicYear: true } }, module: { select: { kktp: true } }, examSchedule: { select: { room: true, packageId: true, package: { select: { title: true, version: true } } } } },
  });
  if (!exam?.teachingAssignment || exam.classId !== exam.teachingAssignment.classId ||
      (exam.gradeTarget !== 'uts' && exam.gradeTarget !== 'uas'))
    throw new NotFoundException('Sesi tidak tersedia dalam penugasan Anda.');
  return { ...exam, gradeTarget: exam.gradeTarget, teachingAssignment: exam.teachingAssignment, subject: exam.teachingAssignment.subject };
}

export async function teacherFollowUps(db: Prisma.TransactionClient, sessionId: string,
  source: Awaited<ReturnType<typeof followUpSource>>, studentId?: string, ignoreScheduleId?: string) {
  const [roster, responses, grades, threshold, linked, reviews] = await Promise.all([
    db.examParticipant.findMany({ where: { sessionId, studentId, student: { classId: source.classId, status: 'active', deletedAt: null,
      user: { isActive: true, deletedAt: null } } }, orderBy: { studentId: 'asc' },
      select: { studentId: true, attendanceStatus: true, attendanceRevision: true, attendanceRecordedAt: true,
        followUp: { select: decisionSelect }, student: { select: { user: { select: { fullName: true } } } },
        incidents: { where: { resolvedAt: null }, select: { id: true }, orderBy: { id: 'asc' } } } }),
    db.assessmentResponse.findMany({ where: { sessionId, studentId }, select: { id: true, studentId: true, startedAt: true, submittedAt: true,
      lateSubmissionStatus: true, answeredCount: true, itemScores: true, updatedAt: true, answers: true, lastSavedAt: true } }),
    db.grade.findMany({ where: { archivedAt: null, studentId, OR: [{ sourceAssessmentSessionId: sessionId }, {
      assignmentId: source.teachingAssignment.id, academicYear: source.academicYear, semester: source.semester, type: source.gradeTarget,
    }] }, select: { id: true, studentId: true, sourceAssessmentSessionId: true,
      score: true, updatedAt: true, remedialParticipants: { where: { status: { not: 'cancelled' },
        session: { status: { not: 'cancelled' } } }, select: { id: true }, take: 1 } } }),
    resolveKktpThreshold(db, { subject: source.subject, semester: source.semester,
      academicYear: source.academicYear, moduleKktp: source.module?.kktp }),
    db.examParticipant.findMany({ where: { studentId, schedule: { ...makeupFollowUpWhere(sessionId), sessionId: { not: ignoreScheduleId } } },
      orderBy: [{ schedule: { publishedAt: { sort: 'desc', nulls: 'last' } } }, { sessionId: 'asc' }],
      select: { studentId: true, schedule: { select: linkedSelect } } }),
    db.auditLog.findMany({
      where: { resourceType: 'ExamSchedule', resourceId: sessionId,
        action: { in: ['exam.follow_up.returned', 'exam.follow_up.withdrawn'] },
        ...(studentId && { metadata: { path: ['studentId'], equals: studentId } }) },
      select: { id: true, action: true, metadata: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    }),
  ]);
  const responseById = new Map(responses.map(value => [value.studentId, value]));
  const gradeById = new Map(grades.filter(value => value.sourceAssessmentSessionId === sessionId).map(value => [value.studentId, value]));
  const otherGradeIds = new Set(grades.filter(value => value.sourceAssessmentSessionId !== sessionId).map(value => value.studentId));
  const linkedById = new Map(linked.reverse().map(value => [value.studentId, value.schedule]));
  const lastReview = new Map<string, { id: string; reason: string | null }>();
  for (const review of reviews) {
    const metadata = review.metadata;
    if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata) ||
        typeof metadata.studentId !== 'string' || lastReview.has(metadata.studentId)) continue;
    lastReview.set(metadata.studentId, { id: review.id,
      reason: review.action === 'exam.follow_up.returned' && typeof metadata.reason === 'string' ? metadata.reason : null });
  }
  const snapshotQuestions = source.status === 'completed' && source.questions
    ? parseSnapshotQuestions(source.questions) : [];
  return roster.flatMap(person => {
    const response = responseById.get(person.studentId);
    const grade = gradeById.get(person.studentId);
    const schedule = linkedById.get(person.studentId) ?? null;
    const score = grade ? Number(grade.score) : null;
    const pendingEssay = Array.isArray(response?.itemScores) && response.itemScores.some(item =>
      item !== null && typeof item === 'object' && !Array.isArray(item) && item.status === 'manual_pending');
    const caseKind = followUpKind({ completed: source.status === 'completed', attendance: person.attendanceStatus,
      submitted: Boolean(response?.submittedAt), started: Boolean(response?.startedAt), late: response?.lateSubmissionStatus ?? null,
      hasIncident: person.incidents.length > 0, grade: score, threshold: threshold.value, pendingEssay });
    const officialElsewhere = !grade && !schedule && otherGradeIds.has(person.studentId);
    const noWork = !response || (!response.startedAt && !response.submittedAt && !response.lastSavedAt &&
      !response.lateSubmissionStatus && response.answeredCount === 0 && response.answers !== null &&
      typeof response.answers === 'object' && Object.keys(response.answers).length === 0);
    const kind = officialElsewhere && (caseKind === 'absence' || caseKind === 'incident' ||
      (caseKind === 'verify' && noWork)) ? 'review' : caseKind;
    const requiresTeacherConfirmation = source.status === 'completed' && noWork && !grade &&
      !officialElsewhere && !schedule && kind !== 'absence';
    if (!kind && !person.followUp) return [];
    const hasRemedial = Boolean(grade?.remedialParticipants.length);
    const choices: ExamFollowUpChoice[] = [];
    if (kind === 'absence') choices.push('absence');
    const continuation = source.status === 'completed' && score === null && !officialElsewhere &&
      response?.startedAt && !response.submittedAt && !response.lateSubmissionStatus
      ? continuationSnapshot(response, snapshotQuestions) : null;
    if (continuation && !schedule) choices.push('continuation');
    if (source.status === 'completed' && score !== null && threshold.value !== null &&
      score < threshold.value && !hasRemedial && !schedule && !pendingEssay &&
      (response?.lateSubmissionStatus == null || response.lateSubmissionStatus === 'accepted')) {
      choices.push('remedial');
      if (response?.submittedAt && (response.lateSubmissionStatus === null || response.lateSubmissionStatus === 'accepted') &&
          ['config', 'module'].includes(threshold.provenance)) choices.push('improvement');
    }
    const review = lastReview.get(person.studentId);
    const version = createHash('sha256').update(JSON.stringify([source.status, score, grade?.updatedAt, response?.updatedAt,
      threshold.value, threshold.provenance, person.attendanceRevision, kind, schedule?.sessionId, schedule?.publishedAt, hasRemedial, review?.id,
      ...(continuation ? [person.incidents.map(incident => incident.id), continuation.lockedIds, source.questions, source.weightConfig] : [])])).digest('hex');
    return [{ studentId: person.studentId, name: person.student.user.fullName, kind: kind ?? 'resolved',
      gradeId: grade?.id ?? null, responseId: response?.id ?? null, score, lastSavedAt: response?.lastSavedAt ?? null,
      packageId: source.examSchedule?.packageId ?? null,
      remainingCount: continuation ? snapshotQuestions.length - continuation.lockedIds.length : null,
      savedCount: continuation?.lockedIds.length ?? null, threshold: threshold.value,
      attendance: person.attendanceStatus, attendanceRecordedAt: person.attendanceRecordedAt, officialElsewhere,
      requiresTeacherConfirmation,
      incidentCount: person.incidents.length,
      answeredCount: response?.answeredCount ?? null, submitted: Boolean(response?.submittedAt), choices, version,
      decision: person.followUp, schedule, hasRemedial, returnReason: person.followUp ? null : review?.reason ?? null }];
  }).sort((a,b) => a.name.localeCompare(b.name, 'id') || a.studentId.localeCompare(b.studentId));
}

export async function plannerFollowUps(db: Prisma.TransactionClient, after?: FollowUpCursor, group?: FollowUpQueueGroup,
  teacherKeycloakId?: string, filter?: TeacherFollowUpGroupFilter) {
  const teacher = teacherKeycloakId ? { ...OPERATIONAL_TEACHER_WHERE,
    user: { ...OPERATIONAL_TEACHER_WHERE.user, keycloakId: teacherKeycloakId } } : undefined;
  const rows = await db.examFollowUp.findMany({
    where: { choice: filter?.choice ?? { in: [...scheduledChoices] }, ...group,
      ...(teacher && { participant: { student: { status: 'active', deletedAt: null, user: { isActive: true, deletedAt: null } },
        schedule: { publishedAt: { not: null }, cancelledAt: null, makeupOfSessionId: null,
          session: { teacher, teachingAssignment: { teacher },
            ...(filter?.className && { class: { name: filter.className } }), purpose: 'regular', type: 'sumatif',
            gradeTarget: { in: ['uts', 'uas'] }, status: { in: ['active', 'completed'] } } } } }),
      ...(after && { OR: [
        { createdAt: { lt: after.createdAt } },
        { createdAt: after.createdAt, sessionId: { gt: after.sessionId } },
        { createdAt: after.createdAt, sessionId: after.sessionId, studentId: { gt: after.studentId } },
      ] }) },
    orderBy: [{ createdAt: 'desc' }, { sessionId: 'asc' }, { studentId: 'asc' }], take: 51,
    select: { sessionId: true, studentId: true, choice: true, note: true, createdAt: true, evidenceVersion: true, packageId: true, package: { select: { title: true, version: true } },
      participant: { select: {
        student: { select: { classId: true, user: { select: { fullName: true } } } },
        schedule: { select: { opensAt: true, session: { select: { title: true, classId: true, durationMinutes: true,
          teachingAssignment: { select: { subject: true, classId: true } }, class: { select: { name: true } } } } } },
      } },
    },
  });
  const page = rows.slice(0, 50);
  const authorized = teacher ? page.filter(({ participant: { student, schedule: { session } } }) =>
    student.classId === session.classId && session.classId === session.teachingAssignment?.classId) : page;
  const links = authorized.length ? await db.examParticipant.findMany({
    where: { OR: authorized.map(row => ({ studentId: row.studentId, schedule: makeupFollowUpWhere(row.sessionId) })) },
    select: { studentId: true, schedule: { select: { ...linkedSelect, makeupOfSessionId: true } } },
    orderBy: [{ schedule: { publishedAt: { sort: 'desc', nulls: 'last' } } }, { sessionId: 'asc' }],
  }) : [];
  const byParticipant = new Map(links.reverse().map(row => [row.schedule.makeupOfSessionId + '/' + row.studentId, row.schedule]));
  const last = page.at(-1);
  return { rows: authorized.map(({ participant, ...row }) => ({ ...row, name: participant.student.user.fullName,
    title: participant.schedule.session.title, subject: participant.schedule.session.teachingAssignment?.subject ?? null,
    className: participant.schedule.session.class?.name ?? '',
    sourceOpensAt: participant.schedule.opensAt, durationMinutes: participant.schedule.session.durationMinutes,
    schedule: byParticipant.get(row.sessionId + '/' + row.studentId) ?? null })),
    next: rows.length > 50 && last ? { sessionId: last.sessionId, studentId: last.studentId, createdAt: last.createdAt } : null };
}
