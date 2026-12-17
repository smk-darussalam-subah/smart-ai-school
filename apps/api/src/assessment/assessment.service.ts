// =============================================================================
// AssessmentService — sesi asesmen + respons siswa (P12 — W2-9 + F5).
// GURU: CRUD sesi milik sendiri + start/complete · SISWA: submit respons
// untuk sesi active di kelasnya · KS/SA: baca semua (audit).
// Pola ownership/role mengikuti RppService & LmsService.
// =============================================================================

import {
  UnauthorizedException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { NotifChannel, Prisma } from '@prisma/client';
import { AuthUser } from '@smk/auth';
import { logger } from '@smk/logger';
import { Observable } from 'rxjs';
import { createHash, randomUUID } from 'crypto';
import { isDeepStrictEqual } from 'node:util';
import { validateQuestionMedia } from '../question-bank/question-media';
import { PrismaService } from '../prisma/prisma.service';
import { allocateAssessmentWeights } from '@smk/types';
import { assertFreshMutationAuthority } from '../common/helpers/identity-mutation-lock';
import { programAuthority, requireProgramStaff } from './assessment-program-authority';
import { resolveOwnTeachingRead } from '../common/helpers/own-teaching-read';
import { PermissionsService } from '../permissions/permissions.service';
import {
  AutosaveResponseDto,
  AssessmentRuntimeSignalDto,
  CancelRemedialSessionDto,
  CorrectionWeightsDto,
  CreateRemedialSessionDto,
  CreateAssessmentSessionDto,
  FinalizeRemedialParticipantDto,
  FamilyRemedialQueryDto,
  GradeEssayDto,
  ListAssessmentSessionDto,
  RemedialCandidatesQueryDto,
  ReviewLateSubmissionDto,
  RetryRemedialParticipantDto,
  RescheduleRemedialParticipantDto,
  SubmitResponseDto,
  UpdateAssessmentSessionDto,
  UpdateRemedialSessionDto,
  weightConfigSchema,
} from './dto/assessment.dto';
import { EVENTS, GradeSubmittedPayload, AssessmentCompletedPayload } from '../events/events.types';
import { ListSubmissionsQuery } from './dto/submission.dto';
import {
  AssessmentAnswerMap,
  AssessmentItemScore,
  ItemScoresSchema,
  StoredQuestionSnapshot,
} from './assessment-contract';
import {
  dbQuestionToSnapshot,
  orderSnapshotForAttempt,
  parseSnapshotQuestions,
  sanitizeQuestionForStudent,
  scoreAnswers,
  countSavedAnswers,
  shuffleQuestionIds,
  validateAnswersForSnapshot,
  assertSecureStudentQuestions,
  hasLegacyMatching,
  secureMatchingSnapshot,
} from './assessment-runtime';
import { normalizePhoneE164 } from '../common/helpers/phone';
import { NotificationService } from '../notification/notification.service';
import { resolveKktpThreshold, PersistedKktpProvenance } from '../academic/kktp-resolver';
import { APPOINTMENT_ACTIVATION_LOCK_KEY } from '../appointments/appointments.service';
import { AcademicPeriodService } from '../academic-period/academic-period.service';
import { AssessmentWriteAdmission } from './assessment-write-admission';
import { assertNoOfficialMakeupForRemedial } from './exam-follow-up';
import { assertExamWindowWithinSemester } from './exam-operations.service';
import { continuationAnswers, continuationRead, seedContinuation } from './exam-continuation';
import { makeupFinalScore, parseMakeupGradeSnapshot, readMakeupGradeSnapshot } from './exam-makeup-grade';
import { assertExamWindow, authorizeExamDevice, effectiveExamClose, examAccessSelect, examDeadline } from './scheduled-exam-runtime';
import { AssessmentCompletionPlan } from './assessment-completion-plan';

const REVIEWER_ROLES = ['SUPER_ADMIN', 'KEPALA_SEKOLAH'] as const;
const OUTBOX_RETRY_LIMIT = 5;
const OUTBOX_STALE_EMITTING_MS = 5 * 60_000;
const OUTBOX_WORKER_INTERVAL_MS = 30_000;
const REMEDIAL_REMINDER_INTERVAL_MS = 60_000;
const REMEDIAL_REMINDER_WINDOW_MS = 24 * 60 * 60_000;
const ASSESSMENT_INTEGRITY_INCIDENT_TYPES = [
  'fullscreen_exit',
  'visibility_hidden',
  'window_blur',
  'pagehide',
  'exit_attempt',
  'offline_submit_review_required',
  'offline_submit_accepted',
  'offline_submit_rejected',
] as const;

type RemedialAssignmentContext = {
  id: string;
  teacherId: string;
  classId: string;
  subject: string;
  academicYear: string;
};

const remedialReadAssignmentSelect = {
  id: true,
  teacherId: true,
  classId: true,
  subject: true,
  academicYear: true,
} satisfies Prisma.TeachingAssignmentSelect;

const assessmentMonitorAccessSelect = {
  teacherId: true,
  purpose: true,
  teachingAssignment: { select: remedialReadAssignmentSelect },
} satisfies Prisma.AssessmentSessionSelect;

type NotificationHandoffStatus = 'none' | 'queued' | 'pending_recovery';

type NotificationHandoffResult = {
  status: NotificationHandoffStatus;
  requestedCount: number;
  queuedCount: number;
};

type NotificationLogRef = {
  refType: string;
  refId: string;
  recipient: string;
  channel: NotifChannel;
};

function hasPendingManualScore(itemScores: Prisma.JsonValue): boolean {
  return Array.isArray(itemScores) && itemScores.some(item =>
    item !== null && typeof item === 'object' && !Array.isArray(item) && item.status === 'manual_pending');
}

interface GradeSyncSummary {
  gradedCount: number;
  pendingManualCount: number;
  skippedCount: number;
  gradeTarget: string | null;
  gradeEvents: GradeSubmittedPayload[];
  assessmentEvent: AssessmentCompletedPayload;
}

const programGradeSelect = {
  ownerId: true, kind: { select: { category: true, allowsGrade: true } },
  package: { select: { subject: true, teacherId: true } },
  classes: { select: { classId: true, assignmentId: true } },
} as const;
const profileProgramSelect = { kind: { select: { category: true } } } as const;
const completionSessionSelect = {
  id: true, status: true, title: true, type: true, teacherId: true, moduleId: true, classId: true,
  academicYear: true, semester: true, purpose: true, teachingAssignmentId: true,
  questions: true, gradeTarget: true, dueAt: true, updatedAt: true, correctionWeightRevision: true,
  module: { select: { subject: true, teacherId: true } },
  teachingAssignment: { select: { subject: true } },
  examSchedule: { select: { ...examAccessSelect, makeupOfSessionId: true } },
  program: { select: programGradeSelect },
} satisfies Prisma.AssessmentSessionSelect;
type CompletionSession = Prisma.AssessmentSessionGetPayload<{ select: typeof completionSessionSelect }>;

function hasCompletionGradeTarget(session: CompletionSession) {
  return session.purpose === 'regular' && session.type !== 'diagnostik' && session.gradeTarget !== null;
}

const SESSION_SELECT = {
  id: true,
  moduleId: true,
  teachingAssignmentId: true,
  teacherId: true,
  classId: true,
  title: true,
  type: true,
  status: true,
  questions: true,
  purpose: true,
  dueAt: true,
  instructions: true,
  cancelledAt: true,
  cancelReason: true,
  gradeTarget: true,
  durationMinutes: true,
  randomizeOrder: true, // U2 Wave 1
  startedAt: true,
  completedAt: true,
  academicYear: true,
  semester: true,
  createdAt: true,
  updatedAt: true,
  module: { select: { id: true, title: true, subject: true } },
  teachingAssignment: { select: { id: true, subject: true } },
  teacher: { select: { id: true, user: { select: { fullName: true } } } },
  class: { select: { id: true, name: true } },
  examSchedule: { select: { ...examAccessSelect, makeupOfSessionId: true } },
  program: { select: { id: true, kind: { select: { category: true, name: true } } } },
  _count: { select: { responses: true, remedialParticipants: true } },
} as const;

const REMEDIAL_SESSION_SELECT = {
  ...SESSION_SELECT,
  remedialParticipants: {
    select: {
      id: true,
      status: true,
      sourceScore: true,
      rawScore: true,
      effectiveScore: true,
      kktpValue: true,
      kktpProvenance: true,
      finalizedAt: true,
      sourceGradeUpdatedAt: true,
      startedAt: true,
      retryParticipants: { select: { sessionId: true }, take: 1 },
      sourceGrade: { select: { id: true, type: true, updatedAt: true, score: true } },
      student: { select: { id: true, nis: true, user: { select: { fullName: true } } } },
    },
    orderBy: { assignedAt: 'asc' as const },
  },
} as const;

function remedialWorkDeadline(
  session: { dueAt: Date | null; durationMinutes: number | null },
  startedAt: Date,
): Date | null {
  if (!session.durationMinutes) return session.dueAt;
  const limit = new Date(startedAt.getTime() + session.durationMinutes * 60_000);
  return session.dueAt && session.dueAt < limit ? session.dueAt : limit;
}

@Injectable()
export class AssessmentService implements OnModuleInit, OnModuleDestroy {
  private readonly writeAdmission = new AssessmentWriteAdmission();
  private outboxWorkerTimer: NodeJS.Timeout | null = null;
  private outboxWorkerRunning = false;
  private remedialReminderTimer: NodeJS.Timeout | null = null;
  private remedialReminderRunning = false;
  private examFinalizerTimer: NodeJS.Timeout | null = null;
  private examFinalizerRunning = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly eventEmitter: EventEmitter2,
    private readonly academicPeriod: AcademicPeriodService,
    @Optional() private readonly notificationService?: NotificationService,
    @Optional() private readonly permissions?: PermissionsService,
  ) {}

  private async lockAssessmentSession(
    tx: Prisma.TransactionClient,
    sessionId: string,
  ): Promise<void> {
    await tx.$executeRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`assessment-session:${sessionId}`}, 0))`,
    );
  }

  private isReviewer(user: AuthUser): boolean {
    return user.roles.some((r) => (REVIEWER_ROLES as readonly string[]).includes(r));
  }

  private async resolveTeacherId(
    keycloakId: string,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<string> {
    const teacher = await db.teacher.findFirst({
      where: { user: { keycloakId, isActive: true, deletedAt: null }, deletedAt: null },
      select: { id: true },
    });
    if (!teacher) throw new NotFoundException('Profil guru tidak ditemukan untuk akun ini');
    return teacher.id;
  }

  private async resolveStudent(
    keycloakId: string,
  ): Promise<{ id: string; classId: string | null }> {
    const student = await this.prisma.student.findFirst({
      where: { user: { keycloakId }, deletedAt: null },
      select: { id: true, classId: true },
    });
    if (!student) throw new NotFoundException('Profil siswa tidak ditemukan untuk akun ini');
    return student;
  }

  onModuleInit(): void {
    this.runAssessmentOutboxWorker('startup');
    this.outboxWorkerTimer = setInterval(
      () => this.runAssessmentOutboxWorker('interval'),
      OUTBOX_WORKER_INTERVAL_MS,
    );
    this.outboxWorkerTimer.unref?.();
    this.runRemedialReminderScanner('startup');
    this.remedialReminderTimer = setInterval(
      () => this.runRemedialReminderScanner('interval'),
      REMEDIAL_REMINDER_INTERVAL_MS,
    );
    this.remedialReminderTimer.unref?.();
    this.examFinalizerTimer = setInterval(() => {
      if (this.examFinalizerRunning) return;
      this.examFinalizerRunning = true;
      void this.finalizeDueScheduledExams().catch((error: unknown) => {
        logger.warn('[AssessmentService] Finalisasi ujian belum berjalan', { error: this.errorMessage(error) });
      }).finally(() => { this.examFinalizerRunning = false; });
    }, 5_000);
    this.examFinalizerTimer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.outboxWorkerTimer) {
      clearInterval(this.outboxWorkerTimer);
      this.outboxWorkerTimer = null;
    }
    if (this.remedialReminderTimer) {
      clearInterval(this.remedialReminderTimer);
      this.remedialReminderTimer = null;
    }
    if (this.examFinalizerTimer) clearInterval(this.examFinalizerTimer);
  }

  private runAssessmentOutboxWorker(source: 'startup' | 'interval' | 'completion'): void {
    if (this.outboxWorkerRunning) return;
    this.outboxWorkerRunning = true;
    this.dispatchAssessmentEventOutbox()
      .catch((error: unknown) => {
        logger.warn('[AssessmentService] assessment outbox dispatch skipped', {
          source,
          error: this.errorMessage(error),
        });
      })
      .finally(() => {
        this.outboxWorkerRunning = false;
      });
  }

  private runRemedialReminderScanner(source: 'startup' | 'interval' | 'manual'): void {
    if (this.remedialReminderRunning) return;
    this.remedialReminderRunning = true;
    this.scanRemedialDueReminders()
      .catch((error: unknown) => {
        logger.warn('[AssessmentService] remedial reminder scan skipped', {
          source,
          error: this.errorMessage(error),
        });
      })
      .finally(() => {
        this.remedialReminderRunning = false;
      });
  }

  async scanRemedialDueReminders(limit = 50): Promise<{
    sessionCount: number;
    notificationCount: number;
    notificationHandoff: NotificationHandoffResult & { pendingRecoveryCount: number };
  }> {
    const now = new Date();
    const until = new Date(now.getTime() + REMEDIAL_REMINDER_WINDOW_MS);
    const sessions = await this.prisma.assessmentSession.findMany({
      where: {
        purpose: 'remedial',
        status: 'active',
        dueAt: { gt: now, lte: until },
        remedialParticipants: { some: { status: { in: ['assigned', 'in_progress'] } } },
      },
      orderBy: [{ dueAt: 'asc' }],
      take: limit,
      select: { id: true, title: true, dueAt: true },
    });

    let notificationCount = 0;
    let queuedCount = 0;
    let pendingRecoveryCount = 0;
    for (const session of sessions) {
      const result = await this.prisma.$transaction(async (tx) => {
        const logs = await this.buildRemedialNotificationLogs(tx, {
          sessionId: session.id,
          refType: 'remedial_due_reminder',
          refSuffix: 'due',
          subject: 'Pengingat remedial',
          body: `Pengingat: remedial ${session.title} memiliki tenggat ${session.dueAt?.toISOString() ?? 'terdekat'}. Buka DIIS untuk mengerjakan.`,
          participantStatus: ['assigned', 'in_progress'],
        });
        if (logs.length === 0) return { count: 0, logIds: [] as string[] };
        await tx.notificationLog.createMany({ data: logs, skipDuplicates: true });
        const logIds = await this.committedPendingNotificationLogIds(tx, logs);
        return { count: logIds.length, logIds };
      });
      notificationCount += result.count;
      const handoff = await this.enqueueCommittedNotificationLogs(
        result.logIds,
        'remedial_due_reminder',
      );
      queuedCount += handoff.queuedCount;
      pendingRecoveryCount += Math.max(0, handoff.requestedCount - handoff.queuedCount);
    }

    return {
      sessionCount: sessions.length,
      notificationCount,
      notificationHandoff: {
        status:
          pendingRecoveryCount > 0
            ? ('pending_recovery' as const)
            : notificationCount > 0
              ? ('queued' as const)
              : ('none' as const),
        requestedCount: notificationCount,
        queuedCount,
        pendingRecoveryCount,
      },
    };
  }

  private gradeTargetFor(
    type: string,
    requested?: 'uh' | 'uts' | 'uas' | null,
  ): 'uh' | 'uts' | 'uas' | null {
    if (type === 'diagnostik') return null;
    if (type === 'formatif') return 'uh';
    if (type === 'sumatif' && (requested === 'uts' || requested === 'uas')) return requested;
    throw new BadRequestException('Target nilai asesmen tidak valid');
  }

  private async assertTeachingScope(
    teacherId: string,
    subject: string,
    classId: string,
    academicYear: string,
    _semester: number,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ) {
    const assignment = await db.teachingAssignment.findFirst({
      where: {
        teacherId,
        subject,
        academicYear,
        classId,
        class: { isActive: true },
        teacher: { deletedAt: null, user: { isActive: true, deletedAt: null } },
      },
      select: { id: true, classId: true, subject: true, academicYear: true },
    });
    if (!assignment) {
      throw new ForbiddenException(
        'Guru tidak memiliki penugasan mengajar untuk konteks asesmen ini',
      );
    }
    return assignment;
  }

  private async resolveActiveAcademicYearCode(
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<string> {
    const activeYears = await db.academicYear.findMany({
      where: { isActive: true },
      select: { code: true },
      take: 2,
      orderBy: { code: 'desc' },
    });
    if (activeYears.length !== 1) {
      throw new ConflictException('Tepat satu tahun ajaran aktif diperlukan untuk remedial');
    }
    return activeYears[0]!.code;
  }

  private async acquireAcademicYearCutoverLock(
    db: Prisma.TransactionClient | PrismaService,
  ): Promise<void> {
    const raw = db as { $executeRaw?: unknown };
    if (typeof raw.$executeRaw !== 'function') {
      throw new ConflictException('Academic period lock tidak tersedia untuk transaksi ini');
    }
    await db.$executeRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${APPOINTMENT_ACTIVATION_LOCK_KEY}))`,
    );
  }

  private async assertWritablePeriodInTransaction(
    db: Prisma.TransactionClient,
    input: { academicYear: string; semester: number },
  ): Promise<void> {
    await this.academicPeriod.assertWritablePeriodWithCutoverLock(db, input);
  }

  private async assertCurrentRemedialAssignment(
    assignment: RemedialAssignmentContext,
    user: AuthUser,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<void> {
    const teacherId = await this.resolveTeacherId(user.keycloakId, db);
    if (assignment.teacherId !== teacherId) {
      throw new ForbiddenException(
        'Guru hanya dapat mengelola remedial untuk penugasan mengajarnya sendiri',
      );
    }

    const activeAcademicYear = await this.resolveActiveAcademicYearCode(db);
    if (assignment.academicYear !== activeAcademicYear) {
      throw new ConflictException('Remedial hanya dapat dibuat dari penugasan tahun ajaran aktif');
    }

    const currentAssignment = await db.teachingAssignment.findFirst({
      where: {
        id: assignment.id,
        teacherId: assignment.teacherId,
        classId: assignment.classId,
        subject: assignment.subject,
        academicYear: activeAcademicYear,
        class: { isActive: true },
        teacher: { deletedAt: null, user: { isActive: true, deletedAt: null } },
      },
      select: { id: true },
    });
    if (!currentAssignment) {
      throw new ConflictException('TeachingAssignment remedial tidak aktif atau tidak lagi valid');
    }
  }

  private async lockGradeSnapshot(
    db: Prisma.TransactionClient | PrismaService,
    grade: {
      studentId: string;
      academicYear: string;
      semester: number;
      assignment: { classId: string };
    },
  ): Promise<void> {
    const raw = db as { $executeRaw?: unknown };
    if (typeof raw.$executeRaw !== 'function') return;
    await db.$executeRaw(Prisma.sql`
      SELECT pg_advisory_xact_lock(hashtextextended(${`report-grade:${grade.studentId}:${grade.assignment.classId}:${grade.academicYear}:${grade.semester}`}, 0))
    `);
  }

  private gradeSnapshotLockKey(grade: {
    studentId: string;
    academicYear: string;
    semester: number;
    assignment: { classId: string };
  }): string {
    return `report-grade:${grade.studentId}:${grade.assignment.classId}:${grade.academicYear}:${grade.semester}`;
  }

  private async lockGradeSnapshots(
    db: Prisma.TransactionClient | PrismaService,
    grades: Array<{
      studentId: string;
      academicYear: string;
      semester: number;
      assignment: { classId: string };
    }>,
  ): Promise<void> {
    const ordered = [...grades].sort((left, right) =>
      this.gradeSnapshotLockKey(left).localeCompare(this.gradeSnapshotLockKey(right)),
    );
    for (const grade of ordered) {
      await this.lockGradeSnapshot(db, grade);
    }
  }

  private normalizeRecipients(phones: Array<string | null | undefined>, scope: string): string[] {
    const recipients = new Set<string>();
    for (const phone of phones) {
      if (!phone || phone.trim().length === 0) continue;
      try {
        recipients.add(normalizePhoneE164(phone));
      } catch {
        logger.warn('[AssessmentService] skipped invalid notification recipient', { scope });
      }
    }
    return [...recipients];
  }

  private async buildRemedialNotificationLogs(
    tx: Prisma.TransactionClient,
    input: {
      sessionId: string;
      refType: string;
      refSuffix: string;
      subject: string;
      body: string;
      participantStatus: Array<
        'assigned' | 'in_progress' | 'submitted' | 'passed' | 'needs_retry' | 'cancelled'
      >;
      participantId?: string;
    },
  ): Promise<Prisma.NotificationLogCreateManyInput[]> {
    const participants = await tx.remedialParticipant.findMany({
      where: {
        sessionId: input.sessionId,
        ...(input.participantId ? { id: input.participantId } : {}),
        status: { in: input.participantStatus },
      },
      select: {
        id: true,
        student: {
          select: {
            user: { select: { phone: true } },
            parent: { select: { phone: true } },
          },
        },
      },
    });
    const logs: Prisma.NotificationLogCreateManyInput[] = [];
    for (const participant of participants) {
      for (const recipient of this.normalizeRecipients(
        [participant.student.user.phone, participant.student.parent?.phone],
        `remedial:${input.refType}`,
      )) {
        logs.push({
          id: randomUUID(),
          recipient,
          channel: 'whatsapp',
          subject: input.subject,
          body: input.body,
          status: 'pending',
          refType: input.refType,
          refId: `${input.sessionId}:${participant.id}:${input.refSuffix}:${recipient}`,
        });
      }
    }
    return logs;
  }

  private async suppressPendingRemedialNotifications(
    tx: Prisma.TransactionClient,
    sessionId: string,
    refTypes: string[],
    reason: string,
  ): Promise<void> {
    await tx.notificationLog.updateMany({
      where: {
        refType: { in: refTypes },
        refId: { contains: sessionId },
        status: 'pending',
      },
      data: { status: 'failed', error: reason },
    });
  }

  private async enqueueCommittedNotificationLogs(
    ids: string[],
    source: string,
  ): Promise<NotificationHandoffResult> {
    if (ids.length === 0) return { status: 'none', requestedCount: 0, queuedCount: 0 };
    if (!this.notificationService) {
      logger.warn(
        '[AssessmentService] notification service unavailable; committed logs deferred to recovery',
        {
          source,
          count: ids.length,
        },
      );
      return { status: 'pending_recovery', requestedCount: ids.length, queuedCount: 0 };
    }
    try {
      const result = await this.notificationService.enqueueCommittedPendingLogs(ids);
      return {
        status: result.queuedCount === ids.length ? 'queued' : 'pending_recovery',
        requestedCount: ids.length,
        queuedCount: result.queuedCount,
      };
    } catch (error: unknown) {
      logger.warn('[AssessmentService] committed notification enqueue deferred to recovery', {
        source,
        count: ids.length,
        error: this.errorMessage(error),
      });
      return { status: 'pending_recovery', requestedCount: ids.length, queuedCount: 0 };
    }
  }

  private notificationLogRefs(logs: Prisma.NotificationLogCreateManyInput[]): NotificationLogRef[] {
    const unique = new Map<string, NotificationLogRef>();
    for (const log of logs) {
      if (!log.refType || !log.refId || !log.recipient || !log.channel) continue;
      const ref = {
        refType: String(log.refType),
        refId: String(log.refId),
        recipient: String(log.recipient),
        channel: log.channel as NotifChannel,
      };
      unique.set(`${ref.refType}:${ref.refId}:${ref.recipient}:${ref.channel}`, ref);
    }
    return [...unique.values()];
  }

  private async committedPendingNotificationLogIds(
    tx: Prisma.TransactionClient,
    logs: Prisma.NotificationLogCreateManyInput[],
  ): Promise<string[]> {
    const refs = this.notificationLogRefs(logs);
    if (refs.length === 0) return [];
    const rows = await tx.notificationLog.findMany({
      where: {
        status: 'pending',
        OR: refs.map((ref) => ({
          refType: ref.refType,
          refId: ref.refId,
          recipient: ref.recipient,
          channel: ref.channel,
        })),
      },
      select: { id: true },
    });
    return rows.map((row) => row.id);
  }

  private async resolveChildStudentIds(keycloakId: string): Promise<string[]> {
    const user = await this.prisma.user.findUnique({
      where: { keycloakId },
      select: { id: true },
    });
    if (!user) throw new ForbiddenException('Akses ditolak');
    const children = await this.prisma.student.findMany({
      where: { parentId: user.id, deletedAt: null },
      select: { id: true },
    });
    return children.map((child) => child.id);
  }

  private async resolveAuthUserId(keycloakId: string): Promise<string> {
    const user = await this.prisma.user.findUnique({ where: { keycloakId }, select: { id: true } });
    if (!user) throw new ForbiddenException('Akun DIIS tidak ditemukan');
    return user.id;
  }

  private async resolveKktpForGrade(
    grade: {
      sourceAssessmentSessionId: string | null;
      assignment: { subject: string };
      academicYear: string;
      semester: number;
    },
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<{ value: number; source: PersistedKktpProvenance }> {
    let moduleKktp: number | null = null;
    if (grade.sourceAssessmentSessionId) {
      const session = await db.assessmentSession.findUnique({
        where: { id: grade.sourceAssessmentSessionId },
        select: { module: { select: { kktp: true } } },
      });
      moduleKktp = session?.module?.kktp ?? null;
    }

    const kktp = await resolveKktpThreshold(db, {
      moduleKktp,
      subject: grade.assignment.subject,
      academicYear: grade.academicYear,
      semester: grade.semester,
    });
    if (kktp.value === null || kktp.provenance === 'unconfigured') {
      throw new ConflictException('Konteks KKTP belum lengkap untuk nilai sumber remedial');
    }
    return { value: kktp.value, source: kktp.provenance };
  }

  private async assertNoLockedReportForGrade(
    grade: {
      studentId: string;
      academicYear: string;
      semester: number;
      assignment: { classId: string };
    },
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<void> {
    const locked = await db.reportCard.findFirst({
      where: {
        studentId: grade.studentId,
        classId: grade.assignment.classId,
        academicYear: grade.academicYear,
        semester: grade.semester,
        status: { in: ['checked', 'published', 'distributed'] },
      },
      select: { id: true, status: true },
    });
    if (locked) {
      throw new ConflictException(
        `Rapor sudah ${locked.status}; finalisasi remedial ditolak agar snapshot resmi tidak berubah diam-diam`,
      );
    }
  }

  private async assertStudentCanAccessSession(
    session: {
      id: string;
      purpose: string;
      classId: string | null;
    },
    student: { id: string; classId: string | null },
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<{
    remedialParticipantId: string | null;
    remedialParticipantStatus: string | null;
  }> {
    if ((session.purpose ?? 'regular') === 'regular') {
      if (session.classId && session.classId === student.classId) {
        return { remedialParticipantId: null, remedialParticipantStatus: null };
      }
      if (!session.classId && await db.examParticipant.findFirst({
        where: { sessionId: session.id, studentId: student.id, schedule: {
          publishedAt: { not: null }, cancelledAt: null, session: { program: { isNot: null } },
        } }, select: { studentId: true },
      })) {
        return { remedialParticipantId: null, remedialParticipantStatus: null };
      }
      throw new ForbiddenException('Sesi tidak tersedia untuk kelas Anda');
    }

    const participant = await db.remedialParticipant.findFirst({
      where: { sessionId: session.id, studentId: student.id, status: { not: 'cancelled' } },
      select: { id: true, status: true },
    });
    if (!participant) throw new ForbiddenException('Sesi remedial tidak ditugaskan kepada Anda');
    return {
      remedialParticipantId: participant.id,
      remedialParticipantStatus: participant.status,
    };
  }

  private isRemedialReviewer(user: AuthUser): boolean {
    return user.roles.some((role) =>
      ['SUPER_ADMIN', 'KEPALA_SEKOLAH', 'WAKA_KURIKULUM'].includes(role),
    );
  }

  private decimalToNumber(value: unknown): number {
    if (typeof value === 'number') return value;
    if (typeof value === 'string') return Number(value);
    if (
      value &&
      typeof value === 'object' &&
      'toNumber' in value &&
      typeof (value as { toNumber: unknown }).toNumber === 'function'
    ) {
      return (value as { toNumber(): number }).toNumber();
    }
    return Number(value);
  }

  private gradeTypeToAssessmentType(type: string): 'formatif' | 'sumatif' {
    if (type === 'uh' || type === 'praktik' || type === 'sikap') return 'formatif';
    if (type === 'uts' || type === 'uas') return 'sumatif';
    throw new BadRequestException('Tipe nilai sumber tidak valid untuk remedial');
  }

  private async assertRemedialManageAssignment(
    assignment: RemedialAssignmentContext,
    user: AuthUser,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<void> {
    await this.assertCurrentRemedialAssignment(assignment, user, db);
  }

  private async buildQuestionSnapshot(
    teacherId: string,
    subject: string,
    selections: CreateAssessmentSessionDto['questionSelections'],
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<StoredQuestionSnapshot[]> {
    const ids = selections.map((selection) => selection.questionId);
    const questions = await db.question.findMany({
      where: { id: { in: ids }, teacherId, subject },
      select: {
        id: true,
        subject: true,
        type: true,
        body: true,
        options: true,
        answer: true,
        difficulty: true,
        tags: true,
        rubric: true,
        allowAnswerPhotos: true,
      },
    });
    if (questions.length !== ids.length) {
      throw new ForbiddenException(
        'Semua soal sesi harus berasal dari Bank Soal guru dan mapel yang sama',
      );
    }
    const byId = new Map(questions.map((question) => [question.id, question]));
    return [...selections]
      .sort((left, right) => left.order - right.order)
      .map((selection) => dbQuestionToSnapshot(byId.get(selection.questionId)!, selection.points));
  }

  private sanitizeSessionForStudent<
    T extends { questions: Prisma.JsonValue; [key: string]: unknown },
  >(session: T) {
    const questions = parseSnapshotQuestions(session.questions);
    const { questions: _questions, ...rest } = session;
    const legacyMatching = hasLegacyMatching(questions);
    return {
      ...rest,
      questionCount: questions.length,
      questions: legacyMatching || session.examSchedule ||
        (session.purpose === 'remedial' && session.startedAt instanceof Date && session.startedAt > new Date())
          ? [] : questions.map(sanitizeQuestionForStudent),
      ...(legacyMatching
        ? {
            attemptBlockedReason:
              'Sesi menjodohkan lama perlu diganti oleh guru. Histori tetap tersedia.',
          }
        : {}),
    };
  }

  async create(dto: CreateAssessmentSessionDto, user: AuthUser) {
    const permissions = this.permissions;
    if (!permissions) throw new ForbiddenException('Izin pembuatan draf belum dapat diperiksa');

    const teacherId = await this.resolveTeacherId(user.keycloakId);
    const gradeTarget = this.gradeTargetFor(
      dto.type,
      dto.gradeTarget ?? (dto.type === 'formatif' ? 'uh' : null),
    );

    const requestKey = dto.requestId
      ? `assessment-draft:${teacherId}:${dto.requestId.toLowerCase()}`
      : null;
    return this.prisma.$transaction(
      async (tx) => {
        if (requestKey) {
          // The receipt and draft commit together, including across API instances.
          await tx.$executeRaw(
            Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${requestKey}, 0))`,
          );
        }
        const receipt = requestKey
          ? await tx.auditLog.findUnique({
              where: { id: requestKey },
              select: { resourceId: true, metadata: true },
            })
          : null;

        // Cutover can delay new drafts. Check live authority after the last domain lock.
        if (!receipt) await this.academicPeriod.acquireCutoverLock(tx);
        await assertFreshMutationAuthority(tx, permissions, user.keycloakId, 'lms.own.manage', [
          'GURU',
        ]);
        if ((await this.resolveTeacherId(user.keycloakId, tx)) !== teacherId) {
          throw new ForbiddenException('Profil guru berubah sejak permintaan draf dimulai');
        }

        const mod = await tx.lmsModule.findUnique({
          where: { id: dto.moduleId },
          select: {
            teacherId: true,
            subject: true,
            academicYear: true,
            semester: true,
            classId: true,
          },
        });
        if (!mod) throw new NotFoundException('Modul LMS tidak ditemukan');
        if (mod.teacherId !== teacherId) {
          throw new ForbiddenException('Anda bukan pemilik modul LMS ini');
        }
        if (!mod.classId) {
          throw new BadRequestException(
            'Modul LMS harus memiliki kelas sebelum dibuat menjadi asesmen siswa',
          );
        }
        if (dto.classId !== undefined && dto.classId !== null && dto.classId !== mod.classId) {
          throw new BadRequestException('Kelas asesmen harus sama dengan kelas Modul LMS');
        }
        if (dto.academicYear !== mod.academicYear || dto.semester !== mod.semester) {
          throw new BadRequestException(
            'Tahun ajaran dan semester asesmen harus mengikuti Modul LMS',
          );
        }
        const assignment = await this.assertTeachingScope(
          teacherId,
          mod.subject,
          mod.classId,
          mod.academicYear,
          mod.semester,
          tx,
        );

        const fingerprint = requestKey
          ? createHash('sha256')
              .update(
                JSON.stringify({
                  moduleId: dto.moduleId,
                  classId: mod.classId,
                  title: dto.title,
                  type: dto.type,
                  gradeTarget,
                  academicYear: dto.academicYear,
                  semester: dto.semester,
                  durationMinutes: dto.durationMinutes ?? null,
                  randomizeOrder: dto.randomizeOrder ?? false,
                  ...(dto.weightConfig ? { weightConfig: dto.weightConfig.mode === 'auto' ? {
                    ...dto.weightConfig, locked: Object.fromEntries(Object.entries(dto.weightConfig.locked).sort(([a], [b]) => a.localeCompare(b))),
                  } : dto.weightConfig } : {}),
                  questions: [...dto.questionSelections]
                    .sort((a, b) => a.order - b.order)
                    .map(({ questionId, points, order }) => [questionId, points, order]),
                }),
              )
              .digest('hex')
          : null;

        if (receipt) {
          if (receipt.metadata !== fingerprint) {
            throw new ConflictException(
              'Permintaan draf ini sudah dipakai untuk pengaturan berbeda.',
            );
          }
          const existing = receipt.resourceId
            ? await tx.assessmentSession.findFirst({
                where: {
                  id: receipt.resourceId,
                  teacherId,
                  moduleId: dto.moduleId,
                  classId: mod.classId,
                  academicYear: mod.academicYear,
                  semester: mod.semester,
                  purpose: 'regular',
                },
                select: SESSION_SELECT,
              })
            : null;
          if (!existing)
            throw new ConflictException('Draf dari permintaan ini sudah tidak tersedia.');
          return existing;
        }
        await this.academicPeriod.assertWritablePeriod(tx, {
          academicYear: mod.academicYear,
          semester: mod.semester,
        });
        const snapshot = await this.buildQuestionSnapshot(
          teacherId,
          mod.subject,
          dto.questionSelections,
          tx,
        );
        if (dto.weightConfig) {
          const weights = allocateAssessmentWeights(snapshot, dto.weightConfig);
          if (!weights.ok) throw new BadRequestException(weights.message);
          if (snapshot.some(question => question.points !== weights.points[question.id]))
            throw new BadRequestException('Bobot soal perlu diselaraskan dengan konfigurasi yang dipilih.');
        }
        const draft = await tx.assessmentSession.create({
          data: {
            moduleId: dto.moduleId,
            teachingAssignmentId: assignment.id,
            teacherId,
            classId: mod.classId,
            title: dto.title,
            type: dto.type,
            status: 'draft',
            purpose: 'regular',
            questions: snapshot as Prisma.InputJsonValue,
            ...(dto.weightConfig ? { weightConfig: dto.weightConfig } : {}),
            gradeTarget,
            academicYear: mod.academicYear,
            semester: mod.semester,
            // U2 Wave 1: timer + randomization
            ...(dto.durationMinutes !== undefined ? { durationMinutes: dto.durationMinutes } : {}),
            ...(dto.randomizeOrder !== undefined ? { randomizeOrder: dto.randomizeOrder } : {}),
          },
          select: SESSION_SELECT,
        });
        if (requestKey && fingerprint) {
          await tx.auditLog.create({
            data: {
              id: requestKey,
              actorId: user.keycloakId,
              actorRoles: user.roles,
              action: 'assessment.draft.create',
              resourceType: 'AssessmentSession',
              resourceId: draft.id,
              method: 'POST',
              path: '/assessment/sessions',
              statusCode: 201,
              outcome: 'success',
              metadata: fingerprint,
            },
          });
        }
        return draft;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );
  }

  async findAll(query: ListAssessmentSessionDto, user: AuthUser) {
    const ownTeacherId = await resolveOwnTeachingRead(this.prisma, user, query.scope);
    const filters: Prisma.AssessmentSessionWhereInput = {
      ...(query.moduleId ? { moduleId: query.moduleId } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.purpose ? { purpose: query.purpose } : {}),
      ...(query.type ? { type: query.type } : {}),
      ...(query.subject
        ? {
            OR: [
              { module: { is: { subject: query.subject } } },
              { teachingAssignment: { is: { subject: query.subject } } },
            ],
          }
        : {}),
      ...(query.classId ? { classId: query.classId } : {}),
      ...(query.academicYear ? { academicYear: query.academicYear } : {}),
      ...(query.semester ? { semester: query.semester } : {}),
    };

    const skip = (query.page - 1) * query.limit;

    if (ownTeacherId) return this.page({ ...filters, teacherId: ownTeacherId }, skip, query);
    if (this.isReviewer(user)) {
      return this.page(filters, skip, query);
    }

    if (user.roles.includes('GURU')) {
      const teacherId = await this.resolveTeacherId(user.keycloakId);
      return this.page({ ...filters, teacherId }, skip, query);
    }

    if (user.roles.includes('SISWA')) {
      const student = await this.resolveStudent(user.keycloakId);
      const statusFilter: Prisma.AssessmentSessionWhereInput = query.status
        ? { status: query.status }
        : { status: { in: ['active', 'completed'] } };
      const purpose = query.purpose;
      const visibility: Prisma.AssessmentSessionWhereInput[] = [];
      if ((!purpose || purpose === 'regular') && student.classId) {
        visibility.push({
          ...filters,
          ...statusFilter,
          purpose: 'regular',
          AND: [
            { classId: student.classId },
            { OR: [
              { examSchedule: { is: null } },
              { examSchedule: { is: { publishedAt: { not: null }, cancelledAt: null,
                participants: { some: { studentId: student.id } } } } },
            ] },
          ],
        });
      }
      if (!purpose || purpose === 'regular') {
        visibility.push({
          ...filters, ...statusFilter, purpose: 'regular', program: { isNot: null },
          examSchedule: { is: { publishedAt: { not: null }, cancelledAt: null,
            participants: { some: { studentId: student.id } } } },
        });
      }
      if (!purpose || purpose === 'remedial') {
        visibility.push({
          ...filters,
          ...statusFilter,
          purpose: 'remedial',
          remedialParticipants: { some: { studentId: student.id, status: { not: 'cancelled' } } },
        });
      }
      const result =
        visibility.length === 0
          ? { data: [], total: 0, page: query.page, limit: query.limit }
          : await this.page({ OR: visibility }, skip, query);
      return {
        ...result,
        data: result.data.map((session) => this.sanitizeSessionForStudent(session)),
      };
    }

    throw new ForbiddenException('Akses ditolak');
  }

  async getOwnCorrectionQueue(academicYear: string, semester: number, user: AuthUser) {
    const teacherId = await resolveOwnTeachingRead(this.prisma, user, 'own');
    if (!teacherId) throw new ForbiddenException('Penugasan guru tidak ditemukan');
    const pending: Prisma.AssessmentResponseWhereInput = {
      submittedAt: { not: null },
      score: null,
      OR: [{ lateSubmissionStatus: null }, { lateSubmissionStatus: 'accepted' }],
    };
    const rows = await this.prisma.assessmentSession.findMany({
      where: {
        academicYear, semester, teacherId, purpose: 'regular', program: { is: null }, classId: { not: null },
        status: { in: ['active', 'completed'] },
        OR: [{ examSchedule: { is: null } }, { examSchedule: { is: { cancelledAt: null } } }],
        responses: { some: pending },
      },
      select: {
        id: true, title: true,
        class: { select: { name: true } },
        _count: { select: { responses: { where: pending } } },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      take: 21,
    });
    return {
      hasMore: rows.length > 20,
      sessions: rows.slice(0, 20).map(row => ({
        id: row.id, title: row.title, className: row.class?.name ?? null, pending: row._count.responses,
      })),
    };
  }

  private async page(
    where: Prisma.AssessmentSessionWhereInput,
    skip: number,
    query: ListAssessmentSessionDto,
  ) {
    const [data, total] = await Promise.all([
      this.prisma.assessmentSession.findMany({
        where,
        orderBy: [{ status: 'asc' }, { createdAt: 'desc' }, { id: 'asc' }],
        skip,
        take: query.limit,
        select: SESSION_SELECT,
      }),
      this.prisma.assessmentSession.count({ where }),
    ]);
    return { data, total, page: query.page, limit: query.limit };
  }

  private async pageRemedials(
    where: Prisma.AssessmentSessionWhereInput,
    skip: number,
    query: ListAssessmentSessionDto,
  ) {
    const [data, total] = await Promise.all([
      this.prisma.assessmentSession.findMany({
        where,
        orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
        skip,
        take: query.limit,
        select: REMEDIAL_SESSION_SELECT,
      }),
      this.prisma.assessmentSession.count({ where }),
    ]);
    const participantScopes = data.flatMap((session) => {
      const studentIds = session.remedialParticipants
        .filter(({ status }) => status === 'assigned' || status === 'in_progress' || status === 'submitted')
        .map(({ student }) => student.id);
      return studentIds.length ? [{ sessionId: session.id, studentId: { in: studentIds } }] : [];
    });
    const responses = participantScopes.length ? await this.prisma.assessmentResponse.findMany({
      where: { OR: participantScopes },
      select: {
        id: true, sessionId: true, studentId: true, score: true, itemScores: true,
        startedAt: true, submittedAt: true, lateSubmissionStatus: true, lateSubmittedAt: true,
      },
    }) : [];
    const byParticipant = new Map(responses.map((response) =>
      [response.sessionId + ':' + response.studentId, response] as const));
    const asOf = new Date();
    return {
      data: data.map((session) => {
        const hasEssay = parseSnapshotQuestions(session.questions).some(({ type }) => type === 'essay');
        const remedialParticipants = session.remedialParticipants.map(({ retryParticipants, ...participant }) => {
          const response = byParticipant.get(session.id + ':' + participant.student.id);
          const submitted = participant.status === 'submitted' && response?.submittedAt &&
            (response.lateSubmissionStatus === null || response.lateSubmissionStatus === 'accepted')
            ? response : null;
          const needsEssay = submitted != null &&
            (hasPendingManualScore(submitted.itemScores) || (hasEssay && submitted.score === null));
          const deadline = response?.startedAt && !response.submittedAt
            ? remedialWorkDeadline(session, response.startedAt) : null;
          return {
            ...participant,
            replacementSessionId: participant.status === 'cancelled' && !participant.startedAt
              ? retryParticipants?.[0]?.sessionId ?? null : null,
            responseId: response?.id ?? null,
            lateSubmissionStatus: response?.lateSubmissionStatus ?? null,
            lateSubmittedAt: response?.lateSubmittedAt ?? null,
            workTimeExpired: deadline != null && deadline <= asOf,
            workDeadlineAt: deadline,
            needsEssay,
            canFinalize: submitted != null && submitted.score != null && !needsEssay,
            rawScore: submitted ? submitted.score : participant.rawScore,
          };
        });
        const closedForWork = session.status === 'completed' ||
          (session.status === 'active' && session.dueAt != null && session.dueAt <= asOf);
        return { ...session, closedForWork, remedialParticipants };
      }),
      total, page: query.page, limit: query.limit,
    };
  }

  private remedialOutcome(status: string): 'pending' | 'submitted' | 'passed' | 'needs_retry' {
    if (status === 'passed') return 'passed';
    if (status === 'needs_retry') return 'needs_retry';
    if (status === 'submitted') return 'submitted';
    return 'pending';
  }

  async listFamilyRemedials(query: FamilyRemedialQueryDto, user: AuthUser) {
    const childIds = await this.resolveChildStudentIds(user.keycloakId);
    if (childIds.length === 0) return { data: [], total: 0, page: query.page, limit: query.limit };
    if (!childIds.includes(query.studentId)) {
      throw new ForbiddenException('Data remedial hanya tersedia untuk anak yang dipilih');
    }

    const where: Prisma.AssessmentSessionWhereInput = {
      purpose: 'remedial',
      status: query.status ?? { in: ['active', 'completed'] as const },
      ...(query.academicYear ? { academicYear: query.academicYear } : {}),
      ...(query.semester ? { semester: query.semester } : {}),
      remedialParticipants: { some: { studentId: query.studentId, status: { not: 'cancelled' } } },
    };
    const skip = (query.page - 1) * query.limit;
    const [sessions, total] = await Promise.all([
      this.prisma.assessmentSession.findMany({
        where,
        skip,
        take: query.limit,
        orderBy: [{ dueAt: { sort: 'asc', nulls: 'last' } }, { createdAt: 'desc' }],
        select: {
          title: true,
          type: true,
          status: true,
          dueAt: true,
          academicYear: true,
          semester: true,
          teachingAssignment: { select: { subject: true } },
          remedialParticipants: {
            where: { studentId: query.studentId },
            take: 1,
            select: {
              id: true,
              status: true,
              assignedAt: true,
              startedAt: true,
              submittedAt: true,
              finalizedAt: true,
              retryOfParticipantId: true,
              retryRootParticipantId: true,
              sourceGradeId: true,
            },
          },
        },
      }),
      this.prisma.assessmentSession.count({ where }),
    ]);

    const sourceGradeIds = sessions
      .map((session) => session.remedialParticipants[0]?.sourceGradeId)
      .filter((id): id is string => Boolean(id));
    const attempts =
      sourceGradeIds.length === 0
        ? []
        : await this.prisma.remedialParticipant.findMany({
            where: { studentId: query.studentId, sourceGradeId: { in: sourceGradeIds } },
            orderBy: [{ assignedAt: 'asc' }, { id: 'asc' }],
            select: { id: true, sourceGradeId: true },
          });
    const attemptNumberById = new Map<string, number>();
    const attemptCountByGrade = new Map<string, number>();
    for (const attempt of attempts) {
      const next = (attemptCountByGrade.get(attempt.sourceGradeId) ?? 0) + 1;
      attemptCountByGrade.set(attempt.sourceGradeId, next);
      attemptNumberById.set(attempt.id, next);
    }

    return {
      data: sessions.map((session) => {
        const participant = session.remedialParticipants[0] ?? null;
        return {
          title: session.title,
          type: session.type,
          status: session.status,
          subject: session.teachingAssignment?.subject ?? null,
          dueAt: session.dueAt,
          academicYear: session.academicYear,
          semester: session.semester,
          participant: participant
            ? {
                status: participant.status,
                attemptNumber: attemptNumberById.get(participant.id) ?? 1,
                outcome: this.remedialOutcome(participant.status),
              }
            : null,
        };
      }),
      total,
      page: query.page,
      limit: query.limit,
    };
  }

  async getOutboxHealth(user: AuthUser) {
    if (!this.isReviewer(user)) throw new ForbiddenException('Akses ditolak');
    const [groups, oldestPending, recentDeadLetters] = await Promise.all([
      this.prisma.assessmentEventOutbox.groupBy({
        by: ['status'],
        _count: { _all: true },
      }),
      this.prisma.assessmentEventOutbox.findFirst({
        where: { status: { in: ['pending', 'failed'] } },
        orderBy: { createdAt: 'asc' },
        select: { createdAt: true },
      }),
      this.prisma.assessmentEventOutbox.findMany({
        where: { status: 'dead_letter' },
        orderBy: { deadLetterAt: 'desc' },
        take: 10,
        select: {
          id: true,
          eventType: true,
          attempts: true,
          lastError: true,
          deadLetterAt: true,
          updatedAt: true,
        },
      }),
    ]);
    const counts = {
      pending: 0,
      emitting: 0,
      failed: 0,
      emitted: 0,
      deadLetter: 0,
    };
    for (const group of groups) {
      if (group.status === 'pending') counts.pending = group._count._all;
      if (group.status === 'emitting') counts.emitting = group._count._all;
      if (group.status === 'failed') counts.failed = group._count._all;
      if (group.status === 'emitted') counts.emitted = group._count._all;
      if (group.status === 'dead_letter') counts.deadLetter = group._count._all;
    }
    return {
      counts,
      oldestRetryableAt: oldestPending?.createdAt ?? null,
      recentDeadLetters,
    };
  }

  async findOne(id: string, user: AuthUser, mediaRead = false) {
    const session = await this.prisma.assessmentSession.findUnique({
      where: { id },
      select: SESSION_SELECT,
    });
    if (!session) throw new NotFoundException('Sesi asesmen tidak ditemukan');

    if (this.isReviewer(user)) return session;

    if (user.roles.includes('GURU')) {
      const teacherId = await this.resolveTeacherId(user.keycloakId);
      if (session.teacherId === teacherId) return session;
    }

    if (user.roles.includes('SISWA')) {
      const student = await this.resolveStudent(user.keycloakId);
      const activeOrCompleted = session.status === 'active' || session.status === 'completed';
      let visible =
        activeOrCompleted && session.purpose === 'regular' &&
        (Boolean(session.program && session.examSchedule) || Boolean(session.classId && session.classId === student.classId));
      if (visible && session.examSchedule) {
        visible = Boolean(session.examSchedule.publishedAt && !session.examSchedule.cancelledAt &&
          await this.prisma.examParticipant.findUnique({
            where: { sessionId_studentId: { sessionId: id, studentId: student.id } },
            select: { studentId: true },
          }));
      }
      if (activeOrCompleted && session.purpose === 'remedial') {
        const participant = await this.prisma.remedialParticipant.findFirst({
          where: { sessionId: session.id, studentId: student.id, status: { not: 'cancelled' } },
          select: { id: true },
        });
        visible = Boolean(participant);
      }
      if (visible && mediaRead && session.examSchedule) {
        const [attempt, participant] = await Promise.all([
          this.prisma.assessmentResponse.findUnique({ where: { sessionId_studentId: { sessionId: id, studentId: student.id } },
            select: { startedAt: true, submittedAt: true } }),
          this.prisma.examParticipant.findUnique({ where: { sessionId_studentId: { sessionId: id, studentId: student.id } },
            select: { extraMinutes: true } }),
        ]);
        if (!attempt?.startedAt || attempt.submittedAt || !participant || !session.durationMinutes ||
            new Date() >= examDeadline(session.examSchedule.closesAt, attempt.startedAt, session.durationMinutes, participant.extraMinutes)) {
          throw new ForbiddenException('Gambar hanya tersedia saat mengerjakan ujian ini.');
        }
        return session;
      }
      if (visible) return this.sanitizeSessionForStudent(session);
    }

    throw new ForbiddenException('Akses ditolak');
  }

  async update(id: string, dto: UpdateAssessmentSessionDto, user: AuthUser) {
    const teacherId = await this.resolveTeacherId(user.keycloakId);
    const existing = await this.prisma.assessmentSession.findFirst({
      where: { id, teacherId },
      select: {
        id: true,
        status: true,
        purpose: true,
        type: true,
        moduleId: true,
        teachingAssignmentId: true,
        classId: true,
        academicYear: true,
        semester: true,
        module: { select: { subject: true, classId: true } },
      },
    });
    if (!existing) throw new NotFoundException('Sesi asesmen tidak ditemukan');
    if (existing.purpose !== 'regular')
      throw new ConflictException('Gunakan endpoint remedial untuk mengubah sesi remedial');
    if (existing.status !== 'draft') {
      throw new ConflictException(`Sesi berstatus '${existing.status}' tidak bisa diedit`);
    }
    if (!existing.module) throw new ConflictException('Sesi reguler tidak memiliki Modul LMS');
    if (!existing.module.classId) {
      throw new BadRequestException(
        'Modul LMS harus memiliki kelas sebelum dibuat menjadi asesmen siswa',
      );
    }
    if (
      dto.classId !== undefined &&
      dto.classId !== null &&
      dto.classId !== existing.module.classId
    ) {
      throw new BadRequestException('Kelas asesmen harus sama dengan kelas Modul LMS');
    }
    const assignment = await this.assertTeachingScope(
      teacherId,
      existing.module.subject,
      existing.module.classId,
      existing.academicYear,
      existing.semester,
    );
    const snapshot = dto.questionSelections
      ? await this.buildQuestionSnapshot(teacherId, existing.module.subject, dto.questionSelections)
      : undefined;
    const gradeTarget =
      dto.gradeTarget !== undefined
        ? this.gradeTargetFor(existing.type, dto.gradeTarget)
        : undefined;
    return this.prisma.$transaction(async (tx) => {
      await this.lockAssessmentSession(tx, id);
      await this.assertWritablePeriodInTransaction(tx, {
        academicYear: existing.academicYear,
        semester: existing.semester,
      });
      const changed = await tx.assessmentSession.updateMany({
        where: { id, status: 'draft' },
        data: {
          ...(dto.title !== undefined ? { title: dto.title } : {}),
          teachingAssignmentId: assignment.id,
          ...(snapshot !== undefined ? { questions: snapshot as Prisma.InputJsonValue, weightConfig: Prisma.DbNull } : {}),
          ...(gradeTarget !== undefined ? { gradeTarget } : {}),
          // U2 Wave 1: timer + randomization
          ...(dto.durationMinutes !== undefined ? { durationMinutes: dto.durationMinutes } : {}),
          ...(dto.randomizeOrder !== undefined ? { randomizeOrder: dto.randomizeOrder } : {}),
        },
      });
      if (changed.count !== 1) {
        throw new ConflictException('Sesi sudah berubah. Muat ulang sebelum menyimpan.');
      }
      return tx.assessmentSession.findUniqueOrThrow({ where: { id }, select: SESSION_SELECT });
    });
  }

  /** draft → active (GURU pemilik). Sesi aktif terlihat oleh siswa. */
  private async secureLockedDraftQuestions(
    tx: Prisma.TransactionClient,
    id: string,
  ): Promise<StoredQuestionSnapshot[]> {
    const current = await tx.assessmentSession.findUnique({
      where: { id },
      select: { status: true, questions: true, examSchedule: { select: { sessionId: true } } },
    });
    if (!current || current.status !== 'draft')
      throw new ConflictException('Sesi bukan draft. Muat ulang sebelum mengaktifkan.');
    if (current.examSchedule) throw new ConflictException('Terbitkan sesi ini dari Jadwal Ujian.');
    return parseSnapshotQuestions(current.questions).map(secureMatchingSnapshot);
  }

  /** draft → active; matching tokens are persisted atomically before disclosure. */
  async startSession(id: string, user: AuthUser) {
    const teacherId = await this.resolveTeacherId(user.keycloakId);
    const existing = await this.prisma.assessmentSession.findFirst({
      where: { id, teacherId },
      select: {
        id: true,
        status: true,
        purpose: true,
        classId: true,
        academicYear: true,
        semester: true,
        teachingAssignmentId: true,
        module: { select: { subject: true, classId: true } },
      },
    });
    if (!existing) throw new NotFoundException('Sesi asesmen tidak ditemukan');
    if ((existing.purpose ?? 'regular') !== 'regular')
      throw new ConflictException('Gunakan endpoint remedial untuk mengaktifkan sesi remedial');
    if (existing.status !== 'draft') {
      throw new ConflictException(
        `Hanya sesi 'draft' yang bisa dimulai (sekarang '${existing.status}')`,
      );
    }
    if (!existing.module) throw new ConflictException('Sesi reguler tidak memiliki Modul LMS');
    const classId = existing.classId ?? existing.module.classId;
    if (!classId) throw new BadRequestException('Sesi asesmen wajib memiliki kelas');
    const assignment = await this.assertTeachingScope(
      teacherId,
      existing.module.subject,
      classId,
      existing.academicYear,
      existing.semester,
    );
    return this.prisma.$transaction(async (tx) => {
      await this.lockAssessmentSession(tx, id);
      await this.assertWritablePeriodInTransaction(tx, {
        academicYear: existing.academicYear,
        semester: existing.semester,
      });
      const questions = await this.secureLockedDraftQuestions(tx, id);
      const updated = await tx.assessmentSession.updateMany({
        where: { id, status: 'draft', examSchedule: { is: null }, scheduleRequest: { is: null } },
        data: {
          status: 'active',
          startedAt: new Date(),
          teachingAssignmentId: assignment.id,
          questions: questions as Prisma.InputJsonValue,
        },
      });
      if (updated.count !== 1) {
        throw new ConflictException('Sesi sudah berubah atau memiliki jadwal. Terbitkan ujian terjadwal melalui Panitia.');
      }
      return tx.assessmentSession.findUniqueOrThrow({
        where: { id },
        select: SESSION_SELECT,
      });
    });
  }

  private async loadCorrectionWeights(
    id: string,
    user: AuthUser,
    db: Prisma.TransactionClient | PrismaService,
  ) {
    const teacherId = await this.resolveTeacherId(user.keycloakId, db);
    const session = await db.assessmentSession.findFirst({
      where: { id, teacherId },
      select: {
        status: true, purpose: true, gradeTarget: true, schoolProgram: true, classId: true,
        academicYear: true, semester: true, dueAt: true, questions: true, weightConfig: true,
        correctionWeightRevision: true,
        teachingAssignment: { select: { subject: true } },
        module: { select: { subject: true, kktp: true } },
        examSchedule: { select: { ...examAccessSelect, makeupOfSessionId: true } },
      },
    });
    if (!session) throw new NotFoundException('Sesi asesmen tidak ditemukan.');
    if (session.purpose !== 'regular' || session.schoolProgram || !session.examSchedule || !session.gradeTarget)
      throw new ConflictException('Editor koreksi tersedia untuk ujian terjadwal dengan target Gradebook.');
    if (session.status !== 'active')
      throw new ConflictException('Bobot hanya dapat diubah sebelum sesi diselesaikan.');
    const { examSchedule } = session;
    if (!examSchedule.publishedAt || examSchedule.cancelledAt ||
        new Date() < effectiveExamClose(examSchedule.closesAt, session.dueAt))
      throw new ConflictException('Bobot dapat diubah setelah waktu ujian ditutup.');
    const subject = session.teachingAssignment?.subject ?? session.module?.subject;
    if (!session.classId || !subject) throw new ConflictException('Konteks kelas dan mapel belum lengkap.');
    await this.assertTeachingScope(teacherId, subject, session.classId, session.academicYear, session.semester, db);
    const questions = parseSnapshotQuestions(session.questions);
    const storedConfig = weightConfigSchema.safeParse(session.weightConfig);
    const config: CorrectionWeightsDto['config'] = storedConfig.success ? storedConfig.data : {
      mode: 'auto',
      maximum: Math.round(questions.reduce((sum, { points }) => sum + points, 0) * 100) / 100,
      locked: Object.fromEntries(questions.map(({ id: questionId, points }) => [questionId, points])),
    };
    const version = createHash('sha256')
      .update(JSON.stringify([id, session.correctionWeightRevision]))
      .digest('hex');
    return { session, questions, config, version };
  }

  async getCorrectionWeights(id: string, user: AuthUser) {
    const { session, questions, config, version } = await this.loadCorrectionWeights(id, user, this.prisma);
    const [kktp, participants] = await Promise.all([
      resolveKktpThreshold(this.prisma, {
        moduleKktp: session.module?.kktp,
        subject: session.module?.subject ?? session.teachingAssignment?.subject,
        academicYear: session.academicYear,
        semester: session.semester,
      }),
      session.examSchedule?.makeupOfSessionId ? this.prisma.examParticipant.findMany({
        where: { sessionId: id, makeupSourceGradeId: { not: null } },
        select: { makeupGradeSnapshot: true },
      }) : [],
    ]);
    const snapshots = participants.map(({ makeupGradeSnapshot }) => parseMakeupGradeSnapshot(makeupGradeSnapshot));
    const thresholds = snapshots.flatMap((snapshot) => snapshot ? [snapshot.kktp] : []);
    const makeupKktp = snapshots.length ? {
      thresholds: [...new Set(thresholds)].sort((a, b) => a - b),
      missingCount: snapshots.length - thresholds.length,
    } : null;
    return { questions: questions.map(({ id, type, points }) => ({ id, type, points })), config, version, kktp, makeupKktp };
  }

  async updateCorrectionWeights(id: string, dto: CorrectionWeightsDto, user: AuthUser) {
    return this.prisma.$transaction(async (tx) => {
      await this.lockAssessmentSession(tx, id);
      const { session, questions, config, version } = await this.loadCorrectionWeights(id, user, tx);
      await this.assertWritablePeriodInTransaction(tx, session);
      if (!this.permissions) throw new ForbiddenException('Izin pembobotan tidak dapat diverifikasi.');
      await assertFreshMutationAuthority(tx, this.permissions, user.keycloakId, 'lms.own.manage', ['GURU']);
      if (version !== dto.version) throw new ConflictException('Bobot sudah berubah. Muat ulang bobot sebelum menyimpan.');
      if (session.examSchedule && await tx.examParticipant.findFirst({ where: {
        sessionId: id, continuationSnapshot: { not: Prisma.DbNull },
      }, select: { studentId: true } })) throw new ConflictException('Pengerjaan lanjutan menggunakan bobot ujian asal.');
      const [pending, official] = await Promise.all([
        tx.assessmentResponse.count({ where: { sessionId: id, startedAt: { not: null }, submittedAt: null } }),
        tx.grade.findFirst({ where: { sourceAssessmentSessionId: id }, select: { id: true } }),
      ]);
      if (pending) throw new ConflictException('Server masih menyelesaikan jawaban. Coba kembali.');
      if (official) throw new ConflictException('Sesi sudah memiliki nilai resmi di Gradebook.');

      const allocation = allocateAssessmentWeights(questions, dto.config);
      if (!allocation.ok) throw new BadRequestException(allocation.message);
      const adjusted = questions.map((question) => ({ ...question, points: allocation.points[question.id]! }));
      const responses = await tx.assessmentResponse.findMany({
        where: { sessionId: id, submittedAt: { not: null },
          OR: [{ lateSubmissionStatus: null }, { lateSubmissionStatus: 'accepted' }] },
        select: { id: true, answers: true, itemScores: true },
      });
      if (!responses.length) throw new ConflictException('Belum ada jawaban terkirim untuk dikoreksi.');
      const updates = responses.map(({ id, answers, itemScores }) => {
        const previous = ItemScoresSchema.safeParse(itemScores ?? []);
        if (!previous.success || previous.data.some((item) => item.status === 'manual_scored' && item.scorePct === null))
          throw new ConflictException('Rincian nilai tersimpan tidak dapat dihitung ulang.');
        const scored = scoreAnswers((answers ?? {}) as AssessmentAnswerMap, adjusted, previous.data);
        return { id, score: scored.score, item_scores: scored.itemScores };
      });

      // One write for the roster, inside the same session lock as grading and finalization.
      const updated = await tx.$executeRaw(Prisma.sql`
        UPDATE academic.assessment_responses AS response
        SET score = result.score, item_scores = result.item_scores, updated_at = CURRENT_TIMESTAMP
        FROM jsonb_to_recordset(${JSON.stringify(updates)}::jsonb) AS result(id uuid, score integer, item_scores jsonb)
        WHERE response.id = result.id AND response.session_id = ${id}::uuid
      `);
      if (updated !== updates.length) throw new ConflictException('Daftar jawaban berubah. Muat ulang hasil sesi.');
      await tx.assessmentSession.update({
        where: { id },
        data: { questions: adjusted as Prisma.InputJsonValue, weightConfig: dto.config,
          correctionWeightRevision: { increment: 1 } },
      });
      await tx.auditLog.create({
        data: {
          actorId: user.keycloakId, actorRoles: user.roles, action: 'assessment.correction.weights.update',
          resourceType: 'AssessmentSession', resourceId: id, method: 'PATCH',
          path: '/assessment/sessions/:id/correction-weights', statusCode: 200, outcome: 'success',
          metadata: {
            reason: dto.reason, recalculatedCount: updates.length,
            beforeRevision: session.correctionWeightRevision, afterRevision: session.correctionWeightRevision + 1,
            before: { config, points: Object.fromEntries(questions.map(({ id, points }) => [id, points])) },
            after: { config: dto.config, points: allocation.points },
          },
        },
      });
      return { recalculatedCount: updates.length };
    });
  }

  /**
   * active → completed (GURU pemilik). Sesi selesai, tidak menerima respons lagi.
   *
   * R-11 / GAP-G: Auto-grading pipeline triggered on session completion.
   * Flow: completeSession → auto-grade MCQ → create Grade records →
   *       emit grade.submitted (triggers XP + badge + notif) →
   *       emit assessment.completed (audit / analytics hook).
   */
  async completeSession(id: string, user: AuthUser, confirmation?: { version?: string }) {
    return this.writeAdmission.run(user.keycloakId, () => this.completeSessionNow(id, user, confirmation));
  }

  private async readCompletionSession(tx: Prisma.TransactionClient, id: string, teacherId: string) {
    const session = await tx.assessmentSession.findFirst({
      where: { id, teacherId }, select: completionSessionSelect,
    });
    if (!session) throw new NotFoundException('Sesi asesmen tidak ditemukan');
    if (session.status !== 'active' && session.status !== 'completed') {
      throw new ConflictException(
        `Hanya sesi 'active' yang bisa diselesaikan (sekarang '${session.status}')`,
      );
    }
    return session;
  }

  private async completionRecovery(tx: Prisma.TransactionClient, session: CompletionSession) {
    if (session.status !== 'completed') return undefined;
    if (hasCompletionGradeTarget(session) && !session.examSchedule?.makeupOfSessionId) {
      const partial = await tx.auditLog.findFirst({
        where: { action: 'assessment.completion.partial', resourceType: 'AssessmentSession', resourceId: session.id },
        select: { metadata: true },
      });
      if (partial?.metadata && typeof partial.metadata === 'object' && !Array.isArray(partial.metadata)) {
        const ids = partial.metadata.studentIds;
        if (Array.isArray(ids) && ids.length && ids.every((id): id is string => typeof id === 'string')) {
          return new Set(ids);
        }
      }
    }
    return null;
  }

  private async completionBlocker(tx: Prisma.TransactionClient, session: CompletionSession) {
    if (!session.examSchedule) return null;
    const sessionId = session.id;
    if (new Date() < effectiveExamClose(session.examSchedule.closesAt, session.dueAt))
      return 'Tunggu sampai jendela ujian ditutup oleh server.';
    if (session.examSchedule.makeupOfSessionId && await tx.assessmentResponse.count({
      where: { sessionId, lateSubmissionStatus: 'pending' },
    })) return 'Putuskan kiriman terlambat sebelum memfinalisasi tindak lanjut.';
    const pending = await tx.assessmentResponse.count({
      where: { sessionId, startedAt: { not: null }, submittedAt: null,
        ...(session.examSchedule.makeupOfSessionId && {
          OR: [{ lateSubmissionStatus: null }, { lateSubmissionStatus: 'accepted' }],
        }),
      },
    });
    return pending ? 'Server masih menyelesaikan jawaban. Coba kembali.' : null;
  }

  private async readCompletionPlan(
    tx: Prisma.TransactionClient, session: CompletionSession, readOnly: boolean,
    recovery?: ReadonlySet<string>,
  ) {
    const student = { id: true, classId: true, updatedAt: true, user: { select: { fullName: true } } } as const;
    const [roster, responses] = await Promise.all([
      session.examSchedule ? tx.examParticipant.findMany({
        where: { sessionId: session.id }, orderBy: { studentId: 'asc' },
        select: { student: { select: student }, rosterClassId: true },
      }) : tx.student.findMany({
        where: { classId: session.classId ?? undefined, status: 'active', deletedAt: null,
          ...(session.classId ? {} : { id: { in: [] } }) },
        select: student, orderBy: { id: 'asc' },
      }).then(rows => rows.map(row => ({ student: row, rosterClassId: row.classId }))),
      tx.assessmentResponse.findMany({
        where: { sessionId: session.id }, orderBy: { studentId: 'asc' },
        select: { id: true, studentId: true, clientRevision: true, updatedAt: true, startedAt: true,
          submittedAt: true, lateSubmittedAt: true, lateSubmissionStatus: true, score: true },
      }),
    ]);
    const submitted = new Set(responses.filter(row => row.submittedAt || row.lateSubmittedAt).map(row => row.studentId));
    return new AssessmentCompletionPlan(
      [session.id, session.status, session.updatedAt, session.correctionWeightRevision, session.gradeTarget, responses],
      roster.filter(({ student: row }) => !recovery || recovery.has(row.id)).map(({ student: row, rosterClassId }) => ({
        studentId: row.id, name: row.user.fullName,
        rosterRevision: JSON.stringify([rosterClassId, row.classId, row.updatedAt]),
      })),
      roster.filter(({ student: row }) => (!recovery || recovery.has(row.id)) && !submitted.has(row.id)).length,
      readOnly,
    );
  }

  async completionPreview(id: string, user: AuthUser) {
    const teacherId = await this.resolveTeacherId(user.keycloakId);
    return this.prisma.$transaction(async (tx) => {
      const session = await this.readCompletionSession(tx, id, teacherId);
      const recovery = await this.completionRecovery(tx, session);
      if (recovery === null) return { recoveryAvailable: false, blocker: null, gradebook: null };
      const blocker = await this.completionBlocker(tx, session);
      if (!hasCompletionGradeTarget(session)) return { blocker, gradebook: null };
      const plan = await this.readCompletionPlan(tx, session, true, recovery);
      await this.syncGradesForCompletedSession(session, user, tx, { finalizing: true, completionPlan: plan, recovery });
      return { blocker, gradebook: plan.snapshot() };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

  private async completeSessionNow(id: string, user: AuthUser, confirmation?: { version?: string }) {
    const teacherId = await this.resolveTeacherId(user.keycloakId);
    const { session, gradingSummary, heldCount, recovered } = await this.prisma.$transaction(async (tx) => {
      await this.lockAssessmentSession(tx, id);
      const existing = await this.readCompletionSession(tx, id, teacherId);
      const recovery = await this.completionRecovery(tx, existing);
      if (recovery === null)
        throw new ConflictException('Sesi sudah ditutup dan tidak memiliki hasil tertahan untuk diproses melalui finalisasi.');
      await this.assertWritablePeriodInTransaction(tx, {
        academicYear: existing.academicYear,
        semester: existing.semester,
      });
      const blocker = await this.completionBlocker(tx, existing);
      if (blocker) throw new ConflictException(blocker);
      const mustConfirm = Boolean(recovery) || (confirmation !== undefined && hasCompletionGradeTarget(existing));
      if (mustConfirm && !confirmation?.version)
        throw new ConflictException('Buka pratinjau Gradebook sebelum memfinalisasi sesi.');
      if (mustConfirm && !this.permissions)
        throw new ForbiddenException('Kewenangan finalisasi tidak dapat diperiksa.');
      if (mustConfirm && this.permissions)
        await assertFreshMutationAuthority(tx, this.permissions, user.keycloakId, 'lms.own.manage', ['GURU']);
      if (mustConfirm) await this.lockCompletionRoster(tx, id);
      const completionPlan = mustConfirm ? await this.readCompletionPlan(tx, existing, false, recovery) : undefined;

      const grading =
        (existing.purpose ?? 'regular') === 'regular'
          ? await this.syncGradesForCompletedSession(existing, user, tx, {
              finalizing: true, completionPlan, confirmedVersion: confirmation?.version, recovery,
            })
          : ({
              gradedCount: 0,
              pendingManualCount: 0,
              skippedCount: 0,
              gradeTarget: null,
              gradeEvents: [],
              assessmentEvent: {
                sessionId: existing.id,
                title: existing.title,
                type: existing.type,
                teacherId: existing.teacherId,
                classId: existing.classId,
                moduleId: existing.moduleId,
                subject: existing.teachingAssignment?.subject ?? 'Remedial',
                academicYear: existing.academicYear,
                semester: existing.semester,
                gradedCount: 0,
                skippedCount: 0,
              },
            } satisfies GradeSyncSummary);
      const heldIds = completionPlan?.snapshot().rows
        .filter(row => row.kind === 'conflict').map(row => row.studentId) ?? [];
      if (!recovery) {
        const updated = await tx.assessmentSession.updateMany({
          where: { id, status: 'active' },
          data: { status: 'completed', completedAt: new Date() },
        });
        if (updated.count !== 1) throw new ConflictException('Sesi sudah diproses oleh permintaan lain');
        if (heldIds.length) await tx.auditLog.create({ data: {
          actorId: user.keycloakId, actorRoles: user.roles, action: 'assessment.completion.partial',
          resourceType: 'AssessmentSession', resourceId: id, method: 'PATCH',
          path: '/assessment/sessions/:id/complete', statusCode: 200, outcome: 'success',
          metadata: { studentIds: heldIds },
        } });
      }
      const completed = await tx.assessmentSession.findUniqueOrThrow({
        where: { id },
        select: SESSION_SELECT,
      });
      return { session: completed, gradingSummary: grading, heldCount: heldIds.length, recovered: Boolean(recovery) };
    });

    this.runAssessmentOutboxWorker('completion');
    const {
      gradeEvents: _gradeEvents,
      assessmentEvent: _assessmentEvent,
      ...publicSummary
    } = gradingSummary;
    return { ...session, gradingSummary: {
      ...publicSummary,
      ...(heldCount > 0 && { heldCount }),
      ...(recovered && { recovered: true }),
    } };
  }

  private async lockCompletionRoster(tx: Prisma.TransactionClient, sessionId: string) {
    await tx.$queryRaw(Prisma.sql`
      SELECT s.id FROM student.students AS s
      WHERE EXISTS (
        SELECT 1 FROM academic.assessment_responses AS r
        WHERE r.session_id = ${sessionId}::uuid AND r.student_id = s.id AND r.submitted_at IS NOT NULL
      )
      ORDER BY s.id
      FOR SHARE OF s
    `);
  }

  private async syncGradesForCompletedSession(
    session: {
      id: string;
      title: string;
      type: string;
      moduleId: string | null;
      teachingAssignmentId?: string | null;
      classId: string | null;
      academicYear: string;
      semester: number;
      questions: Prisma.JsonValue;
      gradeTarget: string | null;
      module: { subject: string; teacherId: string } | null;
      examSchedule?: { makeupOfSessionId: string | null } | null;
      program?: Prisma.AssessmentProgramGetPayload<{ select: typeof programGradeSelect }> | null;
    },
    actor: AuthUser,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
    { finalizing = false, completionPlan, confirmedVersion, recovery, responseScope }: {
      finalizing?: boolean; completionPlan?: AssessmentCompletionPlan; confirmedVersion?: string;
      recovery?: ReadonlySet<string>;
      responseScope?: { id: string; studentId: string };
    } = {},
  ): Promise<GradeSyncSummary> {
    const curriculum = session.program?.package ?? session.module;
    if (!curriculum || (!session.program && !session.moduleId)) {
      throw new ConflictException('Konteks mapel untuk sinkronisasi nilai tidak tersedia.');
    }
    const responses = await db.assessmentResponse.findMany({
      where: {
        sessionId: session.id,
        ...(responseScope && { id: responseScope.id, studentId: responseScope.studentId }),
        submittedAt: { not: null },
        OR: [{ lateSubmissionStatus: null }, { lateSubmissionStatus: 'accepted' }],
      },
      select: { id: true, studentId: true, score: true, itemScores: true },
    });
    if (finalizing && !completionPlan?.readOnly && session.examSchedule?.makeupOfSessionId &&
        responses.some(response => response.score == null || hasPendingManualScore(response.itemScores))) {
      throw new ConflictException('Selesaikan koreksi seluruh jawaban sebelum memfinalisasi tindak lanjut.');
    }

    if (session.type === 'diagnostik' || !session.gradeTarget) {
      const summary: GradeSyncSummary = {
        gradedCount: 0,
        pendingManualCount: 0,
        skippedCount: 0,
        gradeTarget: null,
        gradeEvents: [],
        assessmentEvent: {
          sessionId: session.id,
          title: session.title,
          type: session.type,
          teacherId: curriculum.teacherId,
          classId: session.classId,
          moduleId: session.moduleId,
          subject: curriculum.subject,
          academicYear: session.academicYear,
          semester: session.semester,
          gradedCount: responses.filter((response) => response.score != null).length,
          skippedCount: 0,
        },
      };
      await this.enqueueAssessmentEvents(summary, db);
      return summary;
    }
    if (
      session.gradeTarget !== 'uh' &&
      session.gradeTarget !== 'uts' &&
      session.gradeTarget !== 'uas'
    ) {
      throw new ConflictException('Target nilai asesmen tidak valid');
    }
    const gradeTarget: 'uh' | 'uts' | 'uas' = session.gradeTarget;

    if (responseScope) await db.$queryRaw(Prisma.sql`
      SELECT id FROM student.students WHERE id = ${responseScope.studentId}::uuid FOR SHARE
    `);
    if (!session.program && !session.classId) throw new ConflictException('Sesi bernilai wajib memiliki kelas');
    const assignments = new Map<string, { id: string; academicYear: string; classId: string }>();
    if (session.program) {
      const permissions = this.permissions;
      if (!permissions || !session.program.kind.allowsGrade || session.program.kind.category !== 'custom')
        throw new ForbiddenException('Jenis asesmen ini tidak dapat masuk nilai akhir.');
      if (!completionPlan)
        await assertFreshMutationAuthority(db as Prisma.TransactionClient, permissions, actor.keycloakId, 'lms.own.manage', ['GURU']);
      const actorRecord = await db.user.findUnique({ where: { keycloakId: actor.keycloakId }, select: { id: true } });
      if (actorRecord?.id !== session.program.ownerId)
        throw new ForbiddenException('Hanya guru pengampu pemilik asesmen dapat menyinkronkan hasil resmi.');
      const ids = session.program.classes.flatMap(({ assignmentId }) => assignmentId ? [assignmentId] : []);
      const rows = await db.teachingAssignment.findMany({ where: { id: { in: ids }, teacherId: curriculum.teacherId,
        subject: curriculum.subject, academicYear: session.academicYear },
        select: { id: true, academicYear: true, classId: true } });
      for (const row of rows) assignments.set(row.classId, row);
      if (session.program.classes.some((row) => assignments.get(row.classId)?.id !== row.assignmentId || !row.assignmentId))
        throw new ConflictException('Penugasan rombel berubah. Sinkronisasi seluruh program dibatalkan.');
    } else {
      const assignment = await db.teachingAssignment.findFirst({ where: {
        ...(session.teachingAssignmentId ? { id: session.teachingAssignmentId } : {}),
        teacherId: curriculum.teacherId, subject: curriculum.subject, academicYear: session.academicYear, classId: session.classId!,
      }, select: { id: true, academicYear: true, classId: true } });
      if (!assignment) throw new ConflictException('TeachingAssignment tidak ditemukan untuk sinkronisasi Grade');
      assignments.set(session.classId!, assignment);
    }

    const teacherUser = await db.teacher.findUnique({
      where: { id: curriculum.teacherId },
      select: { userId: true },
    });
    const submittedBy = teacherUser?.userId ?? '00000000-0000-0000-0000-000000000000';
    const orderedResponses = responses
      .filter(response => !recovery || recovery.has(response.studentId))
      .sort((left, right) => left.studentId.localeCompare(right.studentId));
    const rosterByStudent = new Map<string, string>();
    if (session.examSchedule || session.program) {
      const roster = await db.examParticipant.findMany({ where: {
        sessionId: session.id, ...(responseScope && { studentId: responseScope.studentId }),
      }, select: {
        studentId: true, rosterClassId: true, student: { select: { classId: true, status: true, deletedAt: true } },
      } });
      for (const row of roster) {
        const classId = row.rosterClassId ?? (session.program ? null : session.classId);
        if (classId && classId === row.student.classId && row.student.status === 'active' && !row.student.deletedAt &&
            (session.program || classId === session.classId)) {
          rosterByStudent.set(row.studentId, classId);
        }
      }
    } else if (responseScope && session.classId) {
      const student = await db.student.findFirst({
        where: { id: responseScope.studentId, classId: session.classId, status: 'active', deletedAt: null },
        select: { id: true },
      });
      if (student) rosterByStudent.set(student.id, session.classId);
    }
    const classFor = (studentId: string) => session.examSchedule || session.program || responseScope
      ? rosterByStudent.get(studentId) : session.classId;
    const gradeBoundary = (studentId: string, classId: string) => ({
      studentId, academicYear: session.academicYear, semester: session.semester, assignment: { classId },
    });
    if (completionPlan) {
      completionPlan.recordEvidence([...assignments.entries()].sort(([left], [right]) => left.localeCompare(right)));
      if (!completionPlan.readOnly) await this.lockGradeSnapshots(db, orderedResponses.flatMap((response) => {
        const classId = classFor(response.studentId);
        return classId && completionPlan.includes(response.studentId) ? [gradeBoundary(response.studentId, classId)] : [];
      }));
    }

    const originSessionId = session.examSchedule?.makeupOfSessionId;
    const makeupRows = originSessionId ? await db.examParticipant.findMany({
      where: { sessionId: session.id, OR: [{ makeupSourceGradeId: { not: null } }, { continuationSnapshot: { not: Prisma.DbNull } }] },
      select: { studentId: true, makeupGradeSnapshot: true, continuationSnapshot: true, makeupSourceGrade: {
        select: { id: true, score: true, updatedAt: true, assignmentId: true, sourceAssessmentSessionId: true, archivedAt: true },
      } },
    }) : [];
    const makeupByStudent = new Map(makeupRows.map((row) => [row.studentId, row]));
    const termGrades = (completionPlan || originSessionId) && (gradeTarget === 'uts' || gradeTarget === 'uas') && responses.length
      ? await db.grade.findMany({
        where: { archivedAt: null, studentId: { in: responses.map(row => row.studentId) }, semester: session.semester, type: gradeTarget,
          assignmentId: { in: [...assignments.values()].map(row => row.id) } },
        select: { id: true, studentId: true, assignmentId: true, sourceAssessmentSessionId: true, score: true, updatedAt: true },
        orderBy: [{ studentId: 'asc' }, { id: 'asc' }],
      }) : [];
    const officialByAssignment = new Map<string, typeof termGrades>();
    for (const row of termGrades) {
      const key = `${row.studentId}:${row.assignmentId}`;
      const current = officialByAssignment.get(key) ?? [];
      current.push(row);
      officialByAssignment.set(key, current);
    }
    let gradedCount = 0;
    let pendingManualCount = 0;
    let skippedCount = 0;
    const gradeEvents: GradeSubmittedPayload[] = [];
    const writes: Array<() => Promise<void>> = [];

    for (const response of orderedResponses) {
      if (completionPlan && !completionPlan.includes(response.studentId)) {
        completionPlan.add(response.studentId, 'conflict', null, null, 'Peserta di luar daftar sesi. Periksa rombel dan jadwal.');
        continue;
      }
      if (hasPendingManualScore(response.itemScores)) {
        completionPlan?.add(response.studentId, 'manual', null, null, 'Koreksi jawaban masih diperlukan.');
        pendingManualCount++;
        continue;
      }
      if (response.score == null) {
        completionPlan?.add(response.studentId, 'manual', null, null, 'Skor kiriman belum tersedia.');
        skippedCount++;
        continue;
      }

      const classId = classFor(response.studentId);
      const assignment = classId ? assignments.get(classId) : undefined;
      if (!assignment || !classId) {
        if (!completionPlan) throw new ConflictException('Rombel peserta berubah. Periksa sebelum sinkronisasi nilai.');
        completionPlan.add(response.studentId, 'conflict', null, response.score, 'Penugasan rombel berubah.');
        continue;
      }
      const boundary = gradeBoundary(response.studentId, classId);
      if ((session.program || responseScope) && !completionPlan?.readOnly) {
        if (!completionPlan) await this.lockGradeSnapshot(db, boundary);
        await this.assertNoLockedReportForGrade(boundary, db);
      }
      const makeup = makeupByStudent.get(response.studentId);
      const continuation = continuationRead(makeup?.continuationSnapshot);
      const gradeSourceSessionId = continuation && originSessionId ? originSessionId : session.id;
      const official = officialByAssignment.get(`${response.studentId}:${assignment.id}`) ?? [];
      const otherGrade = originSessionId && official.find(row => row.sourceAssessmentSessionId !== gradeSourceSessionId);
      completionPlan?.recordEvidence([response.id, assignment.id, official, makeup ?? null]);
      if (otherGrade && (!makeup || continuation)) {
        if (!completionPlan) throw new ConflictException('Peserta sudah memiliki nilai resmi untuk ujian susulan ini.');
        completionPlan.add(response.studentId, 'conflict', Number(otherGrade.score), response.score,
          'Peserta sudah memiliki nilai resmi untuk ujian susulan ini.');
        continue;
      }
      if (makeup && !continuation) {
        const grade = makeup.makeupSourceGrade;
        const snapshot = readMakeupGradeSnapshot(makeup.makeupGradeSnapshot);
        if (!grade || grade.archivedAt || grade.assignmentId !== assignment.id ||
            grade.sourceAssessmentSessionId !== session.examSchedule?.makeupOfSessionId) {
          if (completionPlan) {
            completionPlan.add(response.studentId, 'conflict', grade ? Number(grade.score) : null, null,
              'Nilai asal tidak cocok dengan penugasan sesi susulan.');
            continue;
          }
          throw new ConflictException('Nilai sumber tidak lagi cocok dengan penugasan sesi susulan.');
        }
        const rawScore = Number(response.score);
        const version = snapshot.applied?.gradeVersion ?? snapshot.originalGradeVersion;
        const previousScore = snapshot.applied?.finalScore ?? snapshot.originalScore;
        if (grade.updatedAt.toISOString() !== version || Number(grade.score) !== previousScore) {
          if (completionPlan) {
            completionPlan.add(response.studentId, 'conflict', Number(grade.score), null, 'Versi nilai asal berubah.');
            continue;
          }
          throw new ConflictException('Nilai resmi berubah. Periksa Gradebook sebelum menerapkan hasil susulan.');
        }
        const finalScore = makeupFinalScore(snapshot.originalScore, rawScore, snapshot.kktp);
        completionPlan?.add(response.studentId, finalScore === previousScore ? 'unchanged' : 'updated',
          previousScore, finalScore, 'Perbaikan resmi dari sesi asal.');
        if (snapshot.applied?.rawScore !== rawScore) {
          const writeMakeup = async () => {
            if (!completionPlan && !responseScope) await this.lockGradeSnapshot(db, boundary);
            await this.assertNoLockedReportForGrade(boundary, db);
            const mutation = await db.grade.updateMany({
              where: { id: grade.id, updatedAt: grade.updatedAt, score: grade.score },
              data: { score: finalScore, submittedBy },
            });
            if (mutation.count !== 1) throw new ConflictException('Nilai resmi berubah saat hasil susulan disimpan.');
            const updated = await db.grade.findUniqueOrThrow({
              where: { id: grade.id },
              select: { updatedAt: true },
            });
            await db.examParticipant.update({
              where: { sessionId_studentId: { sessionId: session.id, studentId: response.studentId } },
              data: { makeupGradeSnapshot: { ...snapshot,
                applied: { rawScore, finalScore, gradeVersion: updated.updatedAt.toISOString() } } },
            });
            await db.auditLog.create({ data: {
              action: 'exam.makeup.grade', actorId: actor.keycloakId, actorRoles: actor.roles,
              resourceType: 'Grade', resourceId: grade.id, method: 'PATCH',
              path: '/assessment/sessions', statusCode: 200, outcome: 'success',
              metadata: { reason: 'Penilaian susulan', originalScore: snapshot.originalScore, kktp: snapshot.kktp,
                rawScore, before: previousScore, after: finalScore, sessionId: session.id },
            } });
          };
          if (completionPlan) writes.push(writeMakeup);
          else await writeMakeup();
        }
        gradedCount++;
        continue;
      }

      const uniqueWhere = {
        sourceAssessmentSessionId_studentId: {
          sourceAssessmentSessionId: gradeSourceSessionId,
          studentId: response.studentId,
        },
      };
      const previousGrade = await db.grade.findUnique({
        where: uniqueWhere,
        select: { id: true, score: true, updatedAt: true, assignmentId: true, type: true, semester: true, archivedAt: true,
          examMakeupParticipants: {
          where: { schedule: { session: { status: 'completed' } } },
          select: { makeupGradeSnapshot: true },
        } },
      });
      completionPlan?.recordEvidence(previousGrade ?? null);
      if (previousGrade?.archivedAt) {
        completionPlan?.add(response.studentId, 'unchanged', null, null, 'Hasil sudah diarsipkan.');
        continue;
      }
      if (continuation && previousGrade) {
        if (!completionPlan) throw new ConflictException('Ujian asal sudah memiliki nilai resmi. Periksa hasil sebelum finalisasi.');
        completionPlan.add(response.studentId, 'conflict', Number(previousGrade.score), response.score,
          'Ujian asal sudah memiliki nilai resmi.');
        continue;
      }
      const appliedMakeup = previousGrade?.examMakeupParticipants?.map(({ makeupGradeSnapshot }) =>
        readMakeupGradeSnapshot(makeupGradeSnapshot)).find(({ applied }) => applied);
      if (appliedMakeup) {
        if (Number(response.score) !== appliedMakeup.originalScore) {
          if (completionPlan) {
            completionPlan.add(response.studentId, 'conflict', Number(previousGrade?.score), response.score,
              'Nilai awal sudah dipakai. Koreksi melalui sesi susulan.');
            continue;
          }
          throw new ConflictException('Nilai awal sudah dipakai untuk susulan. Koreksi melalui sesi susulan.');
        }
        if (previousGrade) completionPlan?.add(response.studentId, 'unchanged', Number(previousGrade.score), Number(previousGrade.score));
        gradedCount++;
        continue;
      }
      const score = response.score;
      const currentScore = previousGrade ? Number(previousGrade.score) : null;
      if (previousGrade && (previousGrade.assignmentId !== assignment.id ||
          previousGrade.semester !== session.semester || previousGrade.type !== gradeTarget)) {
        if (!completionPlan) throw new ConflictException('Tujuan nilai resmi tidak lagi sesuai.');
        completionPlan.add(response.studentId, 'conflict', currentScore, score, 'Tujuan nilai resmi tidak lagi sesuai.');
        continue;
      }
      if (recovery && previousGrade) {
        completionPlan?.add(response.studentId, 'unchanged', currentScore, currentScore, 'Hasil sudah tersimpan.');
        continue;
      }
      if (responseScope && !previousGrade && await db.auditLog.findFirst({
        where: {
          action: 'assessment.completion.partial', resourceType: 'AssessmentSession', resourceId: session.id,
          metadata: { path: ['studentIds'], array_contains: [response.studentId] },
        }, select: { id: true },
      })) {
        skippedCount++;
        continue;
      }
      const termTotal = official.reduce((sum, row) => sum + Number(row.score), 0);
      const average = !originSessionId && !previousGrade && official.length
        ? (termTotal + Number(score)) / (official.length + 1) : null;
      completionPlan?.add(response.studentId, !previousGrade ? 'new' : currentScore === score ? 'unchanged' : 'updated',
        average === null ? currentScore : termTotal / official.length, score,
        average === null ? undefined : `Rata-rata ${gradeTarget.toUpperCase()} setelah simpan: ${average.toLocaleString('id-ID', { maximumFractionDigits: 2 })}.`);
      if ((completionPlan || responseScope) && previousGrade && currentScore === score) {
        gradedCount++;
        continue;
      }
      const writeGrade = async () => {
        const grade = await (async () => {
          const data = {
            studentId: response.studentId, assignmentId: assignment.id, semester: session.semester,
            academicYear: assignment.academicYear, score, type: gradeTarget,
            notes: `Sinkron otomatis dari asesmen: ${session.title}`, submittedBy,
            sourceAssessmentSessionId: gradeSourceSessionId,
          };
          const select = { id: true, studentId: true, type: true } as const;
          if ((completionPlan || responseScope) && previousGrade) {
            const updated = await db.grade.updateMany({
              where: { id: previousGrade.id, updatedAt: previousGrade.updatedAt, score: previousGrade.score },
              data: { score, notes: data.notes, submittedBy },
            });
            if (updated.count !== 1) throw new ConflictException('Nilai resmi berubah saat dikonfirmasi.');
            return { id: previousGrade.id, studentId: response.studentId, type: gradeTarget };
          }
          return completionPlan || responseScope ? db.grade.create({ data, select }) : db.grade.upsert({
            where: uniqueWhere,
            create: data, update: { score, notes: data.notes, submittedBy }, select,
          });
        })()
          .catch((error: unknown) => {
            // The database remains the final arbiter, including concurrent UTS/UAS writes.
            // Throw out of the transaction: never leave a partial sync or overwrite another exam.
            if (
              (completionPlan || gradeTarget === 'uts' || gradeTarget === 'uas') &&
              error instanceof Prisma.PrismaClientKnownRequestError &&
              error.code === 'P2002'
            ) {
              throw new ConflictException(
                `Nilai ${gradeTarget.toUpperCase()} sudah ada untuk peserta pada semester ini. Periksa Gradebook sebelum menyelesaikan sesi.`,
              );
            }
            throw error;
          });
        const created = !previousGrade;
        if (created) {
          gradeEvents.push({
            gradeId: grade.id,
            studentId: response.studentId,
            subject: curriculum.subject,
            score: String(score),
            type: grade.type,
            semester: session.semester,
            academicYear: session.academicYear,
          });
        }
      };
      if (completionPlan) writes.push(writeGrade);
      else await writeGrade();
      gradedCount++;
    }

    const summary: GradeSyncSummary = {
      gradedCount,
      pendingManualCount,
      skippedCount,
      gradeTarget: session.gradeTarget,
      gradeEvents,
      assessmentEvent: {
        sessionId: session.id,
        title: session.title,
        type: session.type,
        teacherId: curriculum.teacherId,
        classId: session.classId,
        moduleId: session.moduleId,
        subject: curriculum.subject,
        academicYear: session.academicYear,
        semester: session.semester,
        gradedCount,
        skippedCount: skippedCount + pendingManualCount,
      },
    };
    if (completionPlan?.readOnly) return summary;
    if (completionPlan) {
      if (!confirmedVersion) throw new ConflictException('Buka pratinjau Gradebook sebelum memfinalisasi sesi.');
      completionPlan.assertConfirmation(confirmedVersion, !originSessionId && gradedCount > 0);
      if (recovery && writes.length === 0) throw new ConflictException('Belum ada hasil tertahan yang siap disimpan.');
      for (const write of writes) await write();
    }
    await this.enqueueAssessmentEvents(summary, db);
    return summary;
  }

  private async enqueueAssessmentEvents(
    summary: GradeSyncSummary,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<void> {
    const outbox = (
      db as unknown as {
        assessmentEventOutbox?: {
          createMany(args: {
            data: Prisma.AssessmentEventOutboxCreateManyInput[];
            skipDuplicates: boolean;
          }): Promise<unknown>;
        };
      }
    ).assessmentEventOutbox;
    if (!outbox) return;
    const events: Prisma.AssessmentEventOutboxCreateManyInput[] = [
      ...summary.gradeEvents.map((payload) => ({
        eventType: EVENTS.GRADE_SUBMITTED,
        dedupeKey: `${EVENTS.GRADE_SUBMITTED}:${payload.gradeId}`,
        payload: { ...payload, deliveryMode: 'outbox' } as unknown as Prisma.InputJsonValue,
      })),
      {
        eventType: EVENTS.ASSESSMENT_COMPLETED,
        dedupeKey: `${EVENTS.ASSESSMENT_COMPLETED}:${summary.assessmentEvent.sessionId}`,
        payload: {
          ...summary.assessmentEvent,
          deliveryMode: 'outbox',
        } as unknown as Prisma.InputJsonValue,
      },
    ];
    if (events.length === 0) return;
    await outbox.createMany({ data: events, skipDuplicates: true });
  }

  private async dispatchAssessmentEventOutbox(limit = 100): Promise<void> {
    const outbox = this.prisma.assessmentEventOutbox;
    const now = new Date();
    const retryBefore = new Date(Date.now() - OUTBOX_STALE_EMITTING_MS);
    const events = await outbox.findMany({
      where: {
        OR: [
          { status: 'pending', nextAttemptAt: { lte: now } },
          { status: 'emitting', updatedAt: { lt: retryBefore } },
          { status: 'failed', attempts: { lt: OUTBOX_RETRY_LIMIT }, nextAttemptAt: { lte: now } },
        ],
      },
      orderBy: { createdAt: 'asc' },
      take: limit,
      select: { id: true, eventType: true, payload: true, attempts: true },
    });

    for (const event of events) {
      const claimed = await outbox.updateMany({
        where: {
          id: event.id,
          OR: [
            { status: 'pending', nextAttemptAt: { lte: now } },
            { status: 'emitting', updatedAt: { lt: retryBefore } },
            { status: 'failed', attempts: { lt: OUTBOX_RETRY_LIMIT }, nextAttemptAt: { lte: now } },
          ],
        },
        data: { status: 'emitting', attempts: { increment: 1 }, lastError: null },
      });
      if (claimed.count !== 1) continue;
      try {
        await this.eventEmitter.emitAsync(event.eventType, event.payload);
        await outbox.update({
          where: { id: event.id },
          data: { status: 'emitted', emittedAt: new Date(), lastError: null },
        });
      } catch (error) {
        const attemptNumber = event.attempts + 1;
        const terminal = attemptNumber >= OUTBOX_RETRY_LIMIT;
        await outbox.update({
          where: { id: event.id },
          data: terminal
            ? {
                status: 'dead_letter',
                deadLetterAt: new Date(),
                lastError: this.errorMessage(error),
              }
            : {
                status: 'failed',
                nextAttemptAt: this.nextOutboxAttemptAt(attemptNumber),
                lastError: this.errorMessage(error),
              },
        });
      }
    }
  }

  private nextOutboxAttemptAt(attemptNumber: number): Date {
    const delayMs = Math.min(60 * 60_000, 60_000 * 2 ** Math.max(0, attemptNumber - 1));
    return new Date(Date.now() + delayMs);
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  /** U2 Wave 1: SISWA memulai pengerjaan — mencatat startedAt, return shuffled questions jika randomizeOrder. */
  async startResponse(sessionId: string, user: AuthUser, deviceId?: string) {
    return this.writeAdmission.run(user.keycloakId, () => this.startResponseNow(sessionId, user, deviceId));
  }

  private async startResponseNow(sessionId: string, user: AuthUser, deviceId?: string) {
    const student = await this.resolveStudent(user.keycloakId);
    const session = await this.prisma.assessmentSession.findUnique({
      where: { id: sessionId },
      select: {
        id: true,
        purpose: true,
        classId: true,
      },
    });
    if (!session) throw new NotFoundException('Sesi asesmen tidak ditemukan');
    await this.assertStudentCanAccessSession(session, student);

    const response = await this.prisma.$transaction(async (tx) => {
      await this.lockAssessmentSession(tx, sessionId);
      const currentSession = await tx.assessmentSession.findUnique({
        where: { id: sessionId },
        select: {
          id: true,
          status: true,
          purpose: true,
          classId: true,
          academicYear: true,
          semester: true,
          durationMinutes: true,
          dueAt: true,
          startedAt: true,
          questions: true,
          randomizeOrder: true,
          examSchedule: { select: { ...examAccessSelect, makeupOfSessionId: true } },
        },
      });
      if (!currentSession) throw new NotFoundException('Sesi asesmen tidak ditemukan');

      const currentAccess = await this.assertStudentCanAccessSession(currentSession, student, tx);

      const currentResponse = await tx.assessmentResponse.findUnique({
        where: { sessionId_studentId: { sessionId, studentId: student.id } },
        select: {
          id: true,
          startedAt: true,
          submittedAt: true,
          answers: true,
          questionOrder: true,
          clientRevision: true,
          lastMutationId: true,
        },
      });
      const scheduled = currentSession.examSchedule;
      let windowCheckedAt: Date | undefined;
      let deadlineAt: Date | null = null;
      let continuation: ReturnType<typeof continuationRead> = null;
      if (scheduled) {
        if (currentSession.status !== 'active' || !currentSession.durationMinutes)
          throw new ConflictException('Sesi ujian terjadwal tidak lagi aktif.');
        // Different rooms may start together while semester cutover stays exclusive.
        await this.academicPeriod.assertWritablePeriodWithSharedCutoverLock(tx, currentSession);
        const closesAt = effectiveExamClose(scheduled.closesAt, currentSession.dueAt);
        if (new Date() >= closesAt) throw new ConflictException('Waktu ujian telah habis.');
        const participant = await authorizeExamDevice(tx, sessionId, student.id, deviceId, true);
        continuation = continuationRead(participant.continuationSnapshot);
        windowCheckedAt = new Date();
        assertExamWindow({ ...scheduled, closesAt }, windowCheckedAt, !currentResponse?.startedAt);
        deadlineAt = examDeadline(closesAt, currentResponse?.startedAt ?? windowCheckedAt,
          currentSession.durationMinutes, participant.extraMinutes);
        if (windowCheckedAt >= deadlineAt) throw new ConflictException('Waktu ujian telah habis.');
      }
      if (currentSession.purpose === 'remedial') {
        windowCheckedAt = new Date();
        if (currentSession.startedAt && windowCheckedAt < currentSession.startedAt)
          throw new ConflictException('Remedial belum dibuka.');
        deadlineAt = remedialWorkDeadline(currentSession, currentResponse?.startedAt ?? windowCheckedAt);
        if (deadlineAt && windowCheckedAt >= deadlineAt)
          throw new ConflictException('Waktu remedial telah berakhir.');
      }
      if (currentResponse?.submittedAt) {
        throw new ConflictException('Anda sudah mengirimkan jawaban untuk sesi ini');
      }
      const resume = currentResponse?.startedAt && ['active', 'completed'].includes(currentSession.status);
      if (!resume && currentSession.status !== 'active') {
        throw new ConflictException('Sesi tidak aktif — tidak bisa dimulai');
      }
      if (
        !resume && currentSession.purpose === 'remedial' &&
        currentAccess.remedialParticipantStatus !== 'assigned'
      ) {
        throw new ConflictException('Status peserta remedial tidak dapat memulai pengerjaan baru');
      }

      // The publication transaction can replace the draft questions while a start is queued.
      const questions = parseSnapshotQuestions(currentSession.questions);
      assertSecureStudentQuestions(questions);
      const lockedIds = new Set(continuation?.lockedIds ?? []);
      const visibleQuestions = questions.filter(question => !lockedIds.has(question.id));
      const snapshot = { questions: visibleQuestions, durationMinutes: currentSession.durationMinutes, deadlineAt,
        lockedAnswerCount: lockedIds.size };
      const visibleAnswers = (answers: Prisma.JsonValue) => lockedIds.size
        ? Object.fromEntries(Object.entries((answers ?? {}) as AssessmentAnswerMap).filter(([id]) => !lockedIds.has(id)))
        : answers;
      if (resume) return { ...currentResponse, answers: visibleAnswers(currentResponse.answers ?? {}), ...snapshot };

      if (!scheduled) await this.assertWritablePeriodInTransaction(tx, currentSession);
      const questionOrder = currentSession.randomizeOrder
        ? shuffleQuestionIds(visibleQuestions)
        : visibleQuestions.map((question) => question.id);
      const startedAt = windowCheckedAt ?? new Date();
      const created = await tx.assessmentResponse.create({
        data: {
          sessionId,
          studentId: student.id,
          startedAt,
          submittedAt: null,
          questionOrder,
          answers: {},
        },
        select: { id: true, startedAt: true, questionOrder: true },
      });
      if (continuation) {
        if (!scheduled?.makeupOfSessionId) throw new ConflictException('Sesi asal lanjutan belum tersedia.');
        const seed = await seedContinuation(tx, student.id, scheduled.makeupOfSessionId, created.id, continuation);
        await tx.assessmentResponse.update({ where: { id: created.id }, data: {
          answers: seed, answeredCount: countSavedAnswers(seed),
        } });
      }
      if (currentAccess.remedialParticipantId) {
        const participant = await tx.remedialParticipant.updateMany({
          where: { id: currentAccess.remedialParticipantId, status: 'assigned' },
          data: { status: 'in_progress', startedAt },
        });
        if (participant.count !== 1) {
          throw new ConflictException('Status peserta remedial berubah; mulai ulang ditolak');
        }
      }
      return {
        ...created,
        submittedAt: null,
        answers: {},
        clientRevision: 0,
        lastMutationId: null,
        ...snapshot,
      };
    });

    const questionsForStudent = orderSnapshotForAttempt(response.questions, response.questionOrder).map(
      sanitizeQuestionForStudent,
    );

    return {
      responseId: response.id,
      startedAt: response.startedAt,
      durationMinutes: response.durationMinutes,
      lockedAnswerCount: response.lockedAnswerCount,
      deadlineAt: response.deadlineAt,
      serverNow: new Date(),
      answers: response.answers ?? {},
      revision: response.clientRevision,
      mutationId: response.lastMutationId,
      questions: questionsForStudent,
    };
  }


  async uploadAnswerPhoto(sessionId: string, questionId: string, photoId: string,
    deviceId: string | undefined, body: unknown, mime: string, user: AuthUser) {
    const photo = validateQuestionMedia(body, mime);
    const digest = createHash('sha256').update(photo.bytes).digest('hex');
    return this.writeAdmission.run(user.keycloakId, () => this.prisma.$transaction(async (tx) => {
      const session = await tx.assessmentSession.findUnique({
        where: { id: sessionId },
        select: { id: true, status: true, purpose: true, classId: true, academicYear: true, semester: true,
          durationMinutes: true, dueAt: true, questions: true, examSchedule: { select: examAccessSelect } },
      });
      if (!session) throw new NotFoundException('Sesi asesmen tidak ditemukan');
      const student = await tx.student.findFirst({
        where: { deletedAt: null, status: 'active',
          user: { keycloakId: user.keycloakId, role: 'SISWA', deletedAt: null, isActive: true } },
        select: { id: true, classId: true },
      });
      if (!student) throw new NotFoundException('Profil siswa tidak ditemukan');
      await this.assertStudentCanAccessSession(session, student, tx);
      const question = parseSnapshotQuestions(session.questions).find((item) => item.id === questionId);
      if (question?.type !== 'essay' || !question.allowAnswerPhotos)
        throw new NotFoundException('Foto tidak tersedia untuk soal ini');
      await this.academicPeriod.assertWritablePeriodWithSharedCutoverLock(tx, session);
      const device = session.examSchedule
        ? await authorizeExamDevice(tx, sessionId, student.id, deviceId, false) : undefined;
      if (continuationRead(device?.continuationSnapshot)?.lockedIds.includes(questionId))
        throw new ConflictException('Jawaban sesi asal sudah terkunci.');
      // Serialize photo quota and final submission on this attempt, never across the class.
      const [response] = await tx.$queryRaw<Array<{ id: string; startedAt: Date | null; submittedAt: Date | null }>>`
        SELECT id, started_at AS "startedAt", submitted_at AS "submittedAt"
        FROM academic.assessment_responses WHERE session_id = ${sessionId}::uuid AND student_id = ${student.id}::uuid
        FOR UPDATE`;
      if (!response?.startedAt) throw new ConflictException('Mulai asesmen terlebih dahulu');
      const permissions = this.permissions;
      if (!permissions || !await permissions.hasFreshPermission(user.keycloakId, 'lms.progress.manage', tx))
        throw new ForbiddenException('Izin mengerjakan tidak lagi tersedia.');
      const existing = await tx.assessmentAnswerPhoto.findFirst({
        where: { id: photoId, responseId: response.id, questionId }, select: { digest: true },
      });
      if (existing) {
        if (existing.digest !== digest) throw new ConflictException('Foto berbeda dari unggahan sebelumnya');
        return { id: photoId };
      }
      const live = await tx.assessmentSession.findUnique({ where: { id: sessionId },
        select: { status: true, durationMinutes: true, dueAt: true, examSchedule: { select: examAccessSelect } } });
      if (live?.status !== 'active' || response.submittedAt) throw new ConflictException('Pengerjaan telah ditutup');
      if (Boolean(live.examSchedule) !== Boolean(session.examSchedule))
        throw new ConflictException('Jadwal berubah. Muat ulang ujian sebelum melampirkan foto.');
      const now = new Date();
      if (live.examSchedule) {
        assertExamWindow(live.examSchedule, now, false);
        if (!live.durationMinutes || now >= examDeadline(
          live.examSchedule.closesAt, response.startedAt, live.durationMinutes, device?.extraMinutes ?? 0,
        )) throw new ConflictException('Waktu ujian habis; foto baru tidak diterima');
      } else if ((live.dueAt && now >= live.dueAt)
        || (live.durationMinutes && now.getTime() >= response.startedAt.getTime() + live.durationMinutes * 60_000)) {
        throw new ConflictException('Waktu ujian habis; foto baru tidak diterima');
      }
      const count = await tx.assessmentAnswerPhoto.count({ where: { responseId: response.id } });
      if (count >= 24) throw new ConflictException('Batas penyimpanan foto untuk pengerjaan ini tercapai');
      await tx.assessmentAnswerPhoto.create({
        data: { id: photoId, responseId: response.id, questionId, digest,
          bytes: photo.bytes, contentType: photo.contentType },
        select: { id: true },
      }).catch((error: unknown) => {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')
          throw new ConflictException('Referensi foto sudah dipakai');
        throw error;
      });
      return { id: photoId };
    }));
  }

  async readAnswerPhoto(sessionId: string, photoId: string, user: AuthUser) {
    const asStudent = user.roles.includes('SISWA');
    const session = await this.prisma.assessmentSession.findUnique({
      where: { id: sessionId }, select: { id: true, teacherId: true, classId: true, purpose: true },
    });
    if (!session) throw new NotFoundException('Foto jawaban tidak tersedia');
    const student = asStudent ? await this.resolveStudent(user.keycloakId) : null;
    if (student) await this.assertStudentCanAccessSession(session, student);
    if (!student && !this.isReviewer(user) && session.teacherId !== await this.resolveTeacherId(user.keycloakId))
      throw new NotFoundException('Foto jawaban tidak tersedia');
    const photo = await this.prisma.assessmentAnswerPhoto.findFirst({
      where: { id: photoId, response: { sessionId, ...(student ? { studentId: student.id } : {
        submittedAt: { not: null },
        OR: [{ lateSubmissionStatus: null }, { lateSubmissionStatus: 'accepted' }],
      }) } },
      select: { bytes: true, contentType: true, questionId: true, response: { select: { answers: true } } },
    });
    const answer = photo ? (photo.response.answers as unknown as AssessmentAnswerMap | null)?.[photo.questionId] : null;
    if (!photo || (!student && !(answer?.type === 'essay' && answer.photoIds?.includes(photoId))))
      throw new NotFoundException('Foto jawaban tidak tersedia');
    return { bytes: photo.bytes, contentType: photo.contentType };
  }

  private async assertAnswerPhotos(tx: Prisma.TransactionClient, responseId: string,
    answers: AssessmentAnswerMap, questions: StoredQuestionSnapshot[]) {
    const expected = Object.entries(answers).flatMap(([questionId, answer]) => answer.type === 'essay'
      ? (answer.photoIds ?? []).map((id) => ({ id, questionId })) : []);
    if (!expected.length) return;
    if (expected.length > 24 || expected.some(({ questionId }) => !questions.some(
      (question) => question.id === questionId && question.type === 'essay' && question.allowAnswerPhotos,
    ))) throw new BadRequestException('Foto tidak diizinkan pada satu atau beberapa soal');
    const photos = await tx.assessmentAnswerPhoto.findMany({
      where: { responseId, id: { in: expected.map(({ id }) => id) } }, select: { id: true, questionId: true },
    });
    const byId = new Map(photos.map(({ id, questionId }) => [id, questionId]));
    if (expected.some(({ id, questionId }) => byId.get(id) !== questionId))
      throw new BadRequestException('Foto belum tersimpan untuk soal dan pengerjaan ini');
  }

  async autosaveResponse(sessionId: string, dto: AutosaveResponseDto, user: AuthUser) {
    return this.writeAdmission.run(user.keycloakId, () =>
      this.autosaveResponseNow(sessionId, dto, user),
    );
  }

  private async autosaveResponseNow(sessionId: string, dto: AutosaveResponseDto, user: AuthUser) {
    const student = await this.resolveStudent(user.keycloakId);
    const session = await this.prisma.assessmentSession.findUnique({
      where: { id: sessionId },
      select: {
        id: true,
        status: true,
        purpose: true,
        classId: true,
        questions: true,
        durationMinutes: true,
        examSchedule: { select: examAccessSelect },
        academicYear: true,
        semester: true,
      },
    });
    if (!session) throw new NotFoundException('Sesi asesmen tidak ditemukan');
    if (session.status !== 'active') throw new ConflictException('Sesi tidak aktif');
    await this.assertStudentCanAccessSession(session, student);

    const questions = parseSnapshotQuestions(session.questions);
    validateAnswersForSnapshot(dto.answers as AssessmentAnswerMap, questions);

    const existing = await this.prisma.assessmentResponse.findUnique({
      where: { sessionId_studentId: { sessionId, studentId: student.id } },
      select: {
        id: true,
        startedAt: true,
        submittedAt: true,
        clientRevision: true,
        lastMutationId: true,
        lastSavedAt: true,
        answers: true,
      },
    });
    if (!existing?.startedAt) throw new ConflictException('Mulai asesmen terlebih dahulu');
    if (existing.submittedAt) throw new ConflictException('Jawaban sudah dikirim');
    if (
      !session.examSchedule && session.durationMinutes &&
      Date.now() > existing.startedAt.getTime() + (session.durationMinutes + 1) * 60_000
    ) {
      throw new ConflictException('Waktu pengerjaan telah habis; autosave tidak diterima');
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      // Different attempts can save concurrently while cutover remains fenced.
      // Response revision CAS below still protects overlapping tabs/requests.
      await this.academicPeriod.assertWritablePeriodWithSharedCutoverLock(tx, {
        academicYear: session.academicYear,
        semester: session.semester,
      });
      let continuation: ReturnType<typeof continuationRead> = null;
      if (session.examSchedule) {
        const participant = await authorizeExamDevice(tx, sessionId, student.id, dto.deviceId, false);
        continuation = continuationRead(participant.continuationSnapshot);
        const now = new Date();
        assertExamWindow(session.examSchedule, now, false);
        if (!session.durationMinutes || now >= examDeadline(
          session.examSchedule.closesAt, existing.startedAt!, session.durationMinutes, participant.extraMinutes,
        )) throw new ConflictException('Waktu ujian habis; penyimpanan baru tidak diterima.');
      }
      const answers = continuationAnswers(dto.answers, (existing.answers ?? {}) as AssessmentAnswerMap, continuation);
      await this.assertAnswerPhotos(tx, existing.id, answers, questions);
      return tx.assessmentResponse.updateMany({
        where: { id: existing.id, submittedAt: null, clientRevision: { lt: dto.revision } },
        data: {
          answers: answers as Prisma.InputJsonValue,
          answeredCount: countSavedAnswers(answers),
          clientRevision: dto.revision,
          lastMutationId: dto.mutationId,
          lastSavedAt: new Date(),
        },
      });
    });
    if (updated.count === 1)
      return { saved: true, superseded: false, revision: dto.revision, savedAt: new Date() };

    const current = await this.prisma.assessmentResponse.findUnique({
      where: { id: existing.id },
      select: { submittedAt: true, clientRevision: true, lastMutationId: true, lastSavedAt: true },
    });
    if (current?.submittedAt) throw new ConflictException('Jawaban sudah dikirim dari tab lain');
    return {
      saved: current?.clientRevision === dto.revision && current.lastMutationId === dto.mutationId,
      superseded:
        (current?.clientRevision ?? 0) > dto.revision ||
        (current?.clientRevision === dto.revision && current.lastMutationId !== dto.mutationId),
      revision: current?.clientRevision ?? existing.clientRevision,
      savedAt: current?.lastSavedAt ?? existing.lastSavedAt,
    };
  }

  async finalizeDueScheduledExams(): Promise<number> {
    const due = await this.prisma.$queryRaw<{ id: string; sessionId: string }[]>`
      SELECT r.id, r.session_id AS "sessionId"
      FROM academic.exam_schedules e
      JOIN academic.assessment_sessions a ON a.id = e.session_id
      JOIN academic.assessment_responses r ON r.session_id = a.id
      JOIN academic.exam_participants p ON p.session_id = r.session_id AND p.student_id = r.student_id
      WHERE e.published_at IS NOT NULL AND e.cancelled_at IS NULL AND a.status = 'active'
        AND r.started_at IS NOT NULL AND r.submitted_at IS NULL
        AND LEAST(e.closes_at, r.started_at + ((a.duration_minutes + p.extra_minutes) * INTERVAL '1 minute')) <= now()
      ORDER BY e.closes_at, r.id
      LIMIT 40`;
    const groups = new Map<string, string[]>();
    for (const row of due) {
      const existing = groups.get(row.sessionId) ?? [];
      existing.push(row.id);
      groups.set(row.sessionId, existing);
    }
    let total = 0;
    for (const [sessionId, ids] of groups) {
      total += await this.prisma.$transaction(async (tx) => {
        const [lock] = await tx.$queryRaw<{ acquired: boolean }[]>(Prisma.sql`
          SELECT pg_try_advisory_xact_lock(hashtextextended(${'assessment-session:' + sessionId}, 0)) AS acquired`);
        if (!lock?.acquired) return 0;
        const current = await tx.assessmentSession.findUnique({ where: { id: sessionId }, select: {
          status: true, academicYear: true, semester: true, durationMinutes: true, questions: true,
          examSchedule: { select: examAccessSelect }, program: { select: profileProgramSelect },
        } });
        const window = current?.examSchedule;
        if (!window?.publishedAt || window.cancelledAt || !current?.durationMinutes || current.status !== 'active') return 0;
        await this.academicPeriod.assertWritablePeriodWithSharedCutoverLock(tx, current);
        // Use the same participant-row fence as autosave and device rebind. Read
        // the saved revision only after acquiring those rows, in stable order.
        const locked = await tx.$queryRaw<{ studentId: string; extraMinutes: number }[]>(Prisma.sql`
          SELECT p.student_id AS "studentId", p.extra_minutes AS "extraMinutes"
          FROM academic.exam_participants p
          JOIN academic.assessment_responses r ON r.session_id = p.session_id AND r.student_id = p.student_id
          WHERE p.session_id = ${sessionId}::uuid
            AND r.id IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))})
          ORDER BY p.student_id
          FOR UPDATE OF p`);
        const pending = await tx.assessmentResponse.findMany({
          where: { id: { in: ids }, submittedAt: null, startedAt: { not: null } },
          select: { id: true, studentId: true, startedAt: true, answers: true, clientRevision: true },
        });
        const extra = new Map(locked.map((row) => [row.studentId, row.extraMinutes]));
        const questions = parseSnapshotQuestions(current.questions);
        let finalized = 0;
        for (const attempt of pending) {
          const added = extra.get(attempt.studentId);
          if (added === undefined || !attempt.startedAt) continue;
          const deadline = examDeadline(window.closesAt, attempt.startedAt, current.durationMinutes, added);
          if (deadline > new Date()) continue;
          const result = scoreAnswers((attempt.answers ?? {}) as AssessmentAnswerMap, questions);
          const write = await tx.assessmentResponse.updateMany({ where: {
            id: attempt.id, submittedAt: null, clientRevision: attempt.clientRevision,
          }, data: { submittedAt: deadline, score: current.program?.kind.category === 'profile' ? null : result.score,
            itemScores: result.itemScores as Prisma.InputJsonValue,
            timeSpentSec: Math.floor((deadline.getTime() - attempt.startedAt.getTime()) / 1_000) } });
          if (write.count) {
            await tx.auditLog.create({ data: {
              actorRoles: [], action: 'exam.finalize.deadline', resourceType: 'AssessmentResponse',
              resourceId: attempt.id, method: 'WORKER', path: '/exam-schedule/finalize',
              statusCode: 200, outcome: 'success',
              metadata: { sessionId, revision: attempt.clientRevision, from: 'working', to: 'submitted', deadline: deadline.toISOString() },
            } });
            finalized++;
          }
        }
        return finalized;
      });
    }
    return total;
  }

  async recordRuntimeSignal(sessionId: string, dto: AssessmentRuntimeSignalDto, user: AuthUser) {
    const student = await this.resolveStudent(user.keycloakId);
    const response = await this.prisma.assessmentResponse.findUnique({
      where: { sessionId_studentId: { sessionId, studentId: student.id } },
      select: { id: true, submittedAt: true },
    });
    if (!response) throw new ConflictException('Tidak ada pengerjaan asesmen');

    const receivedAt = new Date();
    if (dto.type === 'heartbeat') {
      const updated = await this.prisma.assessmentResponse.updateMany({
        where: { id: response.id, submittedAt: null },
        data: { lastHeartbeatAt: receivedAt },
      });
      return {
        recorded: updated.count === 1,
        closed: updated.count === 0,
        delayed: false,
        type: dto.type,
        receivedAt,
      };
    }

    return this.prisma.$transaction(async (tx) => {
      const activeUpdate = await tx.assessmentResponse.updateMany({
        where: { id: response.id, submittedAt: null },
        data: { lastHeartbeatAt: receivedAt },
      });
      let delayed = false;
      if (activeUpdate.count === 0) {
        const closed = await tx.assessmentResponse.findUnique({
          where: { id: response.id },
          select: { submittedAt: true },
        });
        if (!closed?.submittedAt) {
          throw new ConflictException('Status pengerjaan berubah; sinyal tidak direkam');
        }
        delayed = true;
      }
      await tx.assessmentIntegrityEvent.createMany({
        data: [
          {
            responseId: response.id,
            clientEventId: dto.eventId,
            type: dto.type,
            occurredAt: new Date(dto.occurredAt),
            receivedAfterSubmit: delayed,
          },
        ],
        skipDuplicates: true,
      });
      return { recorded: true, closed: delayed, delayed, type: dto.type, receivedAt };
    });
  }

  /** SISWA submit jawaban untuk sesi active di kelasnya. U2 Wave 1: timer enforcement. */
  async submitResponse(sessionId: string, dto: SubmitResponseDto, user: AuthUser) {
    return this.writeAdmission.run(user.keycloakId, () =>
      this.submitResponseNow(sessionId, dto, user),
    );
  }

  private async submitResponseNow(sessionId: string, dto: SubmitResponseDto, user: AuthUser) {
    const submittedSignals = dto.signals ?? [];
    const student = await this.resolveStudent(user.keycloakId);
    const accessSession = await this.prisma.assessmentSession.findUnique({
      where: { id: sessionId },
      select: {
        id: true,
        status: true,
        purpose: true,
        classId: true,
        questions: true,
        durationMinutes: true,
        dueAt: true,
        completedAt: true,
        academicYear: true,
        semester: true,
      },
    });
    if (!accessSession) throw new NotFoundException('Sesi asesmen tidak ditemukan');
    if (accessSession.status !== 'active' && accessSession.status !== 'completed') {
      throw new ConflictException('Sesi tidak aktif — tidak menerima respons');
    }
    const { remedialParticipantId } = await this.assertStudentCanAccessSession(
      accessSession,
      student,
    );

    return this.prisma.$transaction(async (tx) => {
      await this.lockAssessmentSession(tx, sessionId);
      const session = await tx.assessmentSession.findUnique({
        where: { id: sessionId },
        select: {
          id: true,
          status: true,
          purpose: true,
          classId: true,
          questions: true,
          durationMinutes: true,
          dueAt: true,
          completedAt: true,
          academicYear: true,
          semester: true,
          examSchedule: { select: examAccessSelect },
          program: { select: profileProgramSelect },
        },
      });
      if (!session) throw new NotFoundException('Sesi asesmen tidak ditemukan');
      if (session.status !== 'active' && session.status !== 'completed') {
        throw new ConflictException('Sesi tidak aktif — tidak menerima respons');
      }

      const existing = await tx.assessmentResponse.findUnique({
        where: { sessionId_studentId: { sessionId, studentId: student.id } },
        select: {
          id: true,
          startedAt: true,
          submittedAt: true,
          score: true,
          timeSpentSec: true,
          answers: true,
          itemScores: true,
          clientRevision: true,
          lastMutationId: true,
          lateSubmissionStatus: true,
          lateMutationId: true,
          lateSubmittedAt: true,
        },
      });
      const scheduled = session.examSchedule;
      let extraMinutes = 0;
      let continuation: ReturnType<typeof continuationRead> = null;
      if (scheduled) {
        await this.academicPeriod.assertWritablePeriodWithSharedCutoverLock(tx, session);
        const participant = await authorizeExamDevice(tx, sessionId, student.id, dto.deviceId, false);
        extraMinutes = participant.extraMinutes;
        continuation = continuationRead(participant.continuationSnapshot);
        assertExamWindow(scheduled, new Date(), false);
      }
      if (existing?.submittedAt) {
        const matchesNormal = existing.lastMutationId === dto.mutationId;
        const matchesLate = existing.lateMutationId === dto.mutationId;
        if (!matchesNormal && !matchesLate) {
          throw new ConflictException('Anda sudah mengirimkan jawaban untuk sesi ini');
        }
        await tx.assessmentIntegrityEvent.createMany({
          data: submittedSignals.map((signal) => ({
            responseId: existing.id,
            clientEventId: signal.eventId,
            type: signal.type,
            occurredAt: new Date(signal.occurredAt),
            receivedAfterSubmit: true,
          })),
          skipDuplicates: true,
        });
        return session.program?.kind.category === 'profile' ? { ...existing, itemScores: null } : existing;
      }
      if (!existing?.startedAt) throw new ConflictException('Mulai asesmen terlebih dahulu');

      const now = new Date();
      const questions = parseSnapshotQuestions(session.questions);
      validateAnswersForSnapshot(dto.answers as AssessmentAnswerMap, questions);
      const answers = continuationAnswers(dto.answers, (existing.answers ?? {}) as AssessmentAnswerMap, continuation);
      await this.assertAnswerPhotos(tx, existing.id, answers, questions);
      if (dto.revision < existing.clientRevision) {
        throw new ConflictException('Jawaban versi lama tidak dapat dikirim');
      }
      const timeSpentSec = Math.round((now.getTime() - existing.startedAt.getTime()) / 1000);
      const durationDeadline = scheduled && session.durationMinutes
        ? examDeadline(effectiveExamClose(scheduled.closesAt, session.dueAt), existing.startedAt, session.durationMinutes, extraMinutes)
        : session.durationMinutes
        ? new Date(existing.startedAt.getTime() + (session.durationMinutes + 1) * 60_000)
        : null;
      const isLate =
        (durationDeadline ? (scheduled ? now >= durationDeadline : now > durationDeadline) : false) ||
        (session.dueAt ? now > session.dueAt : false) ||
        session.status === 'completed' ||
        Boolean(session.completedAt);

      if (scheduled && isLate) {
        throw new ConflictException({ code: 'EXAM_DEADLINE',
          message: 'Waktu ujian telah habis. Server menilai revisi yang terakhir dikonfirmasi.' });
      }

      if (!scheduled) await this.assertWritablePeriodInTransaction(tx, session);

      if (isLate) {
        const updated = await tx.assessmentResponse.updateMany({
          where: {
            id: existing.id,
            submittedAt: null,
            OR: [
              { clientRevision: { lt: dto.revision } },
              { clientRevision: dto.revision, lastMutationId: dto.mutationId },
              { clientRevision: 0, lastMutationId: null },
            ],
          },
          data: {
            submittedAt: now,
            timeSpentSec,
            clientRevision: dto.revision,
            lastMutationId: dto.mutationId,
            lastSavedAt: now,
            lastHeartbeatAt: now,
            lateSubmissionStatus: 'pending',
            lateAnswers: dto.answers as Prisma.InputJsonValue,
            answeredCount: countSavedAnswers(dto.answers),
            lateRevision: dto.revision,
            lateMutationId: dto.mutationId,
            lateSubmittedAt: now,
          },
        });
        if (updated.count !== 1) {
          throw new ConflictException('Jawaban berubah di tab lain; muat ulang sebelum mengirim');
        }
        await tx.assessmentIntegrityEvent.createMany({
          data: [
            ...submittedSignals.map((signal) => ({
              responseId: existing.id,
              clientEventId: signal.eventId,
              type: signal.type,
              occurredAt: new Date(signal.occurredAt),
              receivedAfterSubmit: false,
            })),
            {
              responseId: existing.id,
              clientEventId: dto.mutationId,
              type: 'offline_submit_review_required',
              occurredAt: now,
              receivedAfterSubmit: false,
            },
          ],
          skipDuplicates: true,
        });
        return tx.assessmentResponse.findUniqueOrThrow({
          where: { id: existing.id },
          select: {
            id: true,
            sessionId: true,
            score: true,
            submittedAt: true,
            startedAt: true,
            timeSpentSec: true,
            lateSubmissionStatus: true,
            lateSubmittedAt: true,
          },
        });
      }

      const previousItemScores = Array.isArray(existing.itemScores)
        ? (existing.itemScores as unknown as AssessmentItemScore[])
        : [];
      const scored = scoreAnswers(
        answers,
        questions,
        previousItemScores,
      );
      const updated = await tx.assessmentResponse.updateMany({
        where: {
          id: existing.id,
          submittedAt: null,
          OR: [
            { clientRevision: { lt: dto.revision } },
            { clientRevision: dto.revision, lastMutationId: dto.mutationId },
            { clientRevision: 0, lastMutationId: null },
          ],
        },
        data: {
          answers: answers as Prisma.InputJsonValue,
          answeredCount: countSavedAnswers(answers),
          submittedAt: now,
          timeSpentSec,
          score: session.program?.kind.category === 'profile' ? null : scored.score,
          itemScores: scored.itemScores as Prisma.InputJsonValue,
          clientRevision: dto.revision,
          lastMutationId: dto.mutationId,
          lastSavedAt: now,
          lastHeartbeatAt: now,
        },
      });
      if (updated.count !== 1) {
        throw new ConflictException('Jawaban berubah di tab lain; muat ulang sebelum mengirim');
      }
      await tx.assessmentIntegrityEvent.createMany({
        data: submittedSignals.map((signal) => ({
          responseId: existing.id,
          clientEventId: signal.eventId,
          type: signal.type,
          occurredAt: new Date(signal.occurredAt),
          receivedAfterSubmit: false,
        })),
        skipDuplicates: true,
      });
      if (remedialParticipantId) {
        const participantUpdated = await tx.remedialParticipant.updateMany({
          where: { id: remedialParticipantId, status: { in: ['assigned', 'in_progress'] } },
          data: { status: 'submitted', submittedAt: now, rawScore: scored.score },
        });
        if (participantUpdated.count !== 1) {
          throw new ConflictException('Peserta remedial sudah diproses');
        }
      }
      return tx.assessmentResponse.findUniqueOrThrow({
        where: { id: existing.id },
        select: {
          id: true,
          sessionId: true,
          score: true,
          itemScores: session.program?.kind.category !== 'profile',
          submittedAt: true,
          startedAt: true,
          timeSpentSec: true,
        },
      });
    });
  }

  /** GURU pemilik / KS: putuskan kandidat submit offline yang diterima setelah batas waktu. */
  async reviewLateSubmission(
    sessionId: string,
    responseId: string,
    dto: ReviewLateSubmissionDto,
    user: AuthUser,
  ) {
    const session = await this.prisma.assessmentSession.findUnique({
      where: { id: sessionId },
      select: {
        id: true,
        teacherId: true,
        title: true,
        type: true,
        status: true,
        purpose: true,
        moduleId: true,
        classId: true,
        academicYear: true,
        semester: true,
        questions: true,
        gradeTarget: true,
        module: { select: { subject: true, teacherId: true } },
        teachingAssignment: { select: { id: true, classId: true, subject: true, teacherId: true, academicYear: true } },
        examSchedule: { select: { makeupOfSessionId: true } },
        program: { select: programGradeSelect },
      },
    });
    if (!session) throw new NotFoundException('Sesi asesmen tidak ditemukan');
    await this.assertProfileResultAccess(session.program, user);
    if (!this.isReviewer(user)) {
      const teacherId = await this.resolveTeacherId(user.keycloakId);
      if (session.teacherId !== teacherId) throw new ForbiddenException('Bukan sesi Anda');
    }

    const reviewedAt = new Date();
    const result = await this.prisma.$transaction(async (tx) => {
      await this.lockAssessmentSession(tx, sessionId);
      const currentSession = await tx.assessmentSession.findUnique({
        where: { id: sessionId },
        select: { status: true, questions: true },
      });
      if (!currentSession) throw new NotFoundException('Sesi asesmen tidak ditemukan');
      await this.assertWritablePeriodInTransaction(tx, {
        academicYear: session.academicYear,
        semester: session.semester,
      });
      if (session.purpose === 'remedial') {
        if (!this.permissions) throw new ForbiddenException('Izin tinjauan remedial tidak dapat diverifikasi.');
        await assertFreshMutationAuthority(tx, this.permissions, user.keycloakId, 'lms.own.manage', ['GURU', 'KEPALA_SEKOLAH']);
        if (!this.isReviewer(user)) {
          if (!session.teachingAssignment) throw new ConflictException('Penugasan remedial tidak ditemukan');
          await this.assertRemedialManageAssignment(session.teachingAssignment, user, tx);
        }
        if (currentSession.status !== 'active' && currentSession.status !== 'completed') {
          throw new ConflictException('Sesi remedial tidak menerima tinjauan kiriman.');
        }
      }
      const locked = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        SELECT "id"
        FROM "academic"."assessment_responses"
        WHERE "id" = ${responseId}::uuid
          AND "session_id" = ${sessionId}::uuid
        FOR UPDATE
      `);
      if (locked.length !== 1) throw new NotFoundException('Respons tidak ditemukan');

      const response = await tx.assessmentResponse.findUnique({
        where: { id: responseId },
        select: {
          id: true,
          sessionId: true,
          studentId: true,
          lateSubmissionStatus: true,
          lateAnswers: true,
          lateRevision: true,
          lateSubmittedAt: true,
        },
      });
      if (!response || response.sessionId !== sessionId) {
        throw new NotFoundException('Respons tidak ditemukan');
      }
      if (response.lateSubmissionStatus !== 'pending' || !response.lateAnswers) {
        throw new ConflictException('Kandidat terlambat sudah diputuskan atau tidak tersedia');
      }
      if (session.purpose === 'remedial' && !await tx.remedialParticipant.findFirst({
        where: { sessionId, studentId: response.studentId, status: { in: ['assigned', 'in_progress', 'submitted'] } },
        select: { id: true },
      })) throw new ConflictException('Peserta remedial tidak lagi dapat ditinjau.');

      let score: number | null = null;
      let itemScores: AssessmentItemScore[] | null = null;
      if (dto.decision === 'accept') {
        const questions = parseSnapshotQuestions(currentSession.questions);
        const answers = response.lateAnswers as unknown as AssessmentAnswerMap;
        validateAnswersForSnapshot(answers, questions, true);
        const scored = scoreAnswers(answers, questions, []);
        score = session.program?.kind.category === 'profile' ? null : scored.score;
        itemScores = scored.itemScores;
      }

      const updated = await tx.assessmentResponse.updateMany({
        where: { id: responseId, sessionId, lateSubmissionStatus: 'pending' },
        data:
          dto.decision === 'accept'
            ? {
                answers: response.lateAnswers as Prisma.InputJsonValue,
                answeredCount: countSavedAnswers(response.lateAnswers as unknown as AssessmentAnswerMap),
                score,
                itemScores: itemScores as unknown as Prisma.InputJsonValue,
                lateSubmissionStatus: 'accepted',
                lateReviewedAt: reviewedAt,
                lateReviewedBy: user.keycloakId,
                lateReviewNote: dto.note,
              }
            : {
                lateSubmissionStatus: 'rejected',
                lateReviewedAt: reviewedAt,
                lateReviewedBy: user.keycloakId,
                lateReviewNote: dto.note,
              },
      });
      if (updated.count !== 1) {
        throw new ConflictException('Kandidat terlambat telah diputuskan oleh pengguna lain');
      }

      await tx.assessmentIntegrityEvent.create({
        data: {
          responseId,
          clientEventId: randomUUID(),
          type: dto.decision === 'accept' ? 'offline_submit_accepted' : 'offline_submit_rejected',
          occurredAt: reviewedAt,
          receivedAfterSubmit: true,
        },
      });

      if (dto.decision === 'accept' && session.purpose === 'remedial') {
        await tx.remedialParticipant.updateMany({
          where: {
            sessionId,
            studentId: response.studentId,
            status: { in: ['assigned', 'in_progress'] },
          },
          data: { status: 'submitted', submittedAt: reviewedAt, rawScore: score },
        });
      }
      if (
        dto.decision === 'accept' &&
        currentSession.status === 'completed' &&
        session.purpose === 'regular'
      ) {
        await this.syncGradesForCompletedSession({
          ...session, teachingAssignmentId: session.teachingAssignment?.id,
        }, user, tx, { responseScope: { id: response.id, studentId: response.studentId } });
      }

      const reviewedResponse = await tx.assessmentResponse.findUniqueOrThrow({
        where: { id: responseId },
        select: {
          id: true,
          score: true,
          submittedAt: true,
          lateSubmissionStatus: true,
          lateSubmittedAt: true,
          lateReviewedAt: true,
          lateReviewNote: true,
        },
      });
      return {
        response: reviewedResponse,
        gradeSynced:
          dto.decision === 'accept' &&
          currentSession.status === 'completed' &&
          session.purpose === 'regular',
      };
    });
    if (result.gradeSynced) {
      this.runAssessmentOutboxWorker('completion');
    }
    return result.response;
  }

  /** Keep remedial results, analysis and monitor bound to the same eligible participants. */
  private responseScope(session: {
    id: string;
    purpose?: string;
  }): Prisma.AssessmentResponseWhereInput {
    return {
      sessionId: session.id,
      ...(session.purpose === 'remedial'
        ? {
            student: {
              remedialParticipants: {
                some: { sessionId: session.id, status: { not: 'cancelled' } },
              },
            },
          }
        : {}),
    };
  }

  private countParticipants(session: {
    id: string; purpose?: string; classId: string | null; examSchedule?: { makeupOfSessionId: string | null } | null;
    program?: { ownerId: string } | null;
  }) {
    if (session.purpose === 'remedial') {
      return this.prisma.remedialParticipant.count({
        where: { sessionId: session.id, status: { not: 'cancelled' } },
      });
    }
    if (session.examSchedule?.makeupOfSessionId || session.program) {
      return this.prisma.examParticipant.count({ where: { sessionId: session.id } });
    }
    return session.classId
      ? this.prisma.student.count({
          where: { classId: session.classId, deletedAt: null, status: 'active' },
        })
      : Promise.resolve(null);
  }

  private async assertProfileResultAccess(
    program: { ownerId: string; kind: { category: string } } | null | undefined,
    user: AuthUser, db: Prisma.TransactionClient = this.prisma, write = false,
  ) {
    if (program?.kind.category !== 'profile') return;
    const actor = await requireProgramStaff(db, user, write);
    if (actor.id !== program.ownerId || !this.permissions ||
        !(await programAuthority(db, this.permissions, user, actor)).counselor)
      throw new ForbiddenException('Respons Bakat dan Minat hanya tersedia bagi pengelola instrumen.');
  }

  private async assertSessionResultScope(
    session: Prisma.AssessmentSessionGetPayload<{ select: typeof assessmentMonitorAccessSelect }>,
    user: AuthUser,
  ): Promise<void> {
    if (this.isReviewer(user)) return;
    if (session.teacherId !== (await this.resolveTeacherId(user.keycloakId))) {
      throw new ForbiddenException('Bukan sesi Anda');
    }
    if (session.purpose === 'remedial') {
      if (!session.teachingAssignment) throw new ConflictException('Penugasan remedial tidak ditemukan');
      await this.assertRemedialManageAssignment(session.teachingAssignment, user);
    }
  }

  /** GURU pemilik / KS / SA: lihat semua respons untuk sesi (realtime monitor). */
  async getResults(sessionId: string, user: AuthUser) {
    const session = await this.prisma.assessmentSession.findUnique({
      where: { id: sessionId },
      select: {
        id: true,
        ...assessmentMonitorAccessSelect,
        classId: true,
        title: true,
        type: true,
        status: true,
        questions: true,
        examSchedule: { select: { makeupOfSessionId: true } },
        program: { select: { ownerId: true, ...profileProgramSelect } },
      },
    });
    if (!session) throw new NotFoundException('Sesi asesmen tidak ditemukan');
    await this.assertProfileResultAccess(session.program, user);

    await this.assertSessionResultScope(session, user);

    const [responses, classStudentCount, improvements] = await Promise.all([
      this.prisma.assessmentResponse.findMany({
        where: this.responseScope(session),
        orderBy: [{ submittedAt: 'desc' }],
        select: {
          id: true,
          score: true,
          submittedAt: true,
          startedAt: true,
          timeSpentSec: true, // U2 Wave 1
          studentId: true,
          answers: true,
          itemScores: true,
          lateSubmissionStatus: true,
          lateSubmittedAt: true,
          lateReviewedAt: true,
          lateReviewNote: true,
          student: { select: { nis: true, user: { select: { fullName: true } } } },
        },
      }),
      this.countParticipants(session),
      session.examSchedule?.makeupOfSessionId ? this.prisma.examParticipant.findMany({
        where: { sessionId, makeupSourceGradeId: { not: null } },
        select: { studentId: true, makeupGradeSnapshot: true,
          makeupSourceGrade: { select: { updatedAt: true, score: true } } },
      }) : [],
    ]);
    const improvementByStudent = new Map(improvements.map(row => [row.studentId, row]));

    const questions = parseSnapshotQuestions(session.questions);
    const submittedResponses = responses.filter(
      (response) =>
        response.submittedAt &&
        response.lateSubmissionStatus !== 'pending' &&
        response.lateSubmissionStatus !== 'rejected',
    );
    const pendingLateResponses = responses.filter(
      (response) => response.lateSubmissionStatus === 'pending',
    );
    const finalResponses = submittedResponses.filter(response =>
      response.score != null && !hasPendingManualScore(response.itemScores));
    const submitted = submittedResponses.length;
    const avgScore =
      finalResponses.length > 0
        ? Math.round(
            finalResponses.reduce((sum, r) => sum + (r.score ?? 0), 0) / finalResponses.length,
          )
        : null;
    const essayQuestions = questions.filter(
      (question): question is Extract<StoredQuestionSnapshot, { type: 'essay' }> =>
        question.type === 'essay',
    );

    return {
      session: { id: session.id, title: session.title, type: session.type, status: session.status },
      classStudentCount,
      submitted,
      pendingLateReviewCount: pendingLateResponses.length,
      finalCount: finalResponses.length,
      pendingManualCount: submittedResponses.length - finalResponses.length,
      avgScore,
      responses: responses.map((r) => {
        const improvement = improvementByStudent.get(r.studentId);
        const snapshot = improvement && parseMakeupGradeSnapshot(improvement.makeupGradeSnapshot);
        const official = improvement?.makeupSourceGrade;
        const ready = Boolean(r.submittedAt && r.score != null &&
          (r.lateSubmissionStatus === null || r.lateSubmissionStatus === 'accepted') &&
          !hasPendingManualScore(r.itemScores));
        const unchanged = snapshot && official && official.updatedAt.toISOString() ===
          (snapshot.applied?.gradeVersion ?? snapshot.originalGradeVersion) &&
          Number(official.score) === (snapshot.applied?.finalScore ?? snapshot.originalScore);
        const projected = snapshot && unchanged && ready && r.score != null
          ? makeupFinalScore(snapshot.originalScore, r.score, snapshot.kktp) : null;
        return {
        ...(snapshot ? { improvement: { original: snapshot.originalScore, threshold: snapshot.kktp,
          official: snapshot.applied?.finalScore ?? null, projected,
          ...(ready && !unchanged && { sourceChanged: true as const }) } } : {}),
        id: r.id,
        name: r.student.user.fullName,
        nis: r.student.nis,
        score: r.score,
        submittedAt: r.submittedAt,
        startedAt: r.startedAt, // U2 Wave 1
        timeSpentSec: r.timeSpentSec, // U2 Wave 1
        itemScores: r.itemScores,
        lateSubmissionStatus: r.lateSubmissionStatus,
        lateSubmittedAt: r.lateSubmittedAt,
        lateReviewedAt: r.lateReviewedAt,
        lateReviewNote: r.lateReviewNote,
        };
      }),
      essayCorrections: submittedResponses.flatMap((response) => {
        const answers = (response.answers ?? {}) as unknown as AssessmentAnswerMap;
        const itemScores = Array.isArray(response.itemScores)
          ? (response.itemScores as unknown as AssessmentItemScore[])
          : [];
        return essayQuestions.map((question) => {
          const itemScore = itemScores.find((item) => item.questionId === question.id);
          const answer = answers[question.id];
          return {
            responseId: response.id,
            questionId: question.id,
            studentName: response.student.user.fullName,
            nis: response.student.nis,
            body: question.body,
            rubric: question.rubric,
            answer: answer?.type === 'essay' ? answer.text : '',
            ...(answer?.type === 'essay' && answer.document ? { answerDocument: answer.document } : {}),
            ...(answer?.type === 'essay' && answer.photoIds?.length ? { answerPhotoIds: answer.photoIds } : {}),
            status: itemScore?.status ?? 'manual_pending',
            scorePct: itemScore?.scorePct ?? null,
          };
        });
      }),
    };
  }

  /** U2 Wave 2: GURU menilai essay dengan rubrik (per-criteria weighted scoring). */
  async gradeEssayResponse(
    sessionId: string,
    responseId: string,
    dto: GradeEssayDto,
    user: AuthUser,
  ) {
    // Verify session ownership
    const session = await this.prisma.assessmentSession.findUnique({
      where: { id: sessionId },
      select: {
        id: true,
        teacherId: true,
        title: true,
        type: true,
        status: true,
        purpose: true,
        moduleId: true,
        classId: true,
        academicYear: true,
        semester: true,
        questions: true,
        gradeTarget: true,
        module: { select: { subject: true, teacherId: true } },
        teachingAssignment: { select: { id: true, classId: true, subject: true, teacherId: true, academicYear: true } },
        examSchedule: { select: { makeupOfSessionId: true } },
        program: { select: programGradeSelect },
      },
    });
    if (!session) throw new NotFoundException('Sesi asesmen tidak ditemukan');
    await this.assertProfileResultAccess(session.program, user);

    if (!this.isReviewer(user)) {
      const teacherId = await this.resolveTeacherId(user.keycloakId);
      if (session.teacherId !== teacherId) throw new ForbiddenException('Bukan sesi Anda');
      const classId = session.classId;
      if (!classId && !session.program) throw new BadRequestException('Sesi asesmen wajib memiliki kelas');
      const subject = session.program?.package.subject ?? session.module?.subject ?? session.teachingAssignment?.subject;
      if (!subject) throw new ConflictException('Konteks mapel sesi tidak valid');
      if (classId) await this.assertTeachingScope(teacherId, subject, classId, session.academicYear, session.semester);
    }

    const question = parseSnapshotQuestions(session.questions).find((item) => item.id === dto.questionId);
    if (!question || question.type !== 'essay')
      throw new NotFoundException('Soal esai tidak ditemukan dalam snapshot sesi');
    const rubric = question.rubric;
    if (rubric.length === 0) {
      throw new ConflictException('Soal ini tidak memiliki rubrik penilaian');
    }
    if (session.purpose === 'remedial' && (
      Object.keys(dto.criteriaScores).length !== rubric.length ||
      rubric.some(({ id }) => !Object.hasOwn(dto.criteriaScores, id))
    )) throw new BadRequestException('Isi nilai seluruh kriteria esai remedial.');

    // Compute weighted total: sum(score * weight) / sum(maxScore * weight) * 100
    let weightedSum = 0;
    let maxWeightedSum = 0;
    const criteriaResults: Record<string, { score: number; weight: number; maxScore: number }> = {};

    for (const criteria of rubric) {
      const score = dto.criteriaScores[criteria.id] ?? 0;
      const weight = criteria.weight ?? 0;
      const maxScore = criteria.maxScore ?? 100;
      if (score > maxScore) {
        throw new BadRequestException(`Skor kriteria ${criteria.id} melebihi skor maksimal`);
      }
      weightedSum += score * weight;
      maxWeightedSum += maxScore * weight;
      criteriaResults[criteria.id] = { score, weight, maxScore };
    }

    const totalScore = maxWeightedSum > 0 ? Math.round((weightedSum / maxWeightedSum) * 100) : 0;

    const updated = await this.prisma.$transaction(async (tx) => {
      await this.lockAssessmentSession(tx, sessionId);
      const currentSession = await tx.assessmentSession.findUnique({
        where: { id: sessionId },
        select: { status: true, questions: true },
      });
      if (!currentSession) throw new NotFoundException('Sesi asesmen tidak ditemukan');
      const questions = parseSnapshotQuestions(currentSession.questions);
      const currentQuestion = questions.find((item) => item.id === dto.questionId);
      if (currentQuestion?.type !== 'essay') throw new ConflictException('Soal esai sudah berubah. Buka kembali koreksi.');
      await this.assertWritablePeriodInTransaction(tx, {
        academicYear: session.academicYear,
        semester: session.semester,
      });
      await this.assertProfileResultAccess(session.program, user, tx, true);
      if (session.purpose === 'remedial') {
        if (!this.permissions) throw new ForbiddenException('Izin koreksi remedial tidak dapat diverifikasi.');
        await assertFreshMutationAuthority(tx, this.permissions, user.keycloakId, 'lms.own.manage', ['GURU', 'KEPALA_SEKOLAH']);
        if (!this.isReviewer(user)) {
          if (!session.teachingAssignment) throw new ConflictException('Penugasan remedial tidak ditemukan');
          await this.assertRemedialManageAssignment(session.teachingAssignment, user, tx);
        }
      }
      const lockedRows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        SELECT "id"
        FROM "academic"."assessment_responses"
        WHERE "id" = ${responseId}::uuid
          AND "session_id" = ${sessionId}::uuid
        FOR UPDATE
      `);
      if (lockedRows.length === 0) throw new NotFoundException('Respons tidak ditemukan');

      // Re-read after locking so concurrent essay graders merge the latest scores.
      const response = await tx.assessmentResponse.findUnique({
        where: { id: responseId },
        select: {
          id: true,
          sessionId: true,
          studentId: true,
          answers: true,
          score: true,
          itemScores: true,
          submittedAt: true,
          lateSubmissionStatus: true,
        },
      });
      if (!response || response.sessionId !== sessionId) {
        throw new NotFoundException('Respons tidak ditemukan');
      }
      if (!response.submittedAt) throw new ConflictException('Respons belum dikirim');
      if (session.purpose === 'remedial') {
        if (currentSession.status !== 'active' && currentSession.status !== 'completed') {
          throw new ConflictException('Sesi remedial tidak menerima koreksi.');
        }
        const participant = await tx.remedialParticipant.findFirst({
          where: { sessionId, studentId: response.studentId, status: 'submitted' },
          select: { id: true },
        });
        if (!participant) throw new ConflictException('Pengerjaan remedial tidak lagi menunggu koreksi.');
      }
      if (
        response.lateSubmissionStatus === 'pending' ||
        response.lateSubmissionStatus === 'rejected'
      ) {
        throw new ConflictException('Respons terlambat harus diterima guru sebelum dapat dinilai');
      }

      const existingAnswers = (response.answers ?? {}) as unknown as AssessmentAnswerMap;
      const previousItemScores = Array.isArray(response.itemScores)
        ? (response.itemScores as unknown as AssessmentItemScore[])
        : [];
      const rubricScores = Object.fromEntries(
        Object.entries(criteriaResults).map(([id, value]) => [id, value.score]),
      );
      if (dto.expectedCriteriaScores !== undefined) {
        const stored = previousItemScores.find((item) => item.questionId === dto.questionId);
        if (stored?.status === 'manual_scored' && rubric.every(({ id }) =>
          Object.hasOwn(dto.criteriaScores, id) && stored.rubricScores?.[id] === rubricScores[id])) {
          return {
            response: { id: response.id, sessionId: response.sessionId, submittedAt: response.submittedAt,
              score: response.score, itemScores: response.itemScores },
            gradeSynced: false,
          };
        }
        const expected = dto.expectedCriteriaScores;
        const matchesExpected =
          expected === null
            ? !stored || stored.status === 'manual_pending'
            : stored?.status === 'manual_scored' &&
              rubric.every(
                ({ id }) =>
                  Object.hasOwn(expected, id) && stored.rubricScores?.[id] === expected[id],
              );
        if (!matchesExpected) {
          throw new ConflictException(
            'Nilai esai sudah berubah. Buka kembali koreksi untuk membaca hasil terbaru.',
          );
        }
      }
      const manualItem: AssessmentItemScore = {
        questionId: question.id,
        type: 'essay',
        status: 'manual_scored',
        points: Math.round(totalScore * currentQuestion.points) / 100,
        maxPoints: currentQuestion.points,
        scorePct: totalScore,
        rubricScores,
      };
      const nextItemScores = [
        ...previousItemScores.filter((item) => item.questionId !== dto.questionId),
        manualItem,
      ];
      const scored = scoreAnswers(existingAnswers, questions, nextItemScores);

      const updatedResponse = await tx.assessmentResponse.update({
        where: { id: responseId },
        data: {
          score: session.program?.kind.category === 'profile' ? null : scored.score,
          itemScores: scored.itemScores as Prisma.InputJsonValue,
        },
        select: {
          id: true,
          sessionId: true,
          score: true,
          itemScores: true,
          submittedAt: true,
        },
      });
      if (currentSession.status === 'completed' && session.purpose === 'regular') {
        await this.syncGradesForCompletedSession({
          ...session, teachingAssignmentId: session.teachingAssignment?.id,
        }, user, tx, { responseScope: { id: response.id, studentId: response.studentId } });
      }
      return {
        response: updatedResponse,
        gradeSynced: currentSession.status === 'completed' && session.purpose === 'regular',
      };
    });
    if (updated.gradeSynced) this.runAssessmentOutboxWorker('completion');
    return updated.response;
  }

  /** U2 Wave 3: Analisis Hasil — item analysis + score distribution + ketuntasan. */
  async getSessionAnalysis(sessionId: string, user: AuthUser) {
    const session = await this.prisma.assessmentSession.findUnique({
      where: { id: sessionId },
      select: {
        id: true,
        title: true,
        type: true,
        status: true,
        ...assessmentMonitorAccessSelect,
        questions: true,
        classId: true,
        academicYear: true,
        semester: true,
        module: { select: { subject: true, kktp: true } },
        program: { select: { ownerId: true, ...profileProgramSelect } },
      },
    });
    if (!session) throw new NotFoundException('Sesi asesmen tidak ditemukan');
    await this.assertProfileResultAccess(session.program, user);

    await this.assertSessionResultScope(session, user);

    // Fetch all submitted responses
    const responses = await this.prisma.assessmentResponse.findMany({
      where: { ...this.responseScope(session), submittedAt: { not: null } },
      select: {
        id: true,
        score: true,
        answers: true,
        itemScores: true,
        lateSubmissionStatus: true,
      },
    });
    const finalResponses = responses.filter((response) => {
      const itemScores = Array.isArray(response.itemScores)
        ? (response.itemScores as unknown as AssessmentItemScore[])
        : [];
      return (
        response.score != null &&
        response.lateSubmissionStatus !== 'pending' &&
        response.lateSubmissionStatus !== 'rejected' &&
        !itemScores.some((item) => item.status === 'manual_pending')
      );
    });

    const subject = session.module?.subject ?? session.teachingAssignment?.subject ?? null;
    const kktp = await resolveKktpThreshold(this.prisma, {
      moduleKktp: session.module?.kktp ?? null,
      subject,
      academicYear: session.academicYear,
      semester: session.semester,
    });

    const scores = finalResponses.map((r) => r.score ?? 0);
    const totalStudents = finalResponses.length;

    // Summary stats
    const avgScore =
      totalStudents > 0 ? Math.round(scores.reduce((a, b) => a + b, 0) / totalStudents) : 0;
    const minScore = totalStudents > 0 ? Math.min(...scores) : 0;
    const maxScore = totalStudents > 0 ? Math.max(...scores) : 0;
    const sortedScores = [...scores].sort((a, b) => a - b);
    const medianScore =
      totalStudents > 0
        ? totalStudents % 2 === 0
          ? Math.round(
              (sortedScores[totalStudents / 2 - 1]! + sortedScores[totalStudents / 2]!) / 2,
            )
          : sortedScores[Math.floor(totalStudents / 2)]!
        : 0;

    // Ketuntasan
    const tuntas = kktp.value === null ? 0 : scores.filter((s) => s >= kktp.value!).length;
    const ketuntasanPct =
      totalStudents > 0 && kktp.value !== null ? Math.round((tuntas / totalStudents) * 100) : 0;

    // Score distribution buckets
    const buckets = [
      { label: '0-50', min: 0, max: 50, count: 0 },
      { label: '51-60', min: 51, max: 60, count: 0 },
      { label: '61-70', min: 61, max: 70, count: 0 },
      { label: '71-80', min: 71, max: 80, count: 0 },
      { label: '81-90', min: 81, max: 90, count: 0 },
      { label: '91-100', min: 91, max: 100, count: 0 },
    ];
    for (const s of scores) {
      const bucket = buckets.find((b) => s >= b.min && s <= b.max);
      if (bucket) bucket.count++;
    }

    const questions = parseSnapshotQuestions(session.questions);
    const itemAnalysis = questions.map((question, idx) => {
      let correctCount = 0;
      let wrongCount = 0;
      let blankCount = 0;

      // For discrimination: arrays for point-biserial calculation
      const perQuestionCorrect: number[] = [];
      const totalScores: number[] = [];

      for (const r of finalResponses) {
        const answers = (r.answers ?? {}) as unknown as AssessmentAnswerMap;
        const studentAnswer = answers[question.id];
        const totalScore = r.score ?? 0;
        totalScores.push(totalScore);

        if (!studentAnswer) {
          blankCount++;
          perQuestionCorrect.push(0);
          continue;
        }

        const previousItemScores = Array.isArray(r.itemScores)
          ? (r.itemScores as unknown as AssessmentItemScore[])
          : [];
        const scored = scoreAnswers(
          { [question.id]: studentAnswer } as AssessmentAnswerMap,
          [question],
          previousItemScores,
        );
        const itemScore = scored.itemScores[0];
        if (!itemScore || itemScore.status === 'manual_pending' || itemScore.scorePct == null) {
          blankCount++;
          perQuestionCorrect.push(0);
        } else if (itemScore.points >= itemScore.maxPoints) {
          correctCount++;
          perQuestionCorrect.push(1);
        } else {
          wrongCount++;
          perQuestionCorrect.push(0);
        }
      }

      // Difficulty index = correctCount / totalResponses (0-1)
      const difficultyIndex =
        totalStudents > 0 ? Math.round((correctCount / totalStudents) * 100) / 100 : 0;

      // Discrimination index: point-biserial correlation
      // r_pb = (M1 - M0) / Sy * sqrt(p * q)
      const p = totalStudents > 0 ? correctCount / totalStudents : 0;
      const qProp = 1 - p;
      let discriminationIndex = 0;

      if (p > 0 && p < 1 && totalStudents > 1) {
        const correctScores = totalScores.filter((_, i) => perQuestionCorrect[i] === 1);
        const wrongScores = totalScores.filter((_, i) => perQuestionCorrect[i] === 0);
        const m1 =
          correctScores.length > 0
            ? correctScores.reduce((a, b) => a + b, 0) / correctScores.length
            : 0;
        const m0 =
          wrongScores.length > 0 ? wrongScores.reduce((a, b) => a + b, 0) / wrongScores.length : 0;

        // Standard deviation of total scores
        const meanY = totalScores.reduce((a, b) => a + b, 0) / totalStudents;
        const variance = totalScores.reduce((sum, y) => sum + (y - meanY) ** 2, 0) / totalStudents;
        const sy = Math.sqrt(variance);

        if (sy > 0) {
          discriminationIndex = Math.round(((m1 - m0) / sy) * Math.sqrt(p * qProp) * 100) / 100;
        }
      }

      return {
        questionIndex: idx,
        questionId: question.id,
        type: question.type,
        body: question.body,
        difficultyIndex,
        discriminationIndex,
        correctCount,
        wrongCount,
        blankCount,
      };
    });

    return {
      session: { id: session.id, title: session.title, type: session.type, status: session.status },
      summary: {
        totalStudents,
        avgScore,
        minScore,
        maxScore,
        medianScore,
        ketuntasanPct,
        tuntasCount: tuntas,
        belumTuntasCount: totalStudents - tuntas,
        kktpValue: kktp.value,
        kktpProvenance: kktp.provenance,
      },
      scoreDistribution: buckets.map((b) => ({ label: b.label, count: b.count })),
      itemAnalysis,
    };
  }

  /**
   * P2 (S-02): SSE realtime monitor — emits student-progress events every 3s.
   * Polls AssessmentResponse table and returns live KPIs + roster.
   * Same data shape as getResults but formatted for SSE event stream.
   */
  streamResults(sessionId: string, user: AuthUser): Observable<MessageEvent> {
    return new Observable<MessageEvent>((subscriber) => {
      let verified = false;
      let polling = false;
      let pollCount = 0;
      const maxPolls = 7_200;

      const assertSessionActive = async () => {
        if (
          user.sessionBinding &&
          (await this.prisma.auditLog.findUnique({
            where: { id: `session-logout-${user.sessionBinding}` },
            select: { id: true },
          }))
        )
          throw new UnauthorizedException('Sesi telah berakhir.');
      };
      const poll = async () => {
        if (subscriber.closed) return;
        await assertSessionActive();
        const session = await this.prisma.assessmentSession.findUnique({
          where: { id: sessionId },
          select: { id: true, classId: true, title: true, type: true, status: true,
            ...assessmentMonitorAccessSelect, examSchedule: { select: { makeupOfSessionId: true } } },
        });
        if (!session) throw new NotFoundException('Sesi asesmen tidak ditemukan');
        const recheckRemedial = session.purpose === 'remedial' && !this.isReviewer(user);
        if (!verified || recheckRemedial) {
          await this.assertSessionResultScope(session, user);
          verified = true;
        }
        if (subscriber.closed) return;

        const [responses, participantCount] = await Promise.all([
          this.prisma.assessmentResponse.findMany({
            where: this.responseScope(session),
            orderBy: [{ submittedAt: 'desc' }],
            select: {
              id: true,
              score: true,
              submittedAt: true,
              startedAt: true,
              timeSpentSec: true,
              itemScores: true,
              clientRevision: true,
              lastSavedAt: true,
              lastHeartbeatAt: true,
              lateSubmissionStatus: true,
              lateSubmittedAt: true,
              _count: {
                select: {
                  integrityEvents: {
                    where: { type: { in: [...ASSESSMENT_INTEGRITY_INCIDENT_TYPES] } },
                  },
                },
              },
              integrityEvents: {
                where: { type: { in: [...ASSESSMENT_INTEGRITY_INCIDENT_TYPES] } },
                orderBy: { receivedAt: 'desc' },
                take: 1,
                select: { type: true, receivedAt: true, receivedAfterSubmit: true },
              },
              student: { select: { nis: true, user: { select: { fullName: true } } } },
            },
          }),
          this.countParticipants(session),
        ]);
        const classStudentCount = participantCount ?? 0;

        const submitted = responses.filter(
          (r) =>
            r.submittedAt !== null &&
            r.lateSubmissionStatus !== 'pending' &&
            r.lateSubmissionStatus !== 'rejected',
        );
        const pendingLateReview = responses.filter((r) => r.lateSubmissionStatus === 'pending');
        const inProgress = responses.filter((r) => r.submittedAt === null);
        const notStarted = Math.max(0, classStudentCount - responses.length);

        const finalResponses = submitted.filter((response) => {
          const items = Array.isArray(response.itemScores)
            ? (response.itemScores as unknown as AssessmentItemScore[])
            : [];
          return response.score != null && !items.some((item) => item.status === 'manual_pending');
        });
        const finalIds = new Set(finalResponses.map((response) => response.id));
        const avgScore = finalResponses.length
          ? Math.round(
              finalResponses.reduce((sum, response) => sum + response.score!, 0) /
                finalResponses.length,
            )
          : null;

        const data = {
          sessionStatus: session.status,
          classStudentCount,
          selesai: submitted.length,
          pendingLateReview: pendingLateReview.length,
          sedang: inProgress.length,
          belum: notStarted,
          rata: avgScore,
          finalCount: finalResponses.length,
          pendingManualCount: submitted.length - finalResponses.length,
          roster: responses.map((r) => {
            const heartbeatAgeMs = r.lastHeartbeatAt
              ? Date.now() - r.lastHeartbeatAt.getTime()
              : null;
            const connectionStatus = r.submittedAt
              ? 'completed'
              : heartbeatAgeMs === null
                ? 'connecting'
                : heartbeatAgeMs <= 30_000
                  ? 'online'
                  : heartbeatAgeMs <= 60_000
                    ? 'stale'
                    : 'offline';
            const latestIncident = r.integrityEvents[0] ?? null;
            return {
              responseId: r.id,
              name: r.student.user.fullName,
              status:
                r.lateSubmissionStatus === 'pending'
                  ? 'Menunggu keputusan guru'
                  : r.lateSubmissionStatus === 'rejected'
                    ? 'Ditolak guru'
                    : r.submittedAt
                      ? finalIds.has(r.id)
                        ? 'Selesai'
                        : 'Menunggu koreksi'
                      : 'Sedang mengerjakan',
              nilai: finalIds.has(r.id) ? r.score : null,
              waktu: r.timeSpentSec
                ? `${Math.floor(r.timeSpentSec / 60)}m ${r.timeSpentSec % 60}s`
                : '—',
              revision: r.clientRevision,
              lastSavedAt: r.lastSavedAt,
              connectionStatus,
              incidentCount: r._count.integrityEvents,
              lastIncidentType: latestIncident?.type ?? null,
              lastIncidentAt: latestIncident?.receivedAt ?? null,
              lastIncidentDelayed: latestIncident?.receivedAfterSubmit ?? false,
              lateSubmissionStatus: r.lateSubmissionStatus,
              lateSubmittedAt: r.lateSubmittedAt,
            };
          }),
          // Also include students who haven't started
          notStartedNames: [] as string[], // would need class roster join
        };

        if (subscriber.closed) return;
        if (recheckRemedial) {
          const current = await this.prisma.assessmentSession.findUnique({
            where: { id: sessionId },
            select: assessmentMonitorAccessSelect,
          });
          if (!current || current.purpose !== 'remedial') {
            throw new ConflictException('Cakupan sesi remedial berubah');
          }
          await this.assertSessionResultScope(current, user);
        }
        await assertSessionActive();
        if (!subscriber.closed) subscriber.next({ data } as MessageEvent);
      };

      const runPoll = () => {
        if (polling || subscriber.closed) return;
        polling = true;
        void poll()
          .catch((error: unknown) => subscriber.error(error))
          .finally(() => { polling = false; });
      };
      runPoll();

      // Poll every 3 seconds
      const timer = setInterval(() => {
        pollCount++;
        if (pollCount > maxPolls) {
          clearInterval(timer);
          subscriber.complete();
          return;
        }
        runPoll();
      }, 3000);

      // Cleanup on unsubscribe
      return () => clearInterval(timer);
    });
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // W2-A-2: Submissions (tugas siswa) — agregasi dari AssessmentSession + Response.
  // Dipakai PenugasanGuru untuk menggantikan TUGAS_DATA + PENGUMPULAN hardcoded.
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * List tugas (= AssessmentSession) milik guru dengan statistik pengumpulan.
   * RBAC: GURU (own), SUPER_ADMIN, KEPALA_SEKOLAH.
   */
  async listRemedials(query: ListAssessmentSessionDto, user: AuthUser) {
    const ownTeacherId = await resolveOwnTeachingRead(this.prisma, user, query.scope);
    const filters: Prisma.AssessmentSessionWhereInput = {
      purpose: 'remedial',
      ...(query.status ? { status: query.status } : {}),
      ...(query.classId ? { classId: query.classId } : {}),
      ...(query.academicYear ? { academicYear: query.academicYear } : {}),
      ...(query.semester ? { semester: query.semester } : {}),
      ...(query.subject ? { teachingAssignment: { is: { subject: query.subject } } } : {}),
    };
    const skip = (query.page - 1) * query.limit;

    if (ownTeacherId)
      return this.pageRemedials({ ...filters, teacherId: ownTeacherId }, skip, query);
    if (this.isRemedialReviewer(user)) return this.pageRemedials(filters, skip, query);

    if (user.roles.includes('GURU')) {
      const teacherId = await this.resolveTeacherId(user.keycloakId);
      return this.pageRemedials({ ...filters, teacherId }, skip, query);
    }

    if (user.roles.includes('SISWA')) {
      const student = await this.resolveStudent(user.keycloakId);
      const result = await this.page(
        {
          ...filters,
          status: query.status ?? { in: ['active', 'completed'] as const },
          remedialParticipants: { some: { studentId: student.id, status: { not: 'cancelled' } } },
        },
        skip,
        query,
      );
      return {
        ...result,
        data: result.data.map((session) => this.sanitizeSessionForStudent(session)),
      };
    }

    throw new ForbiddenException('Akses ditolak');
  }

  async listRemedialCandidates(query: RemedialCandidatesQueryDto, user: AuthUser) {
    const teacherId = await this.resolveTeacherId(user.keycloakId);
    const activeAcademicYear = await this.resolveActiveAcademicYearCode();
    if (query.academicYear !== activeAcademicYear) {
      throw new ConflictException('Kandidat remedial hanya tersedia untuk tahun ajaran aktif');
    }
    const assignment = await this.prisma.teachingAssignment.findFirst({
      where: {
        classId: query.classId,
        subject: query.subject,
        academicYear: activeAcademicYear,
        class: { isActive: true },
        teacher: { deletedAt: null, user: { isActive: true, deletedAt: null } },
        teacherId,
      },
      select: { id: true, teacherId: true, classId: true, subject: true, academicYear: true },
    });
    if (!assignment)
      throw new ForbiddenException('TeachingAssignment tidak ditemukan untuk konteks remedial ini');
    await this.assertRemedialManageAssignment(assignment, user);

    const grades = await this.prisma.grade.findMany({
      where: {
        archivedAt: null,
        assignmentId: assignment.id,
        semester: query.semester,
        ...(query.type ? { type: query.type } : {}),
        remedialParticipants: {
          none: { status: { in: ['assigned', 'in_progress', 'submitted', 'passed'] } },
        },
        student: {
          deletedAt: null,
          ...(query.search
            ? {
                OR: [
                  { nis: { contains: query.search, mode: 'insensitive' } },
                  { user: { fullName: { contains: query.search, mode: 'insensitive' } } },
                ],
              }
            : {}),
        },
      },
      orderBy: [{ updatedAt: 'desc' }],
      select: {
        id: true,
        studentId: true,
        score: true,
        type: true,
        academicYear: true,
        semester: true,
        updatedAt: true,
        sourceAssessmentSessionId: true,
        assignment: { select: { subject: true } },
        student: { select: { nis: true, user: { select: { fullName: true } } } },
      },
    });

    const candidates: Array<{
      gradeId: string;
      studentId: string;
      studentName: string;
      nis: string;
      score: number;
      type: string;
      kktpValue: number;
      kktpProvenance: string;
      gradeUpdatedAt: Date;
    }> = [];
    for (const grade of grades) {
      const kktp = await this.resolveKktpForGrade(grade);
      const score = this.decimalToNumber(grade.score);
      if (score >= kktp.value) continue;
      candidates.push({
        gradeId: grade.id,
        studentId: grade.studentId,
        studentName: grade.student.user.fullName,
        nis: grade.student.nis,
        score,
        type: grade.type,
        kktpValue: kktp.value,
        kktpProvenance: kktp.source,
        gradeUpdatedAt: grade.updatedAt,
      });
    }

    const start = (query.page - 1) * query.limit;
    return {
      data: candidates.slice(start, start + query.limit),
      total: candidates.length,
      page: query.page,
      limit: query.limit,
    };
  }

  async createRemedialSession(dto: CreateRemedialSessionDto, user: AuthUser) {
    const opensAt = dto.opensAt ? new Date(dto.opensAt) : null;
    const dueAt = dto.dueAt ? new Date(dto.dueAt) : null;
    if (opensAt && (!dueAt || dueAt <= opensAt || opensAt < new Date() ||
      (dto.durationMinutes && +dueAt - +opensAt < dto.durationMinutes * 60_000))) {
      throw new BadRequestException('Tetapkan waktu buka yang akan datang dan waktu tutup dengan durasi yang cukup.');
    }
    const uniqueGradeIds = [...new Set(dto.sourceGradeIds)];
    if (uniqueGradeIds.length !== dto.sourceGradeIds.length) {
      throw new BadRequestException('Daftar nilai sumber remedial tidak boleh berulang');
    }
    const grades = await this.prisma.grade.findMany({
      where: { id: { in: uniqueGradeIds }, archivedAt: null },
      select: {
        id: true,
        studentId: true,
        score: true,
        type: true,
        semester: true,
        academicYear: true,
        updatedAt: true,
        sourceAssessmentSessionId: true,
        assignment: {
          select: { id: true, teacherId: true, classId: true, subject: true, academicYear: true },
        },
      },
    });
    if (grades.length !== uniqueGradeIds.length)
      throw new NotFoundException('Sebagian nilai sumber tidak ditemukan');

    const first = grades[0]!;
    for (const grade of grades) {
      if (
        grade.assignment.id !== first.assignment.id ||
        grade.semester !== first.semester ||
        grade.academicYear !== first.academicYear ||
        grade.type !== first.type
      ) {
        throw new BadRequestException(
          'Satu sesi remedial hanya boleh berasal dari satu konteks nilai yang sama',
        );
      }
    }
    await this.assertRemedialManageAssignment(first.assignment, user);
    const existingLineage = await this.prisma.remedialParticipant.findFirst({
      where: {
        sourceGradeId: { in: uniqueGradeIds },
        status: { in: ['assigned', 'in_progress', 'submitted', 'needs_retry'] },
      },
      select: { id: true, status: true },
    });
    if (existingLineage) {
      throw new ConflictException(
        existingLineage.status === 'needs_retry'
          ? 'Nilai sumber memiliki remedial belum lulus; gunakan aksi retry agar lineage tetap terlacak'
          : 'Nilai sumber masih memiliki sesi remedial terbuka',
      );
    }

    for (const grade of grades) {
      const kktp = await this.resolveKktpForGrade(grade);
      const sourceScore = this.decimalToNumber(grade.score);
      if (sourceScore >= kktp.value) {
        throw new ConflictException(
          'Nilai sumber sudah memenuhi KKTP sehingga tidak dapat dibuat remedial',
        );
      }
      await this.assertNoLockedReportForGrade({
        studentId: grade.studentId,
        academicYear: grade.academicYear,
        semester: grade.semester,
        assignment: { classId: grade.assignment.classId },
      });
    }

    return this.prisma.$transaction(async (tx) => {
      await this.acquireAcademicYearCutoverLock(tx);
      const period = await this.academicPeriod.assertWritablePeriodWithCutoverLock(tx, first);
      if (opensAt && dueAt) assertExamWindowWithinSemester({ opensAt, closesAt: dueAt }, period);
      await this.assertRemedialManageAssignment(first.assignment, user, tx);
      await this.lockGradeSnapshots(tx, grades);
      const freshGrades = await tx.grade.findMany({
        where: { id: { in: uniqueGradeIds }, archivedAt: null },
        select: {
          id: true,
          studentId: true,
          score: true,
          type: true,
          semester: true,
          academicYear: true,
          updatedAt: true,
          sourceAssessmentSessionId: true,
          assignment: {
            select: { id: true, teacherId: true, classId: true, subject: true, academicYear: true },
          },
        },
      });
      if (freshGrades.length !== uniqueGradeIds.length) {
        throw new ConflictException('Nilai sumber remedial berubah saat sesi dibuat');
      }
      const freshById = new Map(freshGrades.map((grade) => [grade.id, grade]));
      const firstFresh = freshById.get(first.id);
      if (!firstFresh)
        throw new ConflictException('Nilai sumber remedial berubah saat sesi dibuat');
      const transactionalParticipants: Prisma.RemedialParticipantCreateManyInput[] = [];
      for (const grade of grades) {
        const fresh = freshById.get(grade.id);
        if (
          !fresh ||
          fresh.updatedAt.getTime() !== grade.updatedAt.getTime() ||
          fresh.assignment.id !== first.assignment.id ||
          fresh.semester !== first.semester ||
          fresh.academicYear !== first.academicYear ||
          fresh.type !== first.type
        ) {
          throw new ConflictException(
            'Nilai sumber berubah saat sesi remedial dibuat; muat ulang kandidat',
          );
        }
        await this.assertNoLockedReportForGrade(
          {
            studentId: fresh.studentId,
            academicYear: fresh.academicYear,
            semester: fresh.semester,
            assignment: { classId: fresh.assignment.classId },
          },
          tx,
        );
        const kktp = await this.resolveKktpForGrade(fresh, tx);
        const sourceScore = this.decimalToNumber(fresh.score);
        if (sourceScore >= kktp.value) {
          throw new ConflictException(
            'Nilai sumber sudah memenuhi KKTP sehingga tidak dapat dibuat remedial',
          );
        }
        transactionalParticipants.push({
          sessionId: '00000000-0000-0000-0000-000000000000',
          studentId: fresh.studentId,
          sourceGradeId: fresh.id,
          sourceScore,
          sourceGradeUpdatedAt: fresh.updatedAt,
          kktpValue: kktp.value,
          kktpProvenance: kktp.source,
        });
      }
      // Exam planning and remedial creation both hold the academic-period cutover lock here.
      await assertNoOfficialMakeupForRemedial(tx, freshGrades);
      const txExistingLineage = await tx.remedialParticipant.findFirst({
        where: {
          sourceGradeId: { in: uniqueGradeIds },
          status: { in: ['assigned', 'in_progress', 'submitted', 'needs_retry'] },
        },
        select: { id: true, status: true },
      });
      if (txExistingLineage) {
        throw new ConflictException(
          txExistingLineage.status === 'needs_retry'
            ? 'Nilai sumber memiliki remedial belum lulus; gunakan aksi retry agar lineage tetap terlacak'
            : 'Nilai sumber masih memiliki sesi remedial terbuka',
        );
      }
      const snapshot = await this.buildQuestionSnapshot(
        firstFresh.assignment.teacherId,
        firstFresh.assignment.subject,
        dto.questionSelections,
        tx,
      );
      const created = await tx.assessmentSession.create({
        data: {
          moduleId: null,
          teachingAssignmentId: first.assignment.id,
          teacherId: first.assignment.teacherId,
          classId: first.assignment.classId,
          title: dto.title,
          type: this.gradeTypeToAssessmentType(first.type),
          status: 'draft',
          purpose: 'remedial',
          questions: snapshot as Prisma.InputJsonValue,
          gradeTarget: null,
          academicYear: first.academicYear,
          semester: first.semester,
          dueAt,
          // Untuk remedial, startedAt adalah waktu sesi tersedia. Waktu mulai siswa tersimpan pada respons.
          startedAt: opensAt,
          instructions: dto.instructions ?? null,
          ...(dto.durationMinutes !== undefined ? { durationMinutes: dto.durationMinutes } : {}),
          ...(dto.randomizeOrder !== undefined ? { randomizeOrder: dto.randomizeOrder } : {}),
        },
        select: { id: true },
      });
      await tx.remedialParticipant.createMany({
        data: transactionalParticipants.map((participant) => ({
          ...participant,
          sessionId: created.id,
        })),
      });
      return tx.assessmentSession.findUniqueOrThrow({
        where: { id: created.id },
        select: REMEDIAL_SESSION_SELECT,
      });
    });
  }

  async updateRemedialSession(id: string, dto: UpdateRemedialSessionDto, user: AuthUser) {
    const existing = await this.prisma.assessmentSession.findUnique({
      where: { id },
      select: {
        id: true,
        status: true,
        purpose: true,
        updatedAt: true,
        teacherId: true,
        academicYear: true,
        semester: true,
        teachingAssignment: {
          select: { id: true, teacherId: true, classId: true, subject: true, academicYear: true },
        },
      },
    });
    if (!existing || existing.purpose !== 'remedial' || !existing.teachingAssignment) {
      throw new NotFoundException('Sesi remedial tidak ditemukan');
    }
    if (existing.status !== 'draft')
      throw new ConflictException(`Sesi remedial '${existing.status}' tidak dapat diedit`);
    await this.assertRemedialManageAssignment(existing.teachingAssignment, user);
    return this.prisma.$transaction(async (tx) => {
      await this.lockAssessmentSession(tx, id);
      await this.acquireAcademicYearCutoverLock(tx);
      const current = await tx.assessmentSession.findUnique({
        where: { id },
        select: {
          id: true,
          status: true,
          purpose: true,
          updatedAt: true,
          teacherId: true,
          academicYear: true,
          semester: true,
          startedAt: true,
          dueAt: true,
          durationMinutes: true,
          teachingAssignment: {
            select: { id: true, teacherId: true, classId: true, subject: true, academicYear: true },
          },
        },
      });
      if (!current || current.purpose !== 'remedial' || !current.teachingAssignment) {
        throw new NotFoundException('Sesi remedial tidak ditemukan');
      }
      if (current.status !== 'draft') {
        throw new ConflictException(`Sesi remedial '${current.status}' tidak dapat diedit`);
      }
      if (current.updatedAt.getTime() !== existing.updatedAt.getTime()) {
        throw new ConflictException(
          'Sesi remedial sudah diubah oleh permintaan lain; muat ulang sebelum menyimpan',
        );
      }
      const period = await this.academicPeriod.assertWritablePeriodWithCutoverLock(tx, current);
      await this.assertRemedialManageAssignment(current.teachingAssignment, user, tx);
      const dueAt = dto.dueAt === undefined ? current.dueAt : dto.dueAt ? new Date(dto.dueAt) : null;
      const duration = dto.durationMinutes === undefined ? current.durationMinutes : dto.durationMinutes;
      if (current.startedAt) {
        if (!dueAt || +dueAt - +current.startedAt < (duration ?? 1) * 60_000)
          throw new BadRequestException('Waktu tutup harus memberi ruang untuk durasi remedial.');
        assertExamWindowWithinSemester({ opensAt: current.startedAt, closesAt: dueAt }, period);
      }
      const snapshot = dto.questionSelections
        ? await this.buildQuestionSnapshot(
            current.teachingAssignment.teacherId,
            current.teachingAssignment.subject,
            dto.questionSelections,
            tx,
          )
        : undefined;
      if (dto.dueAt !== undefined) {
        await this.suppressPendingRemedialNotifications(
          tx,
          id,
          ['remedial_due_reminder'],
          'Tenggat remedial diubah; reminder lama dibatalkan',
        );
      }
      const updated = await tx.assessmentSession.updateMany({
        where: {
          id,
          status: 'draft',
          purpose: 'remedial',
          teacherId: current.teacherId,
          updatedAt: existing.updatedAt,
        },
        data: {
          ...(dto.title !== undefined ? { title: dto.title } : {}),
          ...(snapshot !== undefined ? { questions: snapshot as Prisma.InputJsonValue } : {}),
          ...(dto.dueAt !== undefined ? { dueAt: dto.dueAt ? new Date(dto.dueAt) : null } : {}),
          ...(dto.instructions !== undefined ? { instructions: dto.instructions ?? null } : {}),
          ...(dto.durationMinutes !== undefined ? { durationMinutes: dto.durationMinutes } : {}),
          ...(dto.randomizeOrder !== undefined ? { randomizeOrder: dto.randomizeOrder } : {}),
        },
      });
      if (updated.count !== 1)
        throw new ConflictException('Sesi remedial sudah diproses oleh permintaan lain');
      return tx.assessmentSession.findUniqueOrThrow({
        where: { id },
        select: REMEDIAL_SESSION_SELECT,
      });
    });
  }

  async activateRemedialSession(id: string, user: AuthUser) {
    const existing = await this.prisma.assessmentSession.findUnique({
      where: { id },
      select: {
        id: true,
        status: true,
        purpose: true,
        academicYear: true,
        semester: true,
        teachingAssignment: {
          select: { id: true, teacherId: true, classId: true, subject: true, academicYear: true },
        },
        startedAt: true,
        dueAt: true,
        durationMinutes: true,
        updatedAt: true,
        _count: { select: { remedialParticipants: true } },
      },
    });
    if (!existing || existing.purpose !== 'remedial' || !existing.teachingAssignment) {
      throw new NotFoundException('Sesi remedial tidak ditemukan');
    }
    if (existing.status !== 'draft')
      throw new ConflictException(
        `Hanya sesi remedial draft yang dapat diaktifkan (sekarang '${existing.status}')`,
      );
    if (existing._count.remedialParticipants < 1)
      throw new ConflictException('Sesi remedial wajib memiliki peserta');
    await this.assertRemedialManageAssignment(existing.teachingAssignment, user);
    const result = await this.prisma.$transaction(async (tx) => {
      await this.lockAssessmentSession(tx, id);
      await this.acquireAcademicYearCutoverLock(tx);
      const period = await this.academicPeriod.assertWritablePeriodWithCutoverLock(tx, existing);
      await this.assertRemedialManageAssignment(existing.teachingAssignment!, user, tx);
      const questions = await this.secureLockedDraftQuestions(tx, id);
      const now = new Date();
      const opensAt = existing.startedAt && existing.startedAt > now ? existing.startedAt : now;
      if (existing.dueAt && existing.dueAt <= opensAt)
        throw new ConflictException('Waktu remedial sudah lewat.');
      if (existing.startedAt) {
        if (!existing.dueAt || +existing.dueAt - +opensAt < (existing.durationMinutes ?? 1) * 60_000)
          throw new ConflictException('Waktu remedial sudah lewat atau tidak cukup untuk durasi pengerjaan.');
        assertExamWindowWithinSemester({ opensAt, closesAt: existing.dueAt }, period);
      }
      const updated = await tx.assessmentSession.updateMany({
        where: { id, status: 'draft', updatedAt: existing.updatedAt },
        data: {
          status: 'active',
          startedAt: opensAt,
          questions: questions as Prisma.InputJsonValue,
        },
      });
      if (updated.count !== 1)
        throw new ConflictException('Sesi remedial sudah diproses oleh permintaan lain');
      const session = await tx.assessmentSession.findUniqueOrThrow({
        where: { id },
        select: REMEDIAL_SESSION_SELECT,
      });
      const logIds = await this.recordRemedialAssignment(tx, id, opensAt > now
          ? `Remedial ${session.title} sudah dijadwalkan. Lihat waktu buka di DIIS.`
          : `Remedial ${session.title} sudah aktif. Buka DIIS untuk melihat tugas remedial.`);
      return {
        session,
        logIds,
      };
    });
    const notificationHandoff = await this.enqueueCommittedNotificationLogs(
      result.logIds,
      'remedial_assignment',
    );
    return { ...result.session, notificationHandoff };
  }

  private async recordRemedialAssignment(tx: Prisma.TransactionClient, sessionId: string, body: string) {
    const logs = await this.buildRemedialNotificationLogs(tx, {
      sessionId,
      refType: 'remedial_assignment',
      refSuffix: 'assigned',
      subject: 'Remedial baru',
      body,
      participantStatus: ['assigned', 'in_progress'],
    });
    if (logs.length > 0) await tx.notificationLog.createMany({ data: logs, skipDuplicates: true });
    return this.committedPendingNotificationLogIds(tx, logs);
  }

  async cancelRemedialSession(id: string, dto: CancelRemedialSessionDto, user: AuthUser) {
    const existing = await this.prisma.assessmentSession.findUnique({
      where: { id },
      select: {
        id: true,
        status: true,
        purpose: true,
        academicYear: true,
        semester: true,
        teachingAssignment: {
          select: { id: true, teacherId: true, classId: true, subject: true, academicYear: true },
        },
      },
    });
    if (!existing || existing.purpose !== 'remedial' || !existing.teachingAssignment) {
      throw new NotFoundException('Sesi remedial tidak ditemukan');
    }
    if (existing.status === 'completed' || existing.status === 'cancelled') {
      throw new ConflictException('Sesi remedial selesai/batal tidak dapat dibatalkan ulang');
    }
    await this.assertRemedialManageAssignment(existing.teachingAssignment, user);
    const userId = await this.resolveAuthUserId(user.keycloakId);
    await this.prisma.$transaction(async (tx) => {
      await this.lockAssessmentSession(tx, id);
      await this.acquireAcademicYearCutoverLock(tx);
      await this.assertWritablePeriodInTransaction(tx, {
        academicYear: existing.academicYear,
        semester: existing.semester,
      });
      await this.assertRemedialManageAssignment(existing.teachingAssignment!, user, tx);
      const updated = await tx.assessmentSession.updateMany({
        where: { id, status: { in: ['draft', 'active'] } },
        data: {
          status: 'cancelled',
          cancelledAt: new Date(),
          cancelledBy: userId,
          cancelReason: dto.reason ?? null,
        },
      });
      if (updated.count !== 1)
        throw new ConflictException('Sesi remedial sudah diproses oleh permintaan lain');
      await tx.remedialParticipant.updateMany({
        where: { sessionId: id, status: { notIn: ['passed', 'cancelled'] } },
        data: {
          status: 'cancelled',
          cancelledAt: new Date(),
          cancelledBy: userId,
          cancelReason: dto.reason ?? null,
        },
      });
      await this.suppressPendingRemedialNotifications(
        tx,
        id,
        ['remedial_assignment', 'remedial_due_reminder'],
        'Sesi remedial dibatalkan',
      );
    });
    return this.prisma.assessmentSession.findUniqueOrThrow({
      where: { id },
      select: REMEDIAL_SESSION_SELECT,
    });
  }

  async finalizeRemedialParticipant(
    sessionId: string,
    dto: FinalizeRemedialParticipantDto,
    user: AuthUser,
  ) {
    const userId = await this.resolveAuthUserId(user.keycloakId);
    const result = await this.prisma.$transaction(async (tx) => {
      const participant = await tx.remedialParticipant.findFirst({
        where: { id: dto.participantId, sessionId },
        select: {
          id: true,
          status: true,
          sourceGradeUpdatedAt: true,
          kktpValue: true,
          session: {
            select: {
              id: true,
              title: true,
              status: true,
              teacherId: true,
              type: true,
              academicYear: true,
              semester: true,
              teachingAssignment: {
                select: {
                  id: true,
                  teacherId: true,
                  classId: true,
                  subject: true,
                  academicYear: true,
                },
              },
            },
          },
          sourceGrade: {
            select: {
              id: true,
              studentId: true,
              score: true,
              type: true,
              updatedAt: true,
              academicYear: true,
              semester: true,
              assignment: {
                select: {
                  id: true,
                  teacherId: true,
                  classId: true,
                  subject: true,
                  academicYear: true,
                },
              },
            },
          },
        },
      });
      if (!participant || !participant.session.teachingAssignment)
        throw new NotFoundException('Peserta remedial tidak ditemukan');
      if (participant.session.status !== 'active' && participant.session.status !== 'completed') {
        throw new ConflictException(
          'Remedial hanya dapat difinalisasi dari sesi aktif atau selesai',
        );
      }
      await this.acquireAcademicYearCutoverLock(tx);
      await this.assertWritablePeriodInTransaction(tx, {
        academicYear: participant.session.academicYear,
        semester: participant.session.semester,
      });
      await this.assertRemedialManageAssignment(participant.session.teachingAssignment, user, tx);
      await this.lockGradeSnapshots(tx, [participant.sourceGrade]);
      if (participant.status === 'passed' || participant.status === 'needs_retry') {
        throw new ConflictException('Hasil remedial peserta sudah difinalisasi');
      }
      if (participant.status !== 'submitted')
        throw new ConflictException('Peserta remedial belum mengirim jawaban');
      if (
        participant.sourceGrade.updatedAt.getTime() !== participant.sourceGradeUpdatedAt.getTime()
      ) {
        throw new ConflictException(
          'Nilai sumber berubah sejak remedial ditugaskan; buat retry/remedial baru dari snapshot terbaru',
        );
      }
      await this.assertNoLockedReportForGrade(participant.sourceGrade, tx);

      const response = await tx.assessmentResponse.findUnique({
        where: { sessionId_studentId: { sessionId, studentId: participant.sourceGrade.studentId } },
        select: { id: true, score: true, submittedAt: true, itemScores: true, lateSubmissionStatus: true },
      });
      if (!response?.submittedAt || response.score == null)
        throw new ConflictException('Respons remedial belum siap difinalisasi');
      if (response.lateSubmissionStatus === 'pending' || response.lateSubmissionStatus === 'rejected')
        throw new ConflictException('Kiriman terlambat belum diterima.');
      const itemScores = Array.isArray(response.itemScores)
        ? (response.itemScores as unknown as AssessmentItemScore[])
        : [];
      if (itemScores.some((item) => item.status === 'manual_pending'))
        throw new ConflictException('Koreksi esai remedial belum lengkap');

      const rawScore = response.score;
      const kktpValue = this.decimalToNumber(participant.kktpValue);
      const passed = rawScore >= kktpValue;
      const finalStatus = passed ? 'passed' : 'needs_retry';
      const updatedParticipant = await tx.remedialParticipant.updateMany({
        where: { id: participant.id, status: 'submitted' },
        data: {
          status: finalStatus,
          rawScore,
          effectiveScore: passed ? kktpValue : rawScore,
          finalizedAt: new Date(),
          finalizedBy: userId,
        },
      });
      if (updatedParticipant.count !== 1)
        throw new ConflictException('Peserta remedial sudah difinalisasi oleh permintaan lain');

      if (passed && this.decimalToNumber(participant.sourceGrade.score) < kktpValue) {
        const updatedGrade = await tx.grade.updateMany({
          where: { id: participant.sourceGrade.id, updatedAt: participant.sourceGradeUpdatedAt },
          data: {
            score: kktpValue,
            notes: `Nilai dinaikkan ke KKTP melalui remedial: ${participant.session.title}`,
            submittedBy: userId,
          },
        });
        if (updatedGrade.count !== 1)
          throw new ConflictException('Nilai sumber berubah saat finalisasi remedial berlangsung');
        await this.enqueueAssessmentEvents(
          {
            gradedCount: 1,
            pendingManualCount: 0,
            skippedCount: 0,
            gradeTarget: participant.sourceGrade.type,
            gradeEvents: [
              {
                gradeId: participant.sourceGrade.id,
                studentId: participant.sourceGrade.studentId,
                subject: participant.sourceGrade.assignment.subject,
                score: String(kktpValue),
                type: participant.sourceGrade.type,
                semester: participant.sourceGrade.semester,
                academicYear: participant.sourceGrade.academicYear,
              },
            ],
            assessmentEvent: {
              sessionId: participant.session.id,
              title: participant.session.title,
              type: participant.session.type,
              teacherId: participant.session.teacherId,
              classId: participant.session.teachingAssignment.classId,
              moduleId: null,
              subject: participant.session.teachingAssignment.subject,
              academicYear: participant.session.academicYear,
              semester: participant.session.semester,
              gradedCount: 1,
              skippedCount: 0,
            },
          },
          tx,
        );
      }

      const outcomeLogs = await this.buildRemedialNotificationLogs(tx, {
        sessionId,
        participantId: participant.id,
        refType: 'remedial_result',
        refSuffix: finalStatus,
        subject: 'Hasil remedial',
        body: passed
          ? `Remedial ${participant.session.title} sudah difinalisasi dan dinyatakan tuntas. Buka DIIS untuk melihat status akademik.`
          : `Remedial ${participant.session.title} sudah difinalisasi dan belum tuntas. Guru akan menyiapkan tindak lanjut melalui DIIS.`,
        participantStatus: [finalStatus],
      });
      if (outcomeLogs.length > 0)
        await tx.notificationLog.createMany({ data: outcomeLogs, skipDuplicates: true });
      const logIds = await this.committedPendingNotificationLogIds(tx, outcomeLogs);

      const participantResult = await tx.remedialParticipant.findUniqueOrThrow({
        where: { id: participant.id },
        include: {
          sourceGrade: true,
          student: { select: { nis: true, user: { select: { fullName: true } } } },
        },
      });
      return {
        participant: participantResult,
        logIds,
      };
    });
    this.runAssessmentOutboxWorker('completion');
    const notificationHandoff = await this.enqueueCommittedNotificationLogs(
      result.logIds,
      'remedial_result',
    );
    return { ...result.participant, notificationHandoff };
  }

  async retryRemedialParticipant(
    sessionId: string,
    dto: RetryRemedialParticipantDto,
    user: AuthUser,
  ) {
    const previous = await this.prisma.remedialParticipant.findFirst({
      where: { id: dto.participantId, sessionId },
      select: {
        id: true,
        retryRootParticipantId: true,
        sourceGradeUpdatedAt: true,
        status: true,
        sourceGrade: {
          select: {
            id: true,
            studentId: true,
            score: true,
            type: true,
            academicYear: true,
            semester: true,
            updatedAt: true,
            sourceAssessmentSessionId: true,
            assignment: {
              select: {
                id: true,
                teacherId: true,
                classId: true,
                subject: true,
                academicYear: true,
              },
            },
          },
        },
      },
    });
    if (!previous) throw new NotFoundException('Peserta remedial tidak ditemukan');
    if (previous.status !== 'needs_retry')
      throw new ConflictException('Retry hanya dapat dibuat untuk remedial yang belum lulus');
    if (previous.sourceGrade.updatedAt.getTime() !== previous.sourceGradeUpdatedAt.getTime()) {
      throw new ConflictException(
        'Nilai sumber berubah sejak remedial terakhir; buat remedial baru dari kandidat terbaru',
      );
    }
    await this.assertRemedialManageAssignment(previous.sourceGrade.assignment, user);
    const kktp = await this.resolveKktpForGrade(previous.sourceGrade);
    const sourceScore = this.decimalToNumber(previous.sourceGrade.score);
    if (sourceScore >= kktp.value) throw new ConflictException('Nilai sumber sudah memenuhi KKTP');
    const retryRootParticipantId = previous.retryRootParticipantId ?? previous.id;
    return this.prisma.$transaction(async (tx) => {
      await this.acquireAcademicYearCutoverLock(tx);
      await this.assertWritablePeriodInTransaction(tx, {
        academicYear: previous.sourceGrade.academicYear,
        semester: previous.sourceGrade.semester,
      });
      await this.assertRemedialManageAssignment(previous.sourceGrade.assignment, user, tx);
      await this.lockGradeSnapshots(tx, [previous.sourceGrade]);
      await assertNoOfficialMakeupForRemedial(tx, [previous.sourceGrade]);
      const snapshot = await this.buildQuestionSnapshot(
        previous.sourceGrade.assignment.teacherId,
        previous.sourceGrade.assignment.subject,
        dto.questionSelections,
        tx,
      );
      const session = await tx.assessmentSession.create({
        data: {
          moduleId: null,
          teachingAssignmentId: previous.sourceGrade.assignment.id,
          teacherId: previous.sourceGrade.assignment.teacherId,
          classId: previous.sourceGrade.assignment.classId,
          title: dto.title ?? `Retry remedial - ${previous.sourceGrade.assignment.subject}`,
          type: this.gradeTypeToAssessmentType(previous.sourceGrade.type),
          status: 'draft',
          purpose: 'remedial',
          questions: snapshot as Prisma.InputJsonValue,
          gradeTarget: null,
          academicYear: previous.sourceGrade.academicYear,
          semester: previous.sourceGrade.semester,
          dueAt: dto.dueAt ? new Date(dto.dueAt) : null,
          instructions: dto.instructions ?? null,
          ...(dto.durationMinutes !== undefined ? { durationMinutes: dto.durationMinutes } : {}),
          ...(dto.randomizeOrder !== undefined ? { randomizeOrder: dto.randomizeOrder } : {}),
        },
        select: { id: true },
      });
      await tx.remedialParticipant.create({
        data: {
          sessionId: session.id,
          studentId: previous.sourceGrade.studentId,
          sourceGradeId: previous.sourceGrade.id,
          retryOfParticipantId: previous.id,
          retryRootParticipantId,
          sourceScore,
          sourceGradeUpdatedAt: previous.sourceGrade.updatedAt,
          kktpValue: kktp.value,
          kktpProvenance: kktp.source,
        },
      });
      return tx.assessmentSession.findUniqueOrThrow({
        where: { id: session.id },
        select: REMEDIAL_SESSION_SELECT,
      });
    });
  }

  async rescheduleRemedialParticipant(
    sessionId: string,
    participantId: string,
    dto: RescheduleRemedialParticipantDto,
    user: AuthUser,
  ) {
    const opensAt = new Date(dto.opensAt);
    const dueAt = new Date(dto.dueAt);
    const result = await this.prisma.$transaction(async (tx) => {
      await this.lockAssessmentSession(tx, sessionId);
      await this.acquireAcademicYearCutoverLock(tx);
      const previous = await tx.remedialParticipant.findFirst({
        where: { id: participantId, sessionId, session: { purpose: 'remedial' } },
        include: {
          session: true,
          sourceGrade: { include: { assignment: true } },
        },
      });
      if (!previous) throw new NotFoundException('Peserta remedial tidak ditemukan');
      const { session, sourceGrade: grade } = previous;
      await this.assertRemedialManageAssignment(grade.assignment, user, tx);
      if (session.teacherId !== grade.assignment.teacherId || session.teachingAssignmentId !== grade.assignment.id)
        throw new ConflictException('Penugasan nilai sumber dan sesi remedial berbeda.');

      const existing = await tx.remedialParticipant.findUnique({
        where: { retryOfParticipantId: participantId },
        select: { session: { select: {
          id: true, status: true, startedAt: true, dueAt: true, durationMinutes: true, questions: true,
        } } },
      });
      if (existing && previous.status === 'cancelled' && !previous.startedAt) {
        const saved = existing.session;
        if (saved.status === 'cancelled')
          throw new ConflictException('Jadwal pengganti sebelumnya dibatalkan. Muat ulang daftar remedial.');
        if (!saved.startedAt || !saved.dueAt || saved.durationMinutes == null)
          throw new ConflictException('Rincian jadwal pengganti belum lengkap. Periksa daftar remedial.');
        const schedule = {
          opensAt: saved.startedAt.toISOString(),
          dueAt: saved.dueAt.toISOString(),
          durationMinutes: saved.durationMinutes,
        };
        const savedQuestions = parseSnapshotQuestions(saved.questions);
        const sameQuestions = dto.questionSelections
          ? isDeepStrictEqual(
              savedQuestions.map(({ id, points }) => [id, points]),
              [...dto.questionSelections].sort((a, b) => a.order - b.order)
                .map(({ questionId, points }) => [questionId, points]),
            )
          : isDeepStrictEqual(
              savedQuestions.map(this.remedialQuestionContent),
              parseSnapshotQuestions(session.questions).map(this.remedialQuestionContent),
            );
        if (+saved.startedAt !== +opensAt || +saved.dueAt !== +dueAt ||
          saved.durationMinutes !== dto.durationMinutes || !sameQuestions) {
          throw new ConflictException({
            code: 'REMEDIAL_SCHEDULE_CONFLICT',
            message: 'Siswa sudah punya jadwal pengganti',
            remedialSchedule: schedule,
          });
        }
        return { sessionId: saved.id, status: saved.status, ...schedule, alreadyScheduled: true, logIds: [] };
      }

      const now = new Date();
      if (opensAt <= now || +dueAt - +opensAt < dto.durationMinutes * 60_000) {
        throw new BadRequestException('Tetapkan waktu buka yang akan datang dan waktu tutup dengan durasi yang cukup.');
      }
      if (previous.status !== 'assigned' || previous.startedAt || previous.submittedAt ||
        (session.status !== 'completed' && !(session.status === 'active' && session.dueAt && session.dueAt <= now)) ||
        await tx.assessmentResponse.findUnique({
          where: { sessionId_studentId: { sessionId, studentId: previous.studentId } },
          select: { id: true },
        })) {
        throw new ConflictException('Hanya peserta yang tidak mengerjakan sesi yang telah ditutup dapat dijadwalkan ulang.');
      }

      const period = await this.academicPeriod.assertWritablePeriodWithCutoverLock(tx, grade);
      assertExamWindowWithinSemester({ opensAt, closesAt: dueAt }, period);
      await this.lockGradeSnapshots(tx, [grade]);
      const fresh = await tx.grade.findFirst({
        where: {
          id: grade.id, studentId: previous.studentId, archivedAt: null,
          updatedAt: previous.sourceGradeUpdatedAt, assignmentId: grade.assignment.id,
          student: { classId: grade.assignment.classId, status: 'active', deletedAt: null,
            user: { isActive: true, deletedAt: null } },
        },
      });
      if (!fresh) throw new ConflictException('Nilai sumber atau rombel siswa berubah. Periksa kembali kandidat remedial.');
      await this.assertNoLockedReportForGrade({ ...fresh, assignment: grade.assignment }, tx);
      await assertNoOfficialMakeupForRemedial(tx, [fresh]);
      const kktp = await this.resolveKktpForGrade({ ...fresh, assignment: grade.assignment }, tx);
      if (Number(fresh.score) >= kktp.value)
        throw new ConflictException('Nilai sumber sudah memenuhi KKTP.');
      if (await tx.remedialParticipant.findFirst({
        where: { id: { not: participantId }, sourceGradeId: fresh.id,
          status: { in: ['assigned', 'in_progress', 'submitted', 'passed'] } },
        select: { id: true },
      })) throw new ConflictException('Nilai sumber masih memiliki sesi remedial lain yang berlaku.');

      const questions = dto.questionSelections
        ? await this.buildQuestionSnapshot(grade.assignment.teacherId, grade.assignment.subject, dto.questionSelections, tx)
        : parseSnapshotQuestions(session.questions);
      if (!questions.length) throw new ConflictException('Pilih soal dari Bank Soal untuk jadwal pengganti.');
      // The partial unique index permits one open remedial participant per source grade.
      await tx.remedialParticipant.update({
        where: { id: previous.id },
        data: { status: 'cancelled', cancelledAt: now, cancelReason: 'Dijadwalkan ulang setelah tenggat' },
      });
      const created = await tx.assessmentSession.create({
        data: {
          teachingAssignmentId: grade.assignment.id, teacherId: grade.assignment.teacherId,
          classId: grade.assignment.classId, title: ('Remedial pengganti - ' + grade.assignment.subject).slice(0, 255),
          type: this.gradeTypeToAssessmentType(fresh.type), purpose: 'remedial',
          status: 'active', questions: questions.map(secureMatchingSnapshot) as Prisma.InputJsonValue,
          academicYear: fresh.academicYear, semester: fresh.semester,
          startedAt: opensAt, dueAt, durationMinutes: dto.durationMinutes,
          instructions: session.instructions, randomizeOrder: session.randomizeOrder,
          remedialParticipants: { create: {
            studentId: previous.studentId, sourceGradeId: fresh.id,
            retryOfParticipantId: previous.id, retryRootParticipantId: previous.retryRootParticipantId ?? previous.id,
            sourceScore: fresh.score, sourceGradeUpdatedAt: fresh.updatedAt,
            kktpValue: kktp.value, kktpProvenance: kktp.source,
          } },
        },
        select: { id: true, status: true },
      });
      await tx.auditLog.create({ data: {
        actorId: user.keycloakId, actorRoles: user.roles, action: 'remedial.participant.rescheduled',
        resourceType: 'AssessmentSession', resourceId: created.id, method: 'POST',
        path: '/assessment/remedials/:id/participants/:participantId/reschedule', statusCode: 200,
        outcome: 'success', metadata: { sourceSessionId: sessionId, sourceParticipantId: participantId },
      } });
      const logIds = await this.recordRemedialAssignment(tx, created.id,
        'Remedial pengganti sudah dijadwalkan. Lihat waktu buka di DIIS.');
      return {
        sessionId: created.id, status: created.status, alreadyScheduled: false, logIds,
        opensAt: opensAt.toISOString(), dueAt: dueAt.toISOString(), durationMinutes: dto.durationMinutes,
      };
    });
    const { logIds, ...schedule } = result;
    const notificationHandoff = await this.enqueueCommittedNotificationLogs(logIds, 'remedial_assignment');
    return { ...schedule, notificationHandoff };
  }

  private remedialQuestionContent(question: StoredQuestionSnapshot) {
    // An inherited legacy matching question receives fresh tokens when saved.
    return question.type === 'matching' ? { ...question, choiceIds: undefined } : question;
  }

  async listSubmissions(query: ListSubmissionsQuery, user: AuthUser) {
    const where: Prisma.AssessmentSessionWhereInput = {};
    const ownTeacherId = await resolveOwnTeachingRead(this.prisma, user, query.scope);

    // Ownership: GURU hanya sesi sendiri; reviewer semua.
    if (ownTeacherId) {
      where.teacherId = ownTeacherId;
    } else if (!this.isReviewer(user)) {
      const teacherId = await this.resolveTeacherId(user.keycloakId);
      where.teacherId = teacherId;
    }

    if (query.classId) where.classId = query.classId;
    if (query.subject) where.module = { subject: query.subject };

    if (query.status === 'aktif') {
      where.status = { in: ['draft', 'active'] };
    } else if (query.status === 'selesai') {
      where.status = 'completed';
    }

    const sessions = await this.prisma.assessmentSession.findMany({
      where,
      select: {
        id: true,
        title: true,
        type: true,
        status: true,
        classId: true,
        completedAt: true,
        createdAt: true,
        module: { select: { subject: true } },
        class: { select: { id: true, name: true } },
        _count: { select: { responses: true } },
      },
      orderBy: [{ createdAt: 'desc' }],
    });

    // Ambil jumlah siswa aktif per kelas untuk menghitung total target
    const classIds = [...new Set(sessions.map((s) => s.classId).filter((c): c is string => !!c))];
    const classStudentCountMap = new Map<string, number>();
    if (classIds.length > 0) {
      const grouped = await this.prisma.student.groupBy({
        by: ['classId'],
        where: { classId: { in: classIds }, deletedAt: null, status: 'active' },
        _count: { _all: true },
      });
      for (const g of grouped) {
        if (g.classId) classStudentCountMap.set(g.classId, g._count._all);
      }
    }

    // Hitung jumlah yang sudah dinilai (score !== null)
    const sessionIds = sessions.map((s) => s.id);
    const gradedCounts =
      sessionIds.length > 0
        ? await this.prisma.assessmentResponse.groupBy({
            by: ['sessionId'],
            where: { sessionId: { in: sessionIds }, score: { not: null } },
            _count: { _all: true },
          })
        : [];
    const gradedMap = new Map<string, number>();
    for (const g of gradedCounts) gradedMap.set(g.sessionId, g._count._all);

    const data = sessions.map((s) => {
      const total = s.classId ? (classStudentCountMap.get(s.classId) ?? 0) : s._count.responses;
      const submitted = s._count.responses;
      const graded = gradedMap.get(s.id) ?? 0;
      const isActive = s.status === 'draft' || s.status === 'active';
      return {
        id: s.id,
        title: s.title,
        subject: s.module?.subject ?? '—',
        className: s.class?.name ?? '—',
        deadline: s.completedAt ?? s.createdAt,
        submitted,
        graded,
        total: Math.max(total, submitted),
        status: (isActive ? 'aktif' : 'selesai') as 'aktif' | 'selesai',
      };
    });

    return { data, total: data.length };
  }

  /**
   * Detail pengumpulan per-siswa untuk satu tugas (AssessmentSession).
   * RBAC: GURU (own), SUPER_ADMIN, KEPALA_SEKOLAH.
   */
  async submissionDetails(sessionId: string, user: AuthUser) {
    const session = await this.prisma.assessmentSession.findUnique({
      where: { id: sessionId },
      select: {
        id: true,
        title: true,
        type: true,
        status: true,
        teacherId: true,
        classId: true,
        completedAt: true,
        module: { select: { subject: true } },
        class: { select: { id: true, name: true } },
      },
    });
    if (!session) throw new NotFoundException('Sesi tugas tidak ditemukan');

    // Ownership check
    if (!this.isReviewer(user)) {
      const teacherId = await this.resolveTeacherId(user.keycloakId);
      if (session.teacherId !== teacherId) throw new ForbiddenException('Bukan tugas Anda');
    }

    // Ambil roster kelas + respons yang sudah ada
    const [classStudents, responses] = await Promise.all([
      session.classId
        ? this.prisma.student.findMany({
            where: { classId: session.classId, deletedAt: null, status: 'active' },
            select: { id: true, nis: true, user: { select: { fullName: true } } },
            orderBy: { user: { fullName: 'asc' } },
          })
        : [],
      this.prisma.assessmentResponse.findMany({
        where: { sessionId },
        select: {
          id: true,
          studentId: true,
          score: true,
          submittedAt: true,
          startedAt: true,
          student: { select: { id: true, nis: true, user: { select: { fullName: true } } } },
        },
      }),
    ]);

    const responseMap = new Map(responses.map((r) => [r.studentId, r]));
    // Bila tak ada roster kelas, pakai siswa yang ada respons
    const rosterSource =
      classStudents.length > 0
        ? classStudents.map((s) => ({ id: s.id, nis: s.nis, user: { fullName: s.user.fullName } }))
        : responses.map((r) => ({
            id: r.student.id,
            nis: r.student.nis,
            user: { fullName: r.student.user.fullName },
          }));

    const students = rosterSource.map((stu) => {
      const resp = responseMap.get(stu.id);
      let status: 'Terkumpul' | 'Terlambat' | 'Belum' = 'Belum';
      if (resp?.submittedAt) {
        // Terlambat bila ada deadline (completedAt) dan submit setelahnya
        const deadline = session.completedAt ?? null;
        status =
          deadline && new Date(resp.submittedAt) > new Date(deadline) ? 'Terlambat' : 'Terkumpul';
      }
      return {
        name: stu.user.fullName,
        status,
        fileName: resp?.submittedAt ? `jawaban-${stu.nis}.json` : null,
        score: resp?.score ?? null,
      };
    });

    return {
      id: session.id,
      title: session.title,
      subject: session.module?.subject ?? '—',
      className: session.class?.name ?? '—',
      students,
    };
  }
}
