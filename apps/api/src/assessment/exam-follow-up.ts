import { createHash } from 'node:crypto';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { ExamFollowUpChoice, Prisma } from '@prisma/client';
import { z } from 'zod';
import { resolveKktpThreshold } from '../academic/kktp-resolver';
import { OPERATIONAL_TEACHER_WHERE } from '../common/helpers/operational-teacher';

export const SaveExamFollowUpSchema = z.object({
  choice: z.enum(['absence', 'remedial', 'improvement']),
  version: z.string().regex(/^[a-f0-9]{64}$/),
  note: z.string().trim().max(500).optional(),
}).strict();
export type SaveExamFollowUp = z.infer<typeof SaveExamFollowUpSchema>;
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

export const decisionSelect = { choice: true, note: true, createdAt: true, evidenceVersion: true } satisfies Prisma.ExamFollowUpSelect;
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

const linkedSelect = { sessionId: true, opensAt: true, publishedAt: true } satisfies Prisma.ExamScheduleSelect;

export async function followUpSource(db: Prisma.TransactionClient, sessionId: string, keycloakId: string) {
  const teacher = { ...OPERATIONAL_TEACHER_WHERE, user: { ...OPERATIONAL_TEACHER_WHERE.user, keycloakId } };
  const exam = await db.assessmentSession.findFirst({
    where: { id: sessionId, teacher, teachingAssignment: { teacher }, type: 'sumatif', purpose: 'regular',
      gradeTarget: { in: ['uts','uas'] }, status: { in: ['active','completed'] },
      examSchedule: { publishedAt: { not: null }, cancelledAt: null, makeupOfSessionId: null } },
    select: { status: true, semester: true, academicYear: true, classId: true, teacher: { select: { userId: true } },
      teachingAssignment: { select: { subject: true, classId: true } }, module: { select: { kktp: true } } },
  });
  if (!exam?.teachingAssignment || exam.classId !== exam.teachingAssignment.classId)
    throw new NotFoundException('Sesi tidak tersedia dalam penugasan Anda.');
  return { ...exam, subject: exam.teachingAssignment.subject };
}

