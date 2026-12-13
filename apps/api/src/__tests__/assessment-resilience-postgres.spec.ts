import { EventEmitter2 } from '@nestjs/event-emitter';
import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Prisma, PrismaClient } from '@prisma/client';
import { AuthUser } from '@smk/auth';
import { AcademicPeriodService } from '../academic-period/academic-period.service';
import { AssessmentService } from '../assessment/assessment.service';
import { AssessmentController } from '../assessment/assessment.controller';
import { SseTokenService } from '../auth/sse-token.service';
import { PermissionsService } from '../permissions/permissions.service';
import { PrismaService } from '../prisma/prisma.service';
import { QuestionBankService } from '../question-bank/question-bank.service';
import { QuestionPayloadSchema, AssessmentAnswerMap } from '../assessment/assessment-contract';
import { parseSnapshotQuestions } from '../assessment/assessment-runtime';
import { LmsService } from '../lms/lms.service';
import { CreateQuestionSchema } from '../question-bank/dto/question.dto';
import { firstValueFrom } from 'rxjs';
import { randomUUID } from 'crypto';
import { AssessmentWriteAdmission } from '../assessment/assessment-write-admission';
import { withJpRead } from '../attendance/jp-read-admission';

const databaseUrl = process.env.ASSESSMENT_RESILIENCE_DATABASE_URL;
const describePostgres = databaseUrl ? describe : describe.skip;

