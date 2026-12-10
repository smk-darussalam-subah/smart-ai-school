import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { AcademicPeriodService } from '../academic-period/academic-period.service';
import { effectiveExamClose, examAccessSelect, examDeadline } from './scheduled-exam-runtime';

const monitoringSelect = {
  id: true, title: true, status: true, purpose: true, durationMinutes: true,
  startedAt: true, dueAt: true, academicYear: true, semester: true,
  class: { select: { name: true } },
  teachingAssignment: { select: { subject: true } },
  module: { select: { subject: true } },
  examSchedule: { select: { ...examAccessSelect, makeupOfSessionId: true,
    package: { select: { subject: true } },
    participants: { select: { studentId: true, extraMinutes: true } },
  } },
  responses: { where: { OR: [{ startedAt: { not: null } }, { submittedAt: { not: null } },
    { lateSubmissionStatus: 'pending' }] }, select: {
    studentId: true, startedAt: true, submittedAt: true, score: true, lateSubmissionStatus: true,
  } },
  remedialParticipants: { where: { status: 'submitted' }, select: { studentId: true } },
} satisfies Prisma.AssessmentSessionSelect;

type MonitoringSession = Prisma.AssessmentSessionGetPayload<{ select: typeof monitoringSelect }>;

export function summarizeExamActivity(session: MonitoringSession, now: Date, writable: boolean) {
  const schedule = session.examSchedule;
  const remedial = session.purpose === 'remedial';
  const close = schedule ? effectiveExamClose(schedule.closesAt, session.dueAt)
    : remedial ? session.dueAt : null;
  const active = session.status === 'active' && (!schedule || (!!schedule.publishedAt && !schedule.cancelledAt));
  const opens = schedule?.opensAt ?? (remedial ? session.startedAt : null);
  const receiving = active && writable && (!opens || now >= opens) && (!close || now < close) &&
    (!schedule || (!!session.durationMinutes && now <= schedule.latestEntryAt));
  const extraByStudent = new Map(schedule?.participants.map(({ studentId, extraMinutes }) => [studentId, extraMinutes]));
  const pendingRemedial = new Set(session.remedialParticipants.map(({ studentId }) => studentId));
  let working = 0;
  let pendingFinal = 0;
  for (const response of session.responses) {
    if (schedule && !extraByStudent.has(response.studentId)) continue;
    if (response.lateSubmissionStatus === 'rejected') continue;
    if (response.lateSubmissionStatus === 'pending' || (response.submittedAt &&
        (remedial ? pendingRemedial.has(response.studentId) : session.status !== 'completed' || response.score === null))) {
      pendingFinal++;
      continue;
    }
    if (!response.startedAt || response.submittedAt || !active || !writable || (opens && now < opens)) continue;
    const duration = session.durationMinutes;
    const extra = extraByStudent.get(response.studentId) ?? 0;
    const deadline = duration ? (close
      ? examDeadline(close, response.startedAt, duration, extra)
      : new Date(response.startedAt.getTime() + (duration + extra) * 60_000)) : close;
    if (!deadline || now < deadline) working++;
  }
  return {
    sessionId: session.id,
    title: session.title,
    subject: schedule?.package.subject ?? session.teachingAssignment?.subject ?? session.module?.subject ?? null,
    className: session.class?.name ?? null,
    kind: remedial ? 'remedial' as const : schedule?.makeupOfSessionId ? 'makeup' as const : 'regular' as const,
    scheduled: !!schedule,
    admission: receiving ? 'open' as const : active && opens && now < opens ? 'upcoming' as const : 'closed' as const,
    working,
    pendingFinal,
  };
}

export async function readExamMonitoring(
  db: Prisma.TransactionClient,
  periods: AcademicPeriodService,
  visibility: Prisma.AssessmentSessionWhereInput,
  after?: string,
) {
  const asOf = new Date();
  const pageSize = 40;
  const sessions = await db.assessmentSession.findMany({
    where: { AND: [visibility, {
      cancelledAt: null,
      ...(after ? { id: { gt: after } } : {}),
      OR: [{ type: 'sumatif' }, { purpose: 'remedial' }],
    }, {
      OR: [{ status: 'active' }, { status: 'completed', OR: [
        { responses: { some: { OR: [{ lateSubmissionStatus: 'pending' },
          { submittedAt: { not: null }, score: null, OR: [{ lateSubmissionStatus: null }, { lateSubmissionStatus: 'accepted' }] }] } } },
        { remedialParticipants: { some: { status: 'submitted' } } },
      ] }],
    }] },
    select: monitoringSelect,
    orderBy: { id: 'asc' },
    take: pageSize + 1,
  });
  const page = sessions.slice(0, pageSize);
  const checks = new Map<string, Promise<boolean>>();
  const rows = await Promise.all(page.map(async (session) => {
    if (session.status !== 'active') return summarizeExamActivity(session, asOf, false);
    const period = `${session.academicYear}:${session.semester}`;
    if (!checks.has(period)) {
      checks.set(period, periods.assertWritablePeriod(db, session).then(() => true, (error: unknown) => {
        if (error instanceof ConflictException) return false;
        throw error;
      }));
    }
    return summarizeExamActivity(session, asOf, await checks.get(period)!);
  }));
  return { asOf, rows, next: sessions.length > pageSize ? page.at(-1)?.id ?? null : null };
}