export async function teacherFollowUps(db: Prisma.TransactionClient, sessionId: string,
  source: Awaited<ReturnType<typeof followUpSource>>, studentId?: string) {
  const [roster, responses, grades, threshold, linked, reviews] = await Promise.all([
    db.examParticipant.findMany({ where: { sessionId, studentId, student: { classId: source.classId, status: 'active', deletedAt: null,
      user: { isActive: true, deletedAt: null } } }, orderBy: { studentId: 'asc' },
      select: { studentId: true, attendanceStatus: true, attendanceRevision: true,
        followUp: { select: decisionSelect }, student: { select: { user: { select: { fullName: true } } } },
        _count: { select: { incidents: { where: { resolvedAt: null } } } } } }),
    db.assessmentResponse.findMany({ where: { sessionId, studentId }, select: { studentId: true, startedAt: true, submittedAt: true,
      lateSubmissionStatus: true, answeredCount: true, itemScores: true, updatedAt: true } }),
    db.grade.findMany({ where: { sourceAssessmentSessionId: sessionId, studentId }, select: { id: true, studentId: true,
      score: true, updatedAt: true, remedialParticipants: { where: { status: { not: 'cancelled' },
        session: { status: { not: 'cancelled' } } }, select: { id: true }, take: 1 } } }),
    resolveKktpThreshold(db, { subject: source.subject, semester: source.semester,
      academicYear: source.academicYear, moduleKktp: source.module?.kktp }),
    db.examParticipant.findMany({ where: { studentId, schedule: makeupFollowUpWhere(sessionId) },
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
  const gradeById = new Map(grades.map(value => [value.studentId, value]));
  const linkedById = new Map(linked.reverse().map(value => [value.studentId, value.schedule]));
  const lastReview = new Map<string, { id: string; reason: string | null }>();
  for (const review of reviews) {
    const metadata = review.metadata;
    if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata) ||
        typeof metadata.studentId !== 'string' || lastReview.has(metadata.studentId)) continue;
    lastReview.set(metadata.studentId, { id: review.id,
      reason: review.action === 'exam.follow_up.returned' && typeof metadata.reason === 'string' ? metadata.reason : null });
  }
  return roster.flatMap(person => {
    const response = responseById.get(person.studentId);
    const grade = gradeById.get(person.studentId);
    const schedule = linkedById.get(person.studentId) ?? null;
    const score = grade ? Number(grade.score) : null;
    const pendingEssay = Array.isArray(response?.itemScores) && response.itemScores.some(item =>
      item !== null && typeof item === 'object' && !Array.isArray(item) && item.status === 'manual_pending');
    const kind = followUpKind({ completed: source.status === 'completed', attendance: person.attendanceStatus,
      submitted: Boolean(response?.submittedAt), started: Boolean(response?.startedAt), late: response?.lateSubmissionStatus ?? null,
      hasIncident: person._count.incidents > 0, grade: score, threshold: threshold.value, pendingEssay });
    if (!kind && !person.followUp) return [];
    const hasRemedial = Boolean(grade?.remedialParticipants.length);
    const choices: ExamFollowUpChoice[] = [];
    if (kind === 'absence') choices.push('absence');
    if (kind === 'remedial' && source.status === 'completed' && !hasRemedial) {
      if (!schedule) choices.push('remedial');
      if (response?.submittedAt && (response.lateSubmissionStatus === null || response.lateSubmissionStatus === 'accepted') &&
          ['config', 'module'].includes(threshold.provenance)) choices.push('improvement');
    }
    const review = lastReview.get(person.studentId);
    const version = createHash('sha256').update(JSON.stringify([source.status, score, grade?.updatedAt, response?.updatedAt,
      threshold.value, threshold.provenance, person.attendanceRevision, kind, schedule?.sessionId, schedule?.publishedAt, hasRemedial, review?.id])).digest('hex');
    return [{ studentId: person.studentId, name: person.student.user.fullName, kind: kind ?? 'resolved',
      gradeId: grade?.id ?? null, score, threshold: threshold.value, attendance: person.attendanceStatus,
      answeredCount: response?.answeredCount ?? null, submitted: Boolean(response?.submittedAt), choices, version,
      decision: person.followUp, schedule, hasRemedial, returnReason: person.followUp ? null : review?.reason ?? null }];
  }).sort((a,b) => a.name.localeCompare(b.name, 'id') || a.studentId.localeCompare(b.studentId));
}

export async function plannerFollowUps(db: Prisma.TransactionClient, after?: { createdAt: Date; sessionId: string; studentId: string }) {
  const rows = await db.examFollowUp.findMany({
    where: { choice: { in: ['absence', 'improvement'] },
      ...(after && { OR: [
        { createdAt: { lt: after.createdAt } },
        { createdAt: after.createdAt, sessionId: { gt: after.sessionId } },
        { createdAt: after.createdAt, sessionId: after.sessionId, studentId: { gt: after.studentId } },
      ] }) },
    orderBy: [{ createdAt: 'desc' }, { sessionId: 'asc' }, { studentId: 'asc' }], take: 51,
    select: { sessionId: true, studentId: true, choice: true, note: true, createdAt: true, evidenceVersion: true,
      participant: { select: {
        student: { select: { user: { select: { fullName: true } },
        } },
        schedule: { select: { opensAt: true, session: { select: { title: true, class: { select: { name: true } } } } } },
      } },
    },
  });
  const page = rows.slice(0, 50);
  const links = page.length ? await db.examParticipant.findMany({
    where: { OR: page.map(row => ({ studentId: row.studentId, schedule: makeupFollowUpWhere(row.sessionId) })) },
    select: { studentId: true, schedule: { select: { ...linkedSelect, makeupOfSessionId: true } } },
    orderBy: [{ schedule: { publishedAt: { sort: 'desc', nulls: 'last' } } }, { sessionId: 'asc' }],
  }) : [];
  const byParticipant = new Map(links.reverse().map(row => [row.schedule.makeupOfSessionId + '/' + row.studentId, row.schedule]));
  const last = page.at(-1);
  return { rows: page.map(({ participant, ...row }) => ({ ...row, name: participant.student.user.fullName,
    title: participant.schedule.session.title, className: participant.schedule.session.class?.name ?? '',
    sourceOpensAt: participant.schedule.opensAt,
    schedule: byParticipant.get(row.sessionId + '/' + row.studentId) ?? null })),
    next: rows.length > 50 && last ? { sessionId: last.sessionId, studentId: last.studentId, createdAt: last.createdAt } : null };
}