function assertDisposableDatabase(urlValue: string): void {
  const url = new URL(urlValue);
  if (!['127.0.0.1', 'localhost'].includes(url.hostname)) {
    throw new Error('PostgreSQL proof hanya boleh memakai host lokal');
  }
  if (!url.pathname.includes('diis_test_assessment_resilience')) {
    throw new Error('PostgreSQL proof membutuhkan database disposable yang terikat nama');
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((resolver) => {
    resolve = resolver;
  });
  return { promise, resolve };
}

describePostgres('Assessment resilience PostgreSQL service integration proof', () => {
  const teacherUserId = '10000000-0000-4000-8000-000000000001';
  const teacherKeycloakId = '10000000-0000-4000-8000-000000000011';
  const studentUserId = '10000000-0000-4000-8000-000000000002';
  const studentKeycloakId = '10000000-0000-4000-8000-000000000022';
  const teacherId = '20000000-0000-4000-8000-000000000001';
  const studentId = '30000000-0000-4000-8000-000000000001';
  const classId = '40000000-0000-4000-8000-000000000001';
  const assignmentId = '50000000-0000-4000-8000-000000000001';
  const moduleId = '60000000-0000-4000-8000-000000000001';
  const semesterId = '65000000-0000-4000-8000-000000000001';
  const sessionId = '70000000-0000-4000-8000-000000000001';
  const remedialSessionId = '70000000-0000-4000-8000-000000000002';
  const responseId = '80000000-0000-4000-8000-000000000001';
  const remedialParticipantId = '80000000-0000-4000-8000-000000000002';
  const sourceGradeId = '80000000-0000-4000-8000-000000000003';
  const questionId = '90000000-0000-4000-8000-000000000001';
  const lateMutationId = 'b0000000-0000-4000-8000-000000000001';
  const submitMutationId = 'b0000000-0000-4000-8000-000000000002';
  const academicYear = '2025/2026';
  const questions = [
    {
      id: questionId,
      subject: 'Pemrograman Web',
      type: 'multiple_choice',
      body: 'Apa kepanjangan HTML?',
      options: [
        { id: 'a', text: 'HyperText Markup Language' },
        { id: 'b', text: 'Hyper Transfer Model' },
      ],
      answer: 'a',
      difficulty: 'easy',
      tags: ['html'],
      points: 100,
    },
  ] satisfies Prisma.InputJsonValue;
  const correctAnswers = {
    [questionId]: { type: 'multiple_choice' as const, optionId: 'a' },
  };
  const GURU = {
    keycloakId: teacherKeycloakId,
    username: 'integration-guru',
    roles: ['GURU'],
  } as AuthUser;
  const SISWA = {
    keycloakId: studentKeycloakId,
    username: 'integration-siswa',
    roles: ['SISWA'],
  } as AuthUser;
  let prisma: PrismaClient;

  function buildActualService(
    academicPeriodService = new AcademicPeriodService(
      prisma as unknown as PrismaService,
      {} as PermissionsService,
    ),
  ): AssessmentService {
    const service = new AssessmentService(
      prisma as unknown as PrismaService,
      { emitAsync: jest.fn().mockResolvedValue([]) } as unknown as EventEmitter2,
      academicPeriodService,
      undefined,
      new PermissionsService(prisma as unknown as PrismaService),
    );
    const mutable = service as unknown as { runAssessmentOutboxWorker: () => void };
    mutable.runAssessmentOutboxWorker = () => undefined;
    return service;
  }

  const teacherHeaders = { 'x-synthetic-assessment': 'teacher' };
  async function openAssessmentHttp(service: AssessmentService): Promise<NestFastifyApplication> {
    const httpModule = await Test.createTestingModule({
      controllers: [AssessmentController],
      providers: [
        { provide: AssessmentService, useValue: service },
        { provide: SseTokenService, useValue: {} },
      ],
    }).compile();
    const app = httpModule.createNestApplication<NestFastifyApplication>(new FastifyAdapter(), {
      logger: false,
    });
    app.useGlobalGuards({
      canActivate(context: ExecutionContext) {
        const req = context.switchToHttp().getRequest<{
          headers: Record<string, string>;
          user: AuthUser;
        }>();
        if (req.headers['x-synthetic-assessment'] !== 'teacher') throw new UnauthorizedException();
        req.user = GURU;
        return true;
      },
    });
    await app.init();
    return app;
  }

  function pauseFirstSessionLock(service: AssessmentService): {
    firstLocked: Promise<void>;
    secondAttempted: Promise<void>;
    release: () => void;
  } {
    type SessionLock = (tx: Prisma.TransactionClient, id: string) => Promise<void>;
    const mutable = service as unknown as { lockAssessmentSession: SessionLock };
    const originalLock = mutable.lockAssessmentSession.bind(service);
    const firstLocked = deferred();
    const secondAttempted = deferred();
    const releaseFirst = deferred();
    let invocation = 0;
    mutable.lockAssessmentSession = async (tx, id) => {
      const current = ++invocation;
      if (current === 2) secondAttempted.resolve();
      await originalLock(tx, id);
      if (current === 1) {
        firstLocked.resolve();
        await releaseFirst.promise;
      }
    };
    return {
      firstLocked: firstLocked.promise,
      secondAttempted: secondAttempted.promise,
      release: releaseFirst.resolve,
    };
  }

  function pauseFirstSessionBeforeLock(service: AssessmentService): {
    firstAttempted: Promise<void>;
    release: () => void;
  } {
    type SessionLock = (tx: Prisma.TransactionClient, id: string) => Promise<void>;
    const mutable = service as unknown as { lockAssessmentSession: SessionLock };
    const originalLock = mutable.lockAssessmentSession.bind(service);
    const firstAttempted = deferred();
    const releaseFirst = deferred();
    let invocation = 0;
    mutable.lockAssessmentSession = async (tx, id) => {
      const current = ++invocation;
      if (current === 1) {
        firstAttempted.resolve();
        await releaseFirst.promise;
      }
      await originalLock(tx, id);
    };
    return { firstAttempted: firstAttempted.promise, release: releaseFirst.resolve };
  }

  async function resetForLateReview(): Promise<void> {
    await prisma.assessmentIntegrityEvent.deleteMany({ where: { responseId } });
    await prisma.assessmentEventOutbox.deleteMany();
    await prisma.grade.deleteMany({ where: { sourceAssessmentSessionId: sessionId } });
    await prisma.assessmentSession.update({
      where: { id: sessionId },
      data: { status: 'active', completedAt: null },
    });
    await prisma.assessmentResponse.update({
      where: { id: responseId },
      data: {
        answers: Prisma.JsonNull,
        score: null,
        itemScores: [],
        submittedAt: new Date(),
        clientRevision: 1,
        lastMutationId: lateMutationId,
        lateSubmissionStatus: 'pending',
        lateAnswers: correctAnswers,
        lateRevision: 1,
        lateMutationId,
        lateSubmittedAt: new Date(),
        lateReviewedAt: null,
        lateReviewedBy: null,
        lateReviewNote: null,
      },
    });
  }

  async function resetForOrdinarySubmit(): Promise<void> {
    await prisma.assessmentIntegrityEvent.deleteMany({ where: { responseId } });
    await prisma.assessmentEventOutbox.deleteMany();
    await prisma.grade.deleteMany({ where: { sourceAssessmentSessionId: sessionId } });
    await prisma.assessmentSession.update({
      where: { id: sessionId },
      data: { status: 'active', completedAt: null },
    });
    await prisma.assessmentResponse.update({
      where: { id: responseId },
      data: {
        answers: Prisma.JsonNull,
        score: null,
        itemScores: [],
        startedAt: new Date(),
        submittedAt: null,
        clientRevision: 0,
        lastMutationId: null,
        lateSubmissionStatus: null,
        lateAnswers: Prisma.JsonNull,
        lateRevision: null,
        lateMutationId: null,
        lateSubmittedAt: null,
        lateReviewedAt: null,
        lateReviewedBy: null,
        lateReviewNote: null,
      },
    });
  }

  async function resetForNewStart(): Promise<void> {
    await prisma.assessmentIntegrityEvent.deleteMany({
      where: { response: { sessionId } },
    });
    await prisma.assessmentEventOutbox.deleteMany();
    await prisma.grade.deleteMany({ where: { sourceAssessmentSessionId: sessionId } });
    await prisma.assessmentResponse.deleteMany({ where: { sessionId } });
    await prisma.assessmentSession.update({
      where: { id: sessionId },
      data: { status: 'active', completedAt: null },
    });
  }

  async function resetForRemedialStart(): Promise<void> {
    await prisma.assessmentResponse.deleteMany({ where: { sessionId: remedialSessionId } });
    await prisma.assessmentSession.update({
      where: { id: remedialSessionId },
      data: {
        status: 'active',
        completedAt: null,
        cancelledAt: null,
        cancelledBy: null,
        cancelReason: null,
      },
    });
    await prisma.remedialParticipant.update({
      where: { id: remedialParticipantId },
      data: {
        status: 'assigned',
        startedAt: null,
        submittedAt: null,
        cancelledAt: null,
        cancelledBy: null,
        cancelReason: null,
      },
    });
  }

  async function expectOneGradeAndOutbox(score: number): Promise<void> {
    const grades = await prisma.grade.findMany({
      where: { sourceAssessmentSessionId: sessionId, studentId },
      select: { score: true },
    });
    expect(grades).toHaveLength(1);
    expect(Number(grades[0]?.score)).toBe(score);
    const outbox = await prisma.assessmentEventOutbox.groupBy({
      by: ['eventType'],
      where: { eventType: { in: ['grade.submitted', 'assessment.completed'] } },
      _count: { _all: true },
    });
    expect(Object.fromEntries(outbox.map((row) => [row.eventType, row._count._all]))).toEqual({
      'assessment.completed': 1,
      'grade.submitted': 1,
    });
  }

  beforeAll(async () => {
    assertDisposableDatabase(databaseUrl!);
    prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    const permission = await prisma.permission.upsert({
      where: { code: 'lms.own.manage' },
      create: {
        code: 'lms.own.manage',
        description: 'Mengelola LMS dan asesmen milik sendiri',
        module: 'academic',
      },
      update: {},
    });
    await prisma.rolePermission.upsert({
      where: { role_permissionId: { role: 'GURU', permissionId: permission.id } },
      create: { role: 'GURU', permissionId: permission.id },
      update: {},
    });
    await prisma.user.createMany({
      data: [
        {
          id: teacherUserId,
          keycloakId: teacherKeycloakId,
          email: 'integration-guru@example.invalid',
          fullName: 'Integration Guru',
          role: 'GURU',
        },
        {
          id: studentUserId,
          keycloakId: studentKeycloakId,
          email: 'integration-siswa@example.invalid',
          fullName: 'Integration Siswa',
          role: 'SISWA',
        },
      ],
    });
    const academicYearRecord = await prisma.academicYear.findUniqueOrThrow({
      where: { code: academicYear },
      select: { id: true },
    });
    await prisma.semester.create({
      data: {
        id: semesterId,
        academicYearId: academicYearRecord.id,
        number: 1,
        startDate: new Date('2025-07-01T00:00:00.000Z'),
        endDate: new Date('2026-06-30T00:00:00.000Z'),
        isActive: true,
      },
    });
    await prisma.teacher.create({ data: { id: teacherId, userId: teacherUserId } });
    await prisma.class.create({
      data: {
        id: classId,
        name: 'INTEGRATION-X',
        majorCode: 'TJKT',
        grade: 10,
        academicYear,
      },
    });
    await prisma.student.create({
      data: {
        id: studentId,
        userId: studentUserId,
        nis: 'INTEGRATION-001',
        classId,
        joinedAt: new Date('2026-07-01T00:00:00.000Z'),
      },
    });
    await prisma.teachingAssignment.create({
      data: {
        id: assignmentId,
        teacherId,
        classId,
        subject: 'Pemrograman Web',
        academicYear,
      },
    });
    await prisma.lmsModule.create({
      data: {
        id: moduleId,
        teacherId,
        classId,
        subject: 'Pemrograman Web',
        title: 'Integration Module',
        status: 'published',
        academicYear,
        semester: 1,
      },
    });
    await prisma.assessmentSession.create({
      data: {
        id: sessionId,
        moduleId,
        teachingAssignmentId: assignmentId,
        teacherId,
        classId,
        title: 'Integration Assessment',
        type: 'formatif',
        status: 'active',
        purpose: 'regular',
        questions,
        gradeTarget: 'uh',
        academicYear,
        semester: 1,
      },
    });
    await prisma.grade.create({
      data: {
        id: sourceGradeId,
        studentId,
        assignmentId,
        semester: 1,
        academicYear,
        score: 60,
        type: 'uh',
        submittedBy: teacherUserId,
      },
    });
    await prisma.assessmentSession.create({
      data: {
        id: remedialSessionId,
        moduleId: null,
        teachingAssignmentId: assignmentId,
        teacherId,
        classId,
        title: 'Integration Remedial',
        type: 'formatif',
        status: 'active',
        purpose: 'remedial',
        questions,
        gradeTarget: 'uh',
        academicYear,
        semester: 1,
      },
    });
    await prisma.remedialParticipant.create({
      data: {
        id: remedialParticipantId,
        sessionId: remedialSessionId,
        studentId,
        sourceGradeId,
        status: 'assigned',
        sourceScore: 60,
        sourceGradeUpdatedAt: new Date(),
        kktpValue: 75,
        kktpProvenance: 'system_default',
      },
    });
    await prisma.assessmentResponse.create({
      data: {
        id: responseId,
        sessionId,
        studentId,
        startedAt: new Date(),
        submittedAt: new Date(),
        lateSubmissionStatus: 'pending',
        lateAnswers: correctAnswers,
        lateRevision: 1,
        lateMutationId,
        lateSubmittedAt: new Date(),
      },
    });
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.semesterClosure.deleteMany({ where: { semesterId } });
    await prisma.assessmentIntegrityEvent.deleteMany({ where: { responseId } });
    await prisma.assessmentEventOutbox.deleteMany();
    await prisma.grade.deleteMany({ where: { sourceAssessmentSessionId: sessionId } });
    await prisma.assessmentResponse.deleteMany({
      where: { sessionId: { in: [sessionId, remedialSessionId] } },
    });
    await prisma.remedialParticipant.deleteMany({ where: { sessionId: remedialSessionId } });
    await prisma.assessmentSession.deleteMany({
      where: { id: { in: [sessionId, remedialSessionId] } },
    });
    await prisma.grade.deleteMany({ where: { id: sourceGradeId } });
    await prisma.lmsModule.deleteMany({ where: { id: moduleId } });
    await prisma.teachingAssignment.deleteMany({ where: { id: assignmentId } });
    await prisma.student.deleteMany({ where: { id: studentId } });
    await prisma.class.deleteMany({ where: { id: classId } });
    await prisma.question.deleteMany({ where: { teacherId } });
    await prisma.teacher.deleteMany({ where: { id: teacherId } });
    await prisma.user.deleteMany({ where: { id: { in: [teacherUserId, studentUserId] } } });
    await prisma.semester.deleteMany({ where: { id: semesterId } });
    await prisma.$disconnect();
  });

  it('binds remedial monitor, results and analysis to eligible participants, preserving cancelled response history', async () => {
    const extras: Array<{ userId: string; studentId: string }> = [];
    let proofResponseId: string | undefined;
    try {
      for (let i = 0; i < 2; i++) {
        const user = await prisma.user.create({
          data: {
            keycloakId: randomUUID(),
            fullName: `Local remedial outsider ${i}`,
            email: `${randomUUID()}@example.invalid`,
            role: 'SISWA',
          },
        });
        const student = await prisma.student.create({
          data: { userId: user.id, classId, nis: randomUUID().slice(0, 16), joinedAt: new Date() },
        });
        extras.push({ userId: user.id, studentId: student.id });
      }
      const response = await prisma.assessmentResponse.create({
        data: {
          sessionId: remedialSessionId,
          studentId,
          startedAt: new Date(),
          submittedAt: new Date(),
          score: 100,
          answers: correctAnswers,
          itemScores: [],
        },
      });
      proofResponseId = response.id;
      const service = buildActualService();
      const frame = await firstValueFrom(service.streamResults(remedialSessionId, GURU));
      expect(frame.data).toMatchObject({ classStudentCount: 1, selesai: 1, belum: 0 });
      expect((await service.getResults(remedialSessionId, GURU)).classStudentCount).toBe(1);
      await prisma.remedialParticipant.update({
        where: { id: remedialParticipantId },
        data: { status: 'cancelled' },
      });
      const cancelled = await firstValueFrom(service.streamResults(remedialSessionId, GURU));
      expect(cancelled.data).toMatchObject({
        classStudentCount: 0,
        selesai: 0,
        belum: 0,
        roster: [],
      });
      expect((await service.getResults(remedialSessionId, GURU)).responses).toEqual([]);
      expect(
        (await service.getSessionAnalysis(remedialSessionId, GURU)).summary.totalStudents,
      ).toBe(0);
      expect(await prisma.assessmentResponse.count({ where: { id: response.id } })).toBe(1);
    } finally {
      if (proofResponseId)
        await prisma.assessmentResponse.deleteMany({ where: { id: proofResponseId } });
      await prisma.remedialParticipant.update({
        where: { id: remedialParticipantId },
        data: { status: 'assigned' },
      });
      await prisma.student.deleteMany({
        where: { id: { in: extras.map((row) => row.studentId) } },
      });
      await prisma.user.deleteMany({ where: { id: { in: extras.map((row) => row.userId) } } });
    }
  });

  it.each(['uts', 'uas'] as const)(
    'keeps distinct %s results and rejects repeating finalization of the same session',
    async (target) => {
      const ids: string[] = [];
      try {
        for (let i = 0; i < 2; i++) {
          const session = await prisma.assessmentSession.create({
            data: {
              teacherId,
              moduleId,
              teachingAssignmentId: assignmentId,
              classId,
              title: `Local duplicate ${target} ${i}`,
              type: 'sumatif',
              gradeTarget: target,
              status: 'active',
              purpose: 'regular',
              questions,
              academicYear,
              semester: 1,
            },
          });
          ids.push(session.id);
          await prisma.assessmentResponse.create({
            data: {
              sessionId: session.id,
              studentId,
              startedAt: new Date(),
              submittedAt: new Date(),
              score: i === 0 ? 100 : 0,
              answers: correctAnswers,
              itemScores: [],
            },
          });
        }
        const service = buildActualService();
        await service.completeSession(ids[0]!, GURU);
        await service.completeSession(ids[1]!, GURU);
        await expect(service.completeSession(ids[1]!, GURU)).rejects.toMatchObject({ status: 409 });
        const rows = await prisma.grade.findMany({
          where: { sourceAssessmentSessionId: { in: ids } },
        });
        expect(rows).toHaveLength(2);
        expect(rows.find(row => row.sourceAssessmentSessionId === ids[0])?.score.toString()).toBe('100');
        expect(rows.find(row => row.sourceAssessmentSessionId === ids[1])?.score.toString()).toBe('0');
        expect(
          (await prisma.assessmentSession.findUniqueOrThrow({ where: { id: ids[1]! } })).status,
        ).toBe('completed');
        expect(
          await prisma.assessmentEventOutbox.count({
            where: { dedupeKey: `assessment.completed:${ids[1]}` },
          }),
        ).toBe(1);
      } finally {
        const rows = await prisma.grade.findMany({
          where: { sourceAssessmentSessionId: { in: ids } },
          select: { id: true },
        });
        await prisma.assessmentEventOutbox.deleteMany({
          where: {
            dedupeKey: {
              in: [
                ...ids.map((id) => `assessment.completed:${id}`),
                ...rows.map((row) => `grade.submitted:${row.id}`),
              ],
            },
          },
        });
        await prisma.grade.deleteMany({ where: { sourceAssessmentSessionId: { in: ids } } });
        await prisma.assessmentSession.deleteMany({ where: { id: { in: ids } } });
      }
    },
  );

  it('recovers the same draft over HTTP and protects a completed essay score and Gradebook', async () => {
    const bank = new QuestionBankService(prisma as unknown as PrismaService);
    const service = buildActualService();
    const createdQuestions: string[] = [];
    let createdSession: string | undefined;
    let app: NestFastifyApplication | undefined;
    const requestId = randomUUID();
    const receiptId = `assessment-draft:${teacherId}:${requestId}`;
    try {
      const common = {
        subject: 'Pemrograman Web',
        body: '<!--diis-question-html:v1--><p>Amati <strong>data</strong> berikut.</p>',
        difficulty: 'medium',
        tags: [],
      };
      const payloads = [
        {
          ...common,
          type: 'multiple_choice',
          options: [
            { id: 'a', text: 'A' },
            { id: 'b', text: 'B' },
          ],
          answer: 'a',
        },
        { ...common, type: 'true_false', answer: true },
        {
          ...common,
          type: 'matching',
          pairs: [
            { id: 'p1', prompt: 'Dua', match: '2' },
            { id: 'p2', prompt: 'Tiga', match: '3' },
          ],
          answer: { p1: 'p2', p2: 'p1' },
        },
        {
          ...common,
          type: 'essay',
          guideAnswer: 'Alasan yang tepat.',
          rubric: [{ id: 'r1', name: 'Alasan', weight: 100, maxScore: 10 }],
        },
      ];
      for (const payload of payloads) {
        const question = await bank.create(QuestionPayloadSchema.parse(payload), GURU);
        createdQuestions.push(question.id);
        await bank.update(
          question.id,
          QuestionPayloadSchema.parse({
            ...payload,
            body: common.body + '<p>Data diperbarui.</p>',
          }),
          GURU,
        );
        expect((await bank.findOne(question.id, GURU)).body).toContain('<strong>data</strong>');
      }
      app = await openAssessmentHttp(service);
      const headers = teacherHeaders;
      const base = '/assessment/sessions';
      const createPayload = {
        requestId,
        moduleId,
        title: 'Manual four-type QA',
        type: 'formatif',
        classId,
        academicYear,
        semester: 1,
        questionSelections: createdQuestions.map((questionId, order) => ({
          questionId,
          order,
          points: 25,
        })),
      };
      expect(
        (await app.inject({ method: 'POST', url: base, payload: createPayload })).statusCode,
      ).toBe(401);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: base,
            headers,
            payload: { ...createPayload, requestId: 'invalid' },
          })
        ).statusCode,
      ).toBe(400);
      // The first client loses the receipt. The test oracle reads its committed ID from the DB.
      const writes = await Promise.all(
        [1, 2].map(() =>
          app!.inject({ method: 'POST', url: base, headers, payload: createPayload }),
        ),
      );
      expect(writes.map(({ statusCode }) => statusCode)).toEqual([201, 201]);
      createdSession = (await prisma.auditLog.findUniqueOrThrow({ where: { id: receiptId } }))
        .resourceId!;
      expect(writes[1]?.json()).toMatchObject({ id: createdSession, status: 'draft' });
      const retry = await app.inject({
        method: 'POST',
        url: base,
        headers,
        payload: createPayload,
      });
      expect(retry.statusCode).toBe(201);
      expect(retry.json()).toMatchObject({ id: createdSession, status: 'draft' });
      const different = await app.inject({
        method: 'POST',
        url: base,
        headers,
        payload: { ...createPayload, title: 'Changed request' },
      });
      expect(different.statusCode).toBe(409);
      expect(
        await prisma.assessmentSession.count({ where: { teacherId, title: createPayload.title } }),
      ).toBe(1);
      const created = { id: createdSession };
      await service.startSession(created.id, GURU);
      const attempt = await service.startResponse(created.id, SISWA);
      const session = await prisma.assessmentSession.findUniqueOrThrow({
        where: { id: created.id },
      });
      const snapshots = parseSnapshotQuestions(session.questions);
      const answers: AssessmentAnswerMap = {};
      for (const question of snapshots) {
        if (question.type === 'multiple_choice')
          answers[question.id] = { type: question.type, optionId: question.answer };
        if (question.type === 'true_false')
          answers[question.id] = { type: question.type, value: question.answer };
        if (question.type === 'matching')
          answers[question.id] = {
            type: question.type,
            pairs: Object.fromEntries(
              question.pairs.map((pair) => [
                pair.id,
                question.choiceIds![question.answer[pair.id]!]!,
              ]),
            ),
          };
        if (question.type === 'essay')
          answers[question.id] = { type: question.type, text: 'Alasan siswa sintetis.' };
      }
      const mutationId = 'd0000000-0000-4000-8000-000000000001';
      await service.autosaveResponse(created.id, { answers, revision: 1, mutationId }, SISWA);
      const resumed = await service.startResponse(created.id, SISWA);
      expect(resumed.responseId).toBe(attempt.responseId);
      expect(resumed.questions).toEqual(attempt.questions);
      expect(resumed.answers).toEqual(answers);
      await service.submitResponse(created.id, { answers, revision: 1, mutationId }, SISWA);
      const results = await service.getResults(created.id, GURU);
      expect(results).toMatchObject({
        submitted: 1,
        finalCount: 0,
        pendingManualCount: 1,
        avgScore: null,
      });
      expect(results.responses[0]?.score).toBeNull();
      expect(await prisma.grade.count({ where: { sourceAssessmentSessionId: created.id } })).toBe(
        0,
      );
      const completeUrl = `${base}/${created.id}/complete`;
      expect((await app.inject({ method: 'PATCH', url: completeUrl, headers })).statusCode).toBe(409);
      const preview = await app.inject({ method: 'GET', url: `${base}/${created.id}/completion-preview`, headers });
      expect(preview.statusCode).toBe(200);
      const { gradebook } = preview.json<{ gradebook: { version: string } }>();
      expect(gradebook.version).toMatch(/^[a-f0-9]{64}$/);
      const completed = await app.inject({
        method: 'PATCH', url: completeUrl, headers, payload: { version: gradebook.version },
      });
      expect(completed.statusCode).toBe(200);
      const gradeUrl = `${base}/${created.id}/responses/${attempt.responseId}/grade-essay`;
      const essayId = createdQuestions[3]!;
      const grade = (score: number, expectedCriteriaScores: { r1: number } | null) =>
        app!.inject({
          method: 'PATCH',
          url: gradeUrl,
          headers,
          payload: {
            questionId: essayId,
            criteriaScores: { r1: score },
            expectedCriteriaScores,
          },
        });
      expect((await grade(10, null)).statusCode).toBe(200);
      expect((await grade(0, null)).statusCode).toBe(409);
      expect(
        await prisma.assessmentResponse.findUnique({ where: { id: attempt.responseId } }),
      ).toMatchObject({ score: 100 });
      expect(
        await prisma.grade.findMany({
          where: { sourceAssessmentSessionId: created.id },
          select: { score: true },
        }),
      ).toEqual([{ score: new Prisma.Decimal(100) }]);
      expect((await grade(0, { r1: 10 })).statusCode).toBe(200);
      expect(
        await prisma.grade.findMany({
          where: { sourceAssessmentSessionId: created.id },
          select: { score: true },
        }),
      ).toEqual([{ score: new Prisma.Decimal(75) }]);
    } finally {
      await app?.close();
      await prisma.auditLog.deleteMany({ where: { id: receiptId } });
      if (createdSession) {
        await prisma.assessmentEventOutbox.deleteMany({
          where: { payload: { path: ['sessionId'], equals: createdSession } },
        });
        await prisma.grade.deleteMany({ where: { sourceAssessmentSessionId: createdSession } });
        await prisma.assessmentResponse.deleteMany({ where: { sessionId: createdSession } });
        await prisma.assessmentSession.deleteMany({ where: { id: createdSession } });
      }
      await prisma.question.deleteMany({ where: { id: { in: createdQuestions } } });
    }
  });

  it.each([
    { action: 'pemulihan', change: 'akun nonaktif', recover: true },
    { action: 'pemulihan', change: 'izin dicabut', recover: true },
    { action: 'pemulihan', change: 'penugasan berubah', recover: true },
    { action: 'pembuatan', change: 'akun nonaktif', recover: false },
  ])(
    'denies queued draft $action after $change',
    async ({ change, recover }) => {
      const bank = new QuestionBankService(prisma as unknown as PrismaService);
      const question = await bank.create(
        QuestionPayloadSchema.parse({
          subject: 'Pemrograman Web',
          body: 'Pertanyaan integrasi sintetis.',
          type: 'true_false',
          answer: true,
          difficulty: 'medium',
          tags: [],
        }),
        GURU,
      );
      const requestId = randomUUID();
      const receiptId = `assessment-draft:${teacherId}:${requestId}`;
      const payload = {
        requestId,
        moduleId,
        title: `QA kewenangan draf ${requestId}`,
        type: 'formatif',
        classId,
        academicYear,
        semester: 1,
        questionSelections: [{ questionId: question.id, order: 0, points: 10 }],
      };
      const period = new AcademicPeriodService(
        prisma as unknown as PrismaService,
        new PermissionsService(prisma as unknown as PrismaService),
      );
      const app = await openAssessmentHttp(buildActualService(period));
      const createDraft = () =>
        app.inject({
          method: 'POST',
          url: '/assessment/sessions',
          headers: teacherHeaders,
          payload,
        });
      let overrideId: string | undefined;
      let originalId: string | undefined;

      const restore = async () => {
        if (change === 'akun nonaktif') {
          await prisma.user.update({ where: { id: teacherUserId }, data: { isActive: true } });
        } else if (change === 'penugasan berubah') {
          await prisma.teachingAssignment.update({
            where: { id: assignmentId },
            data: { subject: 'Pemrograman Web' },
          });
        } else if (overrideId) {
          await prisma.userPermissionOverride.delete({ where: { id: overrideId } });
          overrideId = undefined;
        }
      };

      try {
        if (recover) {
          const original = await createDraft();
          expect(original.statusCode).toBe(201);
          originalId = original.json<{ id: string }>().id;
        }
        const locked = deferred();
        const release = deferred();
        let blockerPid: number;
        const blocker = prisma.$transaction(
          async (tx) => {
            const [connection] = await tx.$queryRaw<
              { pid: number }[]
            >`SELECT pg_backend_pid() AS pid`;
            blockerPid = connection!.pid;
            if (recover) {
              await tx.$executeRaw(
                Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${receiptId}, 0))`,
              );
            } else {
              await period.acquireCutoverLock(tx);
            }
            locked.resolve();
            await release.promise;
          },
          { timeout: 10_000 },
        );
        await Promise.race([locked.promise, blocker]);
        const queued = createDraft();
        let denied: Awaited<ReturnType<typeof createDraft>>;
        try {
          const deadline = Date.now() + 2_000;
          let waiting = false;
          while (!waiting && Date.now() < deadline) {
            const [probe] = await prisma.$queryRaw<{ waiting: boolean }[]>`
              SELECT EXISTS (
                SELECT 1 FROM pg_stat_activity
                WHERE datname = current_database() AND wait_event = 'advisory'
                  AND ${blockerPid!}::integer = ANY(pg_blocking_pids(pid))
              ) AS waiting
            `;
            waiting = probe?.waiting ?? false;
            if (!waiting) await new Promise((resolve) => setTimeout(resolve, 10));
          }
          expect(waiting).toBe(true);

          if (change === 'akun nonaktif') {
            await prisma.user.update({ where: { id: teacherUserId }, data: { isActive: false } });
          } else if (change === 'penugasan berubah') {
            await prisma.teachingAssignment.update({
              where: { id: assignmentId },
              data: { subject: 'Penugasan QA pengganti' },
            });
          } else {
            const permission = await prisma.permission.findUniqueOrThrow({
              where: { code: 'lms.own.manage' },
            });
            const override = await prisma.userPermissionOverride.create({
              data: { userId: teacherUserId, permissionId: permission.id, grant: false },
            });
            overrideId = override.id;
          }
        } finally {
          release.resolve();
          await blocker;
          denied = await queued;
        }
        expect(denied.statusCode).toBe(403);
        expect(denied.json()).not.toHaveProperty('questions');
        expect(denied.json()).not.toHaveProperty('id');
        const scope = { teacherId, title: payload.title };
        expect(await prisma.assessmentSession.count({ where: scope })).toBe(recover ? 1 : 0);
        const receipt = await prisma.auditLog.findUnique({ where: { id: receiptId } });
        expect(receipt?.resourceId).toBe(originalId);

        await restore();
        const allowed = await createDraft();
        expect(allowed.statusCode).toBe(201);
        expect(allowed.json()).toMatchObject({ status: 'draft' });
        if (originalId) expect(allowed.json()).toHaveProperty('id', originalId);
        expect(await prisma.assessmentSession.count({ where: scope })).toBe(1);
      } finally {
        await restore();
        await app.close();
        await prisma.auditLog.deleteMany({ where: { id: receiptId } });
        await prisma.assessmentSession.deleteMany({ where: { teacherId, title: payload.title } });
        await prisma.question.delete({ where: { id: question.id } });
      }
    },
    15_000,
  );

  it('records module opening separately from completion without regressing completed progress', async () => {
    const period = new AcademicPeriodService(
      prisma as unknown as PrismaService,
      {} as PermissionsService,
    );
    const lms = new LmsService(prisma as unknown as PrismaService, period);
    try {
      expect(await lms.updateProgress(moduleId, { progress: 0 }, SISWA)).toMatchObject({
        progress: 0,
        status: 'active',
        completedAt: null,
      });
      const completed = await lms.updateProgress(moduleId, { progress: 100 }, SISWA);
      const replay = await lms.updateProgress(moduleId, { progress: 0 }, SISWA);
      expect(replay).toMatchObject({
        progress: 100,
        status: 'completed',
        completedAt: completed.completedAt,
      });
    } finally {
      await prisma.lmsModuleProgress.deleteMany({ where: { moduleId, studentId } });
    }
  });

  it('makes manual-create retries durable, preserves later edits and never resurrects a deleted question', async () => {
    const bank = new QuestionBankService(prisma as unknown as PrismaService);
    const requestId = 'e0000000-0000-4000-8000-000000000001';
    const payload = {
      requestId,
      subject: 'Pemrograman Web',
      type: 'true_false',
      body: 'Retry manual tidak membuat soal ganda.',
      answer: true,
      difficulty: 'medium',
      tags: [],
    };
    let savedId: string | undefined;
    try {
      const responses = await Promise.all(
        Array.from({ length: 4 }, () => bank.create(CreateQuestionSchema.parse(payload), GURU)),
      );
      savedId = responses[0]!.id;
      expect(new Set(responses.map((row) => row.id)).size).toBe(1);
      expect(await prisma.question.count({ where: { teacherId, body: payload.body } })).toBe(1);
      await expect(
        bank.create(
          CreateQuestionSchema.parse({ ...payload, body: 'Isi berbeda dengan key yang sama.' }),
          GURU,
        ),
      ).rejects.toThrow('isi soal berbeda');
      const { requestId: _requestId, ...authoringPayload } = payload;
      const edited = QuestionPayloadSchema.parse(authoringPayload);
      await bank.update(
        savedId,
        { ...edited, body: 'Edit yang lebih baru tetap dipertahankan.' },
        GURU,
      );
      expect((await bank.create(CreateQuestionSchema.parse(payload), GURU)).body).toBe(
        'Edit yang lebih baru tetap dipertahankan.',
      );
      await bank.remove(savedId, GURU);
      await expect(bank.create(CreateQuestionSchema.parse(payload), GURU)).rejects.toThrow(
        'sudah dihapus',
      );
      expect(await prisma.question.count({ where: { id: savedId } })).toBe(0);
    } finally {
      if (savedId) await prisma.question.deleteMany({ where: { id: savedId } });
      await prisma.questionImportRow.deleteMany({
        where: { teacherId, batchKey: `manual:${requestId}` },
      });
    }
  });

  it('does not resurrect a deleted CSV question on replay of its completed import receipt', async () => {
    const bank = new QuestionBankService(prisma as unknown as PrismaService);
    const batchKey = 'csv-tombstone-qa-20261026';
    const question = QuestionPayloadSchema.parse({
      subject: 'Pemrograman Web',
      type: 'true_false',
      body: 'CSV tombstone sintetis.',
      answer: true,
      difficulty: 'easy',
      tags: [],
    });
    const dto = { subject: question.subject, batchKey, rows: [{ rowKey: 'row-1', question }] };
    try {
      expect(await bank.importQuestionsCsv(dto, GURU)).toEqual({ imported: 1, errors: [] });
      const receipt = await prisma.questionImportRow.findUniqueOrThrow({
        where: { teacherId_batchKey_rowKey: { teacherId, batchKey, rowKey: 'row-1' } },
      });
      await bank.remove(receipt.questionId!, GURU);
      const replay = await bank.importQuestionsCsv(dto, GURU);
      expect(replay.imported).toBe(0);
      expect(replay.errors[0]?.message).toContain('sudah dihapus');
      expect(await prisma.question.count({ where: { teacherId, body: question.body } })).toBe(0);
    } finally {
      await prisma.questionImportRow.deleteMany({ where: { teacherId, batchKey } });
    }
  });

  it.each([true, false])(
    'serializes regular draft edit and activation without overwriting acknowledged edits (edit first=%s)',
    async (editFirst) => {
      const service = buildActualService();
      const replacement = await prisma.question.create({
        data: {
          teacherId,
          subject: 'Pemrograman Web',
          type: 'true_false',
          body: 'Snapshot terbaru harus dipertahankan.',
          answer: 'true',
          difficulty: 'easy',
          tags: [],
        },
      });
      try {
        await prisma.assessmentSession.update({
          where: { id: sessionId },
          data: { status: 'draft', questions },
        });
        const gate = pauseFirstSessionLock(service);
        const edit = () =>
          service.update(
            sessionId,
            { questionSelections: [{ questionId: replacement.id, points: 100, order: 0 }] },
            GURU,
          );
        const activate = () => service.startSession(sessionId, GURU);
        const first = editFirst ? edit() : activate();
        await gate.firstLocked;
        const second = editFirst ? activate() : edit();
        await gate.secondAttempted;
        gate.release();
        const outcomes = await Promise.allSettled([first, second]);
        expect(outcomes[0]?.status).toBe('fulfilled');
        const current = await prisma.assessmentSession.findUniqueOrThrow({
          where: { id: sessionId },
        });
        expect(current.status).toBe('active');
        if (editFirst) {
          expect(outcomes[1]?.status).toBe('fulfilled');
          expect(parseSnapshotQuestions(current.questions)[0]?.id).toBe(replacement.id);
        } else {
          expect(outcomes[1]?.status).toBe('rejected');
          expect((outcomes[1] as PromiseRejectedResult).reason.constructor.name).toBe(
            'ConflictException',
          );
          expect(parseSnapshotQuestions(current.questions)[0]?.id).toBe(questionId);
        }
      } finally {
        await prisma.assessmentSession.update({
          where: { id: sessionId },
          data: { status: 'active', questions },
        });
        await prisma.question.delete({ where: { id: replacement.id } });
      }
    },
  );

  it.each(['draft', 'active'] as const)(
    'persists secure legacy-draft upgrade or contains already-active legacy matching (%s)',
    async (status) => {
      const legacy = {
        id: questionId,
        type: 'matching',
        subject: 'Pemrograman Web',
        body: 'Pasangkan dua pernyataan.',
        difficulty: 'medium',
        tags: [],
        points: 100,
        pairs: [
          { id: 'p1', prompt: 'Dua', match: '2' },
          { id: 'p2', prompt: 'Tiga', match: '3' },
        ],
        answer: { p1: 'p1', p2: 'p2' },
      };
      const created = await prisma.assessmentSession.create({
        data: {
          teacherId,
          classId,
          moduleId,
          teachingAssignmentId: assignmentId,
          title: 'Legacy fixture QA',
          type: 'formatif',
          status,
          academicYear,
          semester: 1,
          questions: [legacy],
        },
      });
      const service = buildActualService();
      try {
        if (status === 'draft') {
          await service.startSession(created.id, GURU);
          const stored = await prisma.assessmentSession.findUniqueOrThrow({
            where: { id: created.id },
          });
          const parsed = parseSnapshotQuestions(stored.questions)[0]!;
          expect(parsed).toHaveProperty('choiceIds');
          const first = await service.startResponse(created.id, SISWA);
          const resumed = await service.startResponse(created.id, SISWA);
          expect(resumed.questions).toEqual(first.questions);
        } else {
          const response = await prisma.assessmentResponse.create({
            data: {
              sessionId: created.id,
              studentId,
              startedAt: new Date(),
              submittedAt: null,
              answers: {},
              questionOrder: [questionId],
            },
          });
          const before = await prisma.assessmentResponse.findUniqueOrThrow({
            where: { id: response.id },
          });
          await expect(service.startResponse(created.id, SISWA)).rejects.toThrow(
            'Sesi menjodohkan lama',
          );
          await expect(
            service.autosaveResponse(
              created.id,
              { answers: {}, revision: 1, mutationId: submitMutationId },
              SISWA,
            ),
          ).rejects.toThrow('Sesi menjodohkan lama');
          await expect(
            service.submitResponse(
              created.id,
              { answers: {}, revision: 1, mutationId: submitMutationId },
              SISWA,
            ),
          ).rejects.toThrow('Sesi menjodohkan lama');
          expect(
            await prisma.assessmentResponse.findUniqueOrThrow({ where: { id: response.id } }),
          ).toEqual(before);
          const visible = await service.findOne(created.id, SISWA);
          expect(visible).toMatchObject({
            questions: [],
            questionCount: 1,
            attemptBlockedReason: expect.any(String),
          });
        }
      } finally {
        await prisma.assessmentResponse.deleteMany({ where: { sessionId: created.id } });
        await prisma.assessmentSession.delete({ where: { id: created.id } });
      }
    },
  );

  it.each([true, false])(
    'uses consistent session-before-cutover locks for remedial activation/cancellation (activation first=%s)',
    async (activationFirst) => {
      await resetForRemedialStart();
      await prisma.assessmentSession.update({
        where: { id: remedialSessionId },
        data: { status: 'draft' },
      });
      const service = buildActualService();
      const gate = pauseFirstSessionLock(service);
      const activate = () => service.activateRemedialSession(remedialSessionId, GURU);
      const cancel = () =>
        service.cancelRemedialSession(
          remedialSessionId,
          { reason: 'Pengujian konkurensi sintetis' },
          GURU,
        );
      const first = activationFirst ? activate() : cancel();
      await gate.firstLocked;
      const second = activationFirst ? cancel() : activate();
      await gate.secondAttempted;
      gate.release();
      const outcomes = await Promise.allSettled([first, second]);
      expect(outcomes[0]?.status).toBe('fulfilled');
      for (const outcome of outcomes)
        if (outcome.status === 'rejected')
          expect(outcome.reason.constructor.name).toBe('ConflictException');
      expect(
        (await prisma.assessmentSession.findUniqueOrThrow({ where: { id: remedialSessionId } }))
          .status,
      ).toBe('cancelled');
    },
  );

  it('allows exactly one concurrent pending-to-final decision', async () => {
    await resetForLateReview();
    const [accepted, rejected] = await Promise.all([
      prisma.assessmentResponse.updateMany({
        where: { id: responseId, lateSubmissionStatus: 'pending' },
        data: { lateSubmissionStatus: 'accepted' },
      }),
      prisma.assessmentResponse.updateMany({
        where: { id: responseId, lateSubmissionStatus: 'pending' },
        data: { lateSubmissionStatus: 'rejected' },
      }),
    ]);

    expect([accepted.count, rejected.count].sort()).toEqual([0, 1]);
  });

  it('rejects an unknown late-submission state at the database boundary', async () => {
    await expect(
      prisma.$executeRawUnsafe(
        `UPDATE academic.assessment_responses
         SET late_submission_status = 'silently_graded'
         WHERE id = $1::uuid`,
        responseId,
      ),
    ).rejects.toThrow();
  });

  it('runs actual completion before actual late review and reconciles Grade plus outbox once', async () => {
    await resetForLateReview();
    const service = buildActualService();
    const pause = pauseFirstSessionLock(service);

    const completion = service.completeSession(sessionId, GURU);
    await pause.firstLocked;
    const review = service.reviewLateSubmission(
      sessionId,
      responseId,
      { decision: 'accept', note: 'Koneksi putus dikonfirmasi setelah ujian.' },
      GURU,
    );
    await pause.secondAttempted;
    pause.release();
    await Promise.all([completion, review]);

    const response = await prisma.assessmentResponse.findUniqueOrThrow({
      where: { id: responseId },
      select: { score: true, lateSubmissionStatus: true },
    });
    expect(response).toMatchObject({ score: 100, lateSubmissionStatus: 'accepted' });
    await expectOneGradeAndOutbox(100);
  });

  it('runs actual submit before actual completion so Grade and outbox see the score', async () => {
    await resetForOrdinarySubmit();
    const service = buildActualService();
    const pause = pauseFirstSessionLock(service);

    const submit = service.submitResponse(
      sessionId,
      {
        answers: correctAnswers,
        revision: 1,
        mutationId: submitMutationId,
        signals: [],
      },
      SISWA,
    );
    await pause.firstLocked;
    const completion = service.completeSession(sessionId, GURU);
    await pause.secondAttempted;
    pause.release();
    await Promise.all([submit, completion]);

    const response = await prisma.assessmentResponse.findUniqueOrThrow({
      where: { id: responseId },
      select: { score: true, submittedAt: true, lateSubmissionStatus: true },
    });
    expect(response.score).toBe(100);
    expect(response.submittedAt).not.toBeNull();
    expect(response.lateSubmissionStatus).toBeNull();
    await expectOneGradeAndOutbox(100);
  });

  it('rejects actual new start when completion commits before the start lock', async () => {
    await resetForNewStart();
    const service = buildActualService();
    const pause = pauseFirstSessionBeforeLock(service);

    const start = service.startResponse(sessionId, SISWA);
    await pause.firstAttempted;
    await service.completeSession(sessionId, GURU);
    pause.release();

    await expect(start).rejects.toThrow('Sesi tidak aktif — tidak bisa dimulai');
    await expect(
      prisma.assessmentResponse.count({ where: { sessionId, studentId } }),
    ).resolves.toBe(0);
  });

  it('keeps the actual start resumable when it commits before completion', async () => {
    await resetForNewStart();
    const service = buildActualService();
    const pause = pauseFirstSessionLock(service);

    const start = service.startResponse(sessionId, SISWA);
    await pause.firstLocked;
    const completion = service.completeSession(sessionId, GURU);
    await pause.secondAttempted;
    pause.release();
    const [started] = await Promise.all([start, completion]);

    const resumed = await service.startResponse(sessionId, SISWA);
    expect(resumed.responseId).toBe(started.responseId);
    expect(resumed.startedAt).toEqual(started.startedAt);
    await expect(
      prisma.assessmentResponse.count({ where: { sessionId, studentId } }),
    ).resolves.toBe(1);
    await expect(
      prisma.assessmentSession.findUnique({ where: { id: sessionId }, select: { status: true } }),
    ).resolves.toEqual({ status: 'completed' });
  });

  it('rejects actual remedial start when cancellation commits before the session lock', async () => {
    await resetForRemedialStart();
    const service = buildActualService();
    const pause = pauseFirstSessionBeforeLock(service);

    const start = service.startResponse(remedialSessionId, SISWA);
    await pause.firstAttempted;
    await service.cancelRemedialSession(
      remedialSessionId,
      { reason: 'Dibatalkan sebelum siswa mulai.' },
      GURU,
    );
    pause.release();

    await expect(start).rejects.toThrow('Sesi remedial tidak ditugaskan kepada Anda');
    await expect(
      prisma.assessmentResponse.count({ where: { sessionId: remedialSessionId, studentId } }),
    ).resolves.toBe(0);
    await expect(
      prisma.assessmentSession.findUnique({
        where: { id: remedialSessionId },
        select: { status: true },
      }),
    ).resolves.toEqual({ status: 'cancelled' });
    await expect(
      prisma.remedialParticipant.findUnique({
        where: { id: remedialParticipantId },
        select: { status: true },
      }),
    ).resolves.toEqual({ status: 'cancelled' });
  });

  it('serializes cancellation after an actual remedial start and leaves one consistent attempt', async () => {
    await resetForRemedialStart();
    const service = buildActualService();
    const pause = pauseFirstSessionLock(service);

    const start = service.startResponse(remedialSessionId, SISWA);
    await pause.firstLocked;
    const cancellation = service.cancelRemedialSession(
      remedialSessionId,
      { reason: 'Dibatalkan setelah siswa mulai.' },
      GURU,
    );
    await pause.secondAttempted;
    pause.release();
    await Promise.all([start, cancellation]);

    await expect(
      prisma.assessmentResponse.count({ where: { sessionId: remedialSessionId, studentId } }),
    ).resolves.toBe(1);
    await expect(
      prisma.assessmentSession.findUnique({
        where: { id: remedialSessionId },
        select: { status: true },
      }),
    ).resolves.toEqual({ status: 'cancelled' });
    await expect(
      prisma.remedialParticipant.findUnique({
        where: { id: remedialParticipantId },
        select: { status: true },
      }),
    ).resolves.toEqual({ status: 'cancelled' });
  });

  async function expectLockBarrierReached(promise: Promise<void>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        promise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error('Expected lock barrier was not reached')),
            3000,
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function expectAdvisoryWait(pid: number): Promise<void> {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const [row] = await prisma.$queryRaw<Array<{ waiting: boolean }>>(
        Prisma.sql`SELECT EXISTS (
          SELECT 1 FROM pg_locks
          WHERE pid = ${pid} AND locktype = 'advisory' AND NOT granted
        ) AS waiting`,
      );
      if (row?.waiting) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('Expected PostgreSQL advisory lock waiter was not observed');
  }

  async function createClosureInTransaction(tx: Prisma.TransactionClient) {
    const semester = await tx.semester.findUniqueOrThrow({ where: { id: semesterId } });
    return tx.semesterClosure.create({
      data: {
        academicYearId: semester.academicYearId,
        semesterId,
        closedByUserId: teacherUserId,
        readinessVersion: 'local-lock-proof',
        readinessHash: 'local-synthetic-readiness',
        idempotencyKey: `local-shared-cutover-${randomUUID()}`,
        snapshot: {},
      },
    });
  }

  async function prepareForSharedAutosave(): Promise<void> {
    // Earlier lifecycle controls deliberately replace the original attempt ID.
    // Recreate the canonical response instead of depending on test order.
    await resetForNewStart();
    await prisma.assessmentResponse.create({
      data: { id: responseId, sessionId, studentId, startedAt: new Date(), answers: {} },
    });
  }

  it('lets actual autosaves for different pupils hold the same shared period barrier concurrently', async () => {
    await prepareForSharedAutosave();
    const extraUserId = randomUUID();
    const extraStudentId = randomUUID();
    const extraKeycloakId = randomUUID();
    const period = new AcademicPeriodService(
      prisma as unknown as PrismaService,
      {} as PermissionsService,
    );
    const service = buildActualService(period);
    const firstLocked = deferred();
    const secondLocked = deferred();
    const release = deferred();
    const original = period.assertWritablePeriodWithSharedCutoverLock.bind(period);
    let invocation = 0;
    jest
      .spyOn(period, 'assertWritablePeriodWithSharedCutoverLock')
      .mockImplementation(async (tx, input) => {
        const current = ++invocation;
        const result = await original(tx, input);
        if (current === 1) {
          firstLocked.resolve();
          await release.promise;
        } else secondLocked.resolve();
        return result;
      });
    const saves: Array<Promise<unknown>> = [];
    try {
      await prisma.user.create({
        data: {
          id: extraUserId,
          keycloakId: extraKeycloakId,
          email: `${extraUserId}@example.invalid`,
          fullName: 'Local concurrent pupil',
          role: 'SISWA',
        },
      });
      await prisma.student.create({
        data: {
          id: extraStudentId,
          userId: extraUserId,
          nis: extraStudentId.slice(0, 20),
          classId,
          joinedAt: new Date(),
        },
      });
      await prisma.assessmentResponse.create({
        data: { sessionId, studentId: extraStudentId, startedAt: new Date() },
      });
      saves.push(
        service.autosaveResponse(
          sessionId,
          { answers: correctAnswers, revision: 1, mutationId: randomUUID() },
          SISWA,
        ),
      );
      await expectLockBarrierReached(firstLocked.promise);
      const other = service.autosaveResponse(
        sessionId,
        { answers: correctAnswers, revision: 1, mutationId: randomUUID() },
        { ...SISWA, keycloakId: extraKeycloakId },
      );
      saves.push(other);
      await expectLockBarrierReached(secondLocked.promise);
      await expect(other).resolves.toMatchObject({ saved: true, revision: 1 });
      release.resolve();
      await Promise.all(saves);
      expect(
        await prisma.assessmentResponse.count({ where: { sessionId, clientRevision: 1 } }),
      ).toBe(2);
    } finally {
      release.resolve();
      await Promise.allSettled(saves);
      await prisma.assessmentResponse.deleteMany({ where: { studentId: extraStudentId } });
      await prisma.student.deleteMany({ where: { id: extraStudentId } });
      await prisma.user.deleteMany({ where: { id: extraUserId } });
    }
  });

  it('makes an exclusive period closure wait for an earlier actual autosave and observe its committed revision', async () => {
    await prepareForSharedAutosave();
    const period = new AcademicPeriodService(
      prisma as unknown as PrismaService,
      {} as PermissionsService,
    );
    const service = buildActualService(period);
    const locked = deferred();
    const release = deferred();
    const closeAttempted = deferred();
    const original = period.assertWritablePeriodWithSharedCutoverLock.bind(period);
    jest
      .spyOn(period, 'assertWritablePeriodWithSharedCutoverLock')
      .mockImplementation(async (tx, input) => {
        const result = await original(tx, input);
        locked.resolve();
        await release.promise;
        return result;
      });
    let closePid = 0;
    const pending: Array<Promise<unknown>> = [];
    try {
      const saving = service.autosaveResponse(
        sessionId,
        { answers: correctAnswers, revision: 1, mutationId: randomUUID() },
        SISWA,
      );
      pending.push(saving);
      await expectLockBarrierReached(locked.promise);
      const closing = prisma.$transaction(
        async (tx) => {
          const [backend] = await tx.$queryRaw<
            Array<{ pid: number }>
          >`SELECT pg_backend_pid() AS pid`;
          closePid = backend!.pid;
          closeAttempted.resolve();
          await period.acquireCutoverLock(tx);
          const saved = await tx.assessmentResponse.findUniqueOrThrow({
            where: { id: responseId },
          });
          expect(saved.clientRevision).toBe(1);
          return createClosureInTransaction(tx);
        },
        { timeout: 10000 },
      );
      pending.push(closing);
      await expectLockBarrierReached(closeAttempted.promise);
      await expectAdvisoryWait(closePid);
      release.resolve();
      await Promise.all(pending);
      expect(await prisma.semesterClosure.count({ where: { semesterId } })).toBe(1);
    } finally {
      release.resolve();
      await Promise.allSettled(pending);
      await prisma.semesterClosure.deleteMany({ where: { semesterId } });
    }
  });

  it.each([true, false])(
    'rechecks the period after waiting for an exclusive closure transaction (committed=%s)',
    async (commit) => {
      await prepareForSharedAutosave();
      const before = await prisma.assessmentResponse.findUniqueOrThrow({
        where: { id: responseId },
      });
      const period = new AcademicPeriodService(
        prisma as unknown as PrismaService,
        {} as PermissionsService,
      );
      const service = buildActualService(period);
      const closureReady = deferred();
      const releaseClosure = deferred();
      const saveAttempted = deferred();
      const original = period.assertWritablePeriodWithSharedCutoverLock.bind(period);
      let savePid = 0;
      jest
        .spyOn(period, 'assertWritablePeriodWithSharedCutoverLock')
        .mockImplementation(async (tx, input) => {
          const [backend] = await tx.$queryRaw<
            Array<{ pid: number }>
          >`SELECT pg_backend_pid() AS pid`;
          savePid = backend!.pid;
          saveAttempted.resolve();
          return original(tx, input);
        });
      const pending: Array<Promise<unknown>> = [];
      try {
        const closing = prisma.$transaction(
          async (tx) => {
            await period.acquireCutoverLock(tx);
            await createClosureInTransaction(tx);
            closureReady.resolve();
            await releaseClosure.promise;
            if (!commit) throw new Error('Synthetic closure rollback');
          },
          { timeout: 10000 },
        );
        const closeOutcome = closing.then(
          () => 'committed',
          (error: Error) => error.message,
        );
        pending.push(closeOutcome);
        await expectLockBarrierReached(closureReady.promise);
        const saving = service.autosaveResponse(
          sessionId,
          { answers: correctAnswers, revision: 1, mutationId: randomUUID() },
          SISWA,
        );
        const saveOutcome = saving.then(
          (value) => ({ value }),
          (error: Error) => ({ error }),
        );
        pending.push(saveOutcome);
        await expectLockBarrierReached(saveAttempted.promise);
        await expectAdvisoryWait(savePid);
        releaseClosure.resolve();
        const outcome = await saveOutcome;
        if (commit) {
          expect(outcome).toHaveProperty('error');
          if ('error' in outcome)
            expect(outcome.error.message).toContain('Periode semester sudah ditutup');
          expect(
            await prisma.assessmentResponse.findUniqueOrThrow({ where: { id: responseId } }),
          ).toEqual(before);
          expect(await closeOutcome).toBe('committed');
        } else {
          expect(outcome).toMatchObject({ value: { saved: true, revision: 1 } });
          expect(await closeOutcome).toBe('Synthetic closure rollback');
          expect(await prisma.semesterClosure.count({ where: { semesterId } })).toBe(0);
        }
      } finally {
        releaseClosure.resolve();
        await Promise.allSettled(pending);
        await prisma.semesterClosure.deleteMany({ where: { semesterId } });
      }
    },
  );

  it('queues latest submit behind autosave while JP readers hold real PostgreSQL connections', async () => {
    await prepareForSharedAutosave();
    await resetForOrdinarySubmit();
    const service = buildActualService();
    // A one-slot lane makes ordering deterministic in this correctness proof;
    // benchmark and production limits are not changed by the test.
    const admission = new AssessmentWriteAdmission(1, 8, 5000, 2);
    (service as unknown as { writeAdmission: AssessmentWriteAdmission }).writeAdmission = admission;
    const writeHold = deferred(),
      readHold = deferred(),
      readersStarted = deferred();
    let entered = 0;
    const readers = ['reader-a', 'reader-b'].map((key) =>
      withJpRead(prisma, key, () =>
        prisma.$transaction(
          async (tx) => {
            await tx.user.count();
            if (++entered === 2) readersStarted.resolve();
            await readHold.promise;
          },
          { timeout: 10000 },
        ),
      ),
    );
    const blocker = admission.run('qa-occupied-writer', () => writeHold.promise);
    const newest = randomUUID();
    const save = service.autosaveResponse(
      sessionId,
      {
        answers: { [questionId]: { type: 'multiple_choice', optionId: 'b' } },
        revision: 1,
        mutationId: randomUUID(),
      },
      SISWA,
    );
    const submit = service.submitResponse(
      sessionId,
      { answers: correctAnswers, revision: 2, mutationId: newest },
      SISWA,
    );
    const pending = [save, submit, ...readers, blocker];
    for (const op of pending) void op.catch(() => undefined);
    try {
      await readersStarted.promise;
      const until = Date.now() + 2000;
      while (
        (admission as unknown as { waiting: unknown[] }).waiting.length < 2 &&
        Date.now() < until
      )
        await new Promise((r) => setTimeout(r, 5));
      expect((admission as unknown as { waiting: unknown[] }).waiting).toHaveLength(2);
      writeHold.resolve();
      await Promise.all([save, submit]);
      expect(
        await prisma.assessmentResponse.findUniqueOrThrow({ where: { id: responseId } }),
      ).toMatchObject({
        clientRevision: 2,
        lastMutationId: newest,
        answers: correctAnswers,
        score: 100,
      });
      await service.completeSession(sessionId, GURU);
      expect(
        await prisma.grade.count({ where: { sourceAssessmentSessionId: sessionId, studentId } }),
      ).toBe(1);
      expect(
        await prisma.assessmentEventOutbox.count({ where: { eventType: 'grade.submitted' } }),
      ).toBe(1);
    } finally {
      writeHold.resolve();
      readHold.resolve();
      await Promise.allSettled(pending);
    }
  });

  it('preserves monotonic revision CAS for two actual autosaves sharing a period lock', async () => {
    await prepareForSharedAutosave();
    const period = new AcademicPeriodService(
      prisma as unknown as PrismaService,
      {} as PermissionsService,
    );
    const service = buildActualService(period);
    const bothLocked = deferred();
    const release = deferred();
    const original = period.assertWritablePeriodWithSharedCutoverLock.bind(period);
    let locked = 0;
    jest
      .spyOn(period, 'assertWritablePeriodWithSharedCutoverLock')
      .mockImplementation(async (tx, input) => {
        const result = await original(tx, input);
        if (++locked === 2) bothLocked.resolve();
        await release.promise;
        return result;
      });
    const newestMutationId = randomUUID();
    const pending = [
      service.autosaveResponse(
        sessionId,
        {
          answers: { [questionId]: { type: 'multiple_choice', optionId: 'b' } },
          revision: 1,
          mutationId: randomUUID(),
        },
        SISWA,
      ),
      service.autosaveResponse(
        sessionId,
        { answers: correctAnswers, revision: 2, mutationId: newestMutationId },
        SISWA,
      ),
    ];
    try {
      await expectLockBarrierReached(bothLocked.promise);
      release.resolve();
      await Promise.all(pending);
      expect(
        await prisma.assessmentResponse.findUniqueOrThrow({ where: { id: responseId } }),
      ).toMatchObject({
        clientRevision: 2,
        lastMutationId: newestMutationId,
        answers: correctAnswers,
        submittedAt: null,
      });
    } finally {
      release.resolve();
      await Promise.allSettled(pending);
    }
  });
});
