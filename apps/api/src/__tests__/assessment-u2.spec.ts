jest.mock('@smk/logger', () => ({
  logger: { error: jest.fn(), info: jest.fn(), warn: jest.fn(), debug: jest.fn() },
  auditLog: jest.fn(),
}));

import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import { AuthUser } from '@smk/auth';
import { AssessmentService } from '../assessment/assessment.service';
import { RemedialController } from '../assessment/remedial.controller';
import {
  CreateAssessmentSessionSchema,
  CreateRemedialSessionSchema,
  FamilyRemedialQuerySchema,
  FinalizeRemedialParticipantSchema,
  ListAssessmentSessionSchema,
  RetryRemedialParticipantSchema,
  ReviewLateSubmissionSchema,
  SubmitResponseSchema,
} from '../assessment/dto/assessment.dto';
import { QuestionPayloadSchema } from '../assessment/assessment-contract';
import { secureMatchingSnapshot } from '../assessment/assessment-runtime';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationService } from '../notification/notification.service';
import { AcademicPeriodService } from '../academic-period/academic-period.service';
import { PermissionsService } from '../permissions/permissions.service';

const SISWA: AuthUser = {
  keycloakId: 'kc-siswa',
  username: 'siswa1',
  roles: ['SISWA'],
} as AuthUser;
const GURU: AuthUser = { keycloakId: 'kc-guru', username: 'guru1', roles: ['GURU'] } as AuthUser;
const SUPER_ADMIN: AuthUser = {
  keycloakId: 'kc-sa',
  username: 'sa',
  roles: ['SUPER_ADMIN'],
} as AuthUser;
const ORANG_TUA: AuthUser = {
  keycloakId: 'kc-ortu',
  username: 'ortu1',
  roles: ['ORANG_TUA'],
} as AuthUser;

const MC_ID = '11111111-1111-4111-8111-111111111111';
const TF_ID = '22222222-2222-4222-8222-222222222222';
const MATCH_ID = '33333333-3333-4333-8333-333333333333';
const ESSAY_ID = '44444444-4444-4444-8444-444444444444';
const ESSAY_TWO_ID = '55555555-5555-4555-8555-555555555555';

const mcQuestion = {
  id: MC_ID,
  subject: 'Pemrograman Web',
  type: 'multiple_choice' as const,
  body: 'Apa kepanjangan HTML?',
  options: [
    { id: 'a', text: 'HyperText Markup Language' },
    { id: 'b', text: 'Hyper Transfer Model' },
  ],
  answer: 'a',
  difficulty: 'easy' as const,
  tags: ['html'],
  points: 50,
};

const trueFalseQuestion = {
  id: TF_ID,
  subject: 'Pemrograman Web',
  type: 'true_false' as const,
  body: 'CSS mengatur tampilan halaman.',
  answer: true,
  difficulty: 'easy' as const,
  tags: ['css'],
  points: 50,
};

const matchingQuestion = {
  id: MATCH_ID,
  subject: 'Pemrograman Web',
  type: 'matching' as const,
  body: 'Pasangkan tag HTML.',
  pairs: [
    { id: 'p1', prompt: '<a>', match: 'Tautan' },
    { id: 'p2', prompt: '<img>', match: 'Gambar' },
  ],
  answer: { p1: 'p1', p2: 'p2' },
  difficulty: 'medium' as const,
  tags: ['html'],
  points: 40,
};

const essayQuestion = {
  id: ESSAY_ID,
  subject: 'Pemrograman Web',
  type: 'essay' as const,
  body: 'Jelaskan fungsi CSS.',
  guideAnswer: 'CSS mengatur presentasi halaman.',
  rubric: [
    { id: 'c1', name: 'Konsep', weight: 60, maxScore: 100 },
    { id: 'c2', name: 'Contoh', weight: 40, maxScore: 100 },
  ],
  difficulty: 'medium' as const,
  tags: ['css'],
  points: 50,
};

const secondEssayQuestion = {
  ...essayQuestion,
  id: ESSAY_TWO_ID,
  body: 'Jelaskan fungsi JavaScript.',
  rubric: [
    { id: 'd1', name: 'Konsep', weight: 50, maxScore: 100 },
    { id: 'd2', name: 'Contoh', weight: 50, maxScore: 100 },
  ],
};

async function buildService(
  prisma: Record<string, unknown>,
  emit = jest.fn(),
  emitAsync = jest.fn().mockResolvedValue([]),
  notificationService?: { enqueueCommittedPendingLogs: jest.Mock },
  permissions?: { hasFreshPermission: jest.Mock; getAuthoritativePrimaryRole: jest.Mock },
) {
  const prismaWithTransaction = prisma as Record<string, unknown> & {
    $transaction?: (callback: (tx: Record<string, unknown>) => unknown) => unknown;
  };
  prismaWithTransaction.$transaction ??= jest.fn(
    (callback: (tx: Record<string, unknown>) => unknown) => callback(prismaWithTransaction),
  );
  prismaWithTransaction.assessmentEventOutbox ??= {
    createMany: jest.fn().mockResolvedValue({ count: 0 }),
    findMany: jest.fn().mockResolvedValue([]),
    updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    update: jest.fn(),
  };
  prismaWithTransaction.assessmentIntegrityEvent ??= {
    createMany: jest.fn().mockResolvedValue({ count: 1 }),
    create: jest.fn().mockResolvedValue({ id: 'integrity-event-1' }),
  };
  prismaWithTransaction.academicYear ??= {
    findMany: jest.fn().mockResolvedValue([{ code: '2026/2027' }]),
  };
  prismaWithTransaction.teachingAssignment ??= {
    findFirst: jest.fn().mockResolvedValue({ id: 'assignment-1' }),
  };
  prismaWithTransaction.notificationLog = {
    createMany: jest.fn().mockResolvedValue({ count: 0 }),
    findMany: jest.fn().mockResolvedValue([]),
    updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    ...(prismaWithTransaction.notificationLog as Record<string, unknown> | undefined),
  };
  prismaWithTransaction.remedialParticipant = {
    findMany: jest.fn().mockResolvedValue([]),
    ...(prismaWithTransaction.remedialParticipant as Record<string, unknown> | undefined),
  };
  prismaWithTransaction.$queryRaw ??= jest.fn().mockResolvedValue([]);
  prismaWithTransaction.$executeRaw ??= jest.fn().mockResolvedValue(0);
  const moduleRef: TestingModule = await Test.createTestingModule({
    providers: [
      AssessmentService,
      { provide: PrismaService, useValue: prismaWithTransaction },
      { provide: EventEmitter2, useValue: { emit, emitAsync } },
      {
        provide: AcademicPeriodService,
        useValue: {
          assertWritablePeriodWithCutoverLock: jest.fn().mockResolvedValue(undefined),
          assertWritablePeriodWithSharedCutoverLock: jest.fn().mockResolvedValue(undefined),
        },
      },
      ...(notificationService
        ? [{ provide: NotificationService, useValue: notificationService }]
        : []),
      ...(permissions ? [{ provide: PermissionsService, useValue: permissions }] : []),
    ],
  }).compile();
  return moduleRef.get(AssessmentService);
}

function studentPrisma(overrides: Record<string, unknown> = {}) {
  return {
    student: { findFirst: jest.fn().mockResolvedValue({ id: 'student-1', classId: 'class-1' }) },
    ...overrides,
  };
}

function collectKeys(value: unknown, keys = new Set<string>()): Set<string> {
  if (!value || typeof value !== 'object') return keys;
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, keys);
    return keys;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    keys.add(key);
    collectKeys(child, keys);
  }
  return keys;
}

describe('Assessment strict DTO contracts', () => {
  it('rejects client startedAt and extra submit fields', () => {
    expect(
      SubmitResponseSchema.safeParse({
        answers: { [MC_ID]: { type: 'multiple_choice', optionId: 'a' } },
        startedAt: '2026-08-06T01:00:00.000Z',
      }).success,
    ).toBe(false);
  });

  it('rejects raw session questions in favor of questionSelections', () => {
    expect(
      CreateAssessmentSessionSchema.safeParse({
        moduleId: '55555555-5555-4555-8555-555555555555',
        title: 'Formatif HTML',
        type: 'formatif',
        questions: [mcQuestion],
        academicYear: '2026/2027',
        semester: 1,
      }).success,
    ).toBe(false);
  });

  it('requires sumatif grade target and validates question payload structure', () => {
    expect(
      CreateAssessmentSessionSchema.safeParse({
        moduleId: '55555555-5555-4555-8555-555555555555',
        title: 'Sumatif Tengah Semester',
        type: 'sumatif',
        questionSelections: [{ questionId: MC_ID, points: 10, order: 0 }],
        academicYear: '2026/2027',
        semester: 1,
      }).success,
    ).toBe(false);

    expect(
      QuestionPayloadSchema.safeParse({
        ...mcQuestion,
        id: undefined,
        points: undefined,
        options: [
          { id: 'a', text: 'Sama' },
          { id: 'a', text: 'Sama' },
        ],
        answer: 'missing',
      }).success,
    ).toBe(false);
  });

  it('uses strict remedial DTO boundaries', () => {
    expect(
      CreateRemedialSessionSchema.safeParse({
        title: 'Remedial HTML',
        sourceGradeIds: ['66666666-6666-4666-8666-666666666666'],
        questionSelections: [{ questionId: MC_ID, points: 10, order: 0 }],
        dueAt: '2026-08-13T09:00:00+07:00',
        clientGradeOverride: 100,
      }).success,
    ).toBe(false);

    expect(
      FinalizeRemedialParticipantSchema.safeParse({
        participantId: '77777777-7777-4777-8777-777777777777',
        score: 100,
      }).success,
    ).toBe(false);

    expect(
      RetryRemedialParticipantSchema.safeParse({
        participantId: '77777777-7777-4777-8777-777777777777',
        questionSelections: [{ questionId: MC_ID, points: 10, order: 0 }],
        reuseResponse: true,
      }).success,
    ).toBe(false);

    expect(
      ListAssessmentSessionSchema.safeParse({
        purpose: 'remedial',
        studentId: '11111111-1111-4111-8111-111111111111',
      }).success,
    ).toBe(false);

    expect(
      FamilyRemedialQuerySchema.safeParse({
        studentId: '11111111-1111-4111-8111-111111111111',
        status: 'active',
        page: '1',
        limit: '5',
      }).success,
    ).toBe(true);

    expect(
      FamilyRemedialQuerySchema.safeParse({
        studentId: '11111111-1111-4111-8111-111111111111',
        questions: true,
      }).success,
    ).toBe(false);

    expect(
      FamilyRemedialQuerySchema.safeParse({
        studentId: '11111111-1111-4111-8111-111111111111',
        status: 'cancelled',
      }).success,
    ).toBe(false);
  });

  it('requires an explicit late-submission decision and audit note', () => {
    expect(
      ReviewLateSubmissionSchema.safeParse({ decision: 'accept', note: 'Koneksi terputus' })
        .success,
    ).toBe(true);
    expect(ReviewLateSubmissionSchema.safeParse({ decision: 'accept', note: '' }).success).toBe(
      false,
    );
    expect(
      ReviewLateSubmissionSchema.safeParse({ decision: 'override', note: 'Tidak valid' }).success,
    ).toBe(false);
  });
});

describe('RemedialController role boundary', () => {
  it('keeps oversight roles read-only and makes remedial mutations GURU-only', () => {
    expect(Reflect.getMetadata('roles', RemedialController.prototype.findAll)).toEqual([
      'SUPER_ADMIN',
      'KEPALA_SEKOLAH',
      'WAKA_KURIKULUM',
      'GURU',
      'SISWA',
    ]);
    expect(Reflect.getMetadata('roles', RemedialController.prototype.family)).toEqual([
      'ORANG_TUA',
    ]);
    for (const method of [
      'candidates',
      'create',
      'update',
      'activate',
      'cancel',
      'finalize',
      'retry',
    ] as const) {
      expect(Reflect.getMetadata('roles', RemedialController.prototype[method])).toEqual(['GURU']);
    }
  });
});

describe('AssessmentService remedial runtime contract', () => {
  const GRADE_ID = '66666666-6666-4666-8666-666666666666';
  const PARTICIPANT_ID = '77777777-7777-4777-8777-777777777777';
  const SESSION_ID = '88888888-8888-4888-8888-888888888888';
  const RETRY_SESSION_ID = '99999999-9999-4999-8999-999999999999';
  const UPDATED_AT = new Date('2026-08-13T01:00:00.000Z');
  const SUBMITTED_AT = new Date('2026-08-13T02:00:00.000Z');
  const assignment = {
    id: 'assignment-1',
    teacherId: 'teacher-1',
    classId: 'class-1',
    subject: 'Pemrograman Web',
    academicYear: '2026/2027',
  };
  const sourceGrade = {
    id: GRADE_ID,
    studentId: 'student-1',
    score: 60,
    type: 'uh',
    academicYear: '2026/2027',
    semester: 1,
    updatedAt: UPDATED_AT,
    sourceAssessmentSessionId: null,
    assignment,
  };

  function baseRemedialPrisma(overrides: Record<string, unknown> = {}) {
    return {
      user: { findUnique: jest.fn().mockResolvedValue({ id: 'user-guru-1' }) },
      teacher: { findFirst: jest.fn().mockResolvedValue({ id: 'teacher-1' }) },
      question: { findMany: jest.fn().mockResolvedValue([mcQuestion]) },
      kktpConfig: { findUnique: jest.fn().mockResolvedValue({ kktp: 80 }) },
      reportCard: { findFirst: jest.fn().mockResolvedValue(null) },
      grade: {
        findMany: jest.fn().mockResolvedValue([sourceGrade]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      assessmentResponse: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'response-1',
          score: 80,
          submittedAt: SUBMITTED_AT,
          itemScores: [{ questionId: MC_ID, status: 'auto' }],
        }),
      },
      assessmentSession: {
        create: jest.fn().mockResolvedValue({ id: SESSION_ID }),
        findUniqueOrThrow: jest.fn().mockResolvedValue({ id: SESSION_ID, purpose: 'remedial' }),
      },
      remedialParticipant: {
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
        create: jest.fn().mockResolvedValue({ id: PARTICIPANT_ID }),
        findFirst: jest.fn().mockResolvedValue({
          id: PARTICIPANT_ID,
          status: 'submitted',
          sourceGradeUpdatedAt: UPDATED_AT,
          kktpValue: 80,
          session: {
            id: SESSION_ID,
            title: 'Remedial HTML',
            status: 'active',
            teacherId: 'teacher-1',
            type: 'formatif',
            academicYear: '2026/2027',
            semester: 1,
            teachingAssignment: assignment,
          },
          sourceGrade,
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUniqueOrThrow: jest.fn().mockResolvedValue({
          id: PARTICIPANT_ID,
          status: 'passed',
          sourceGrade,
          student: { nis: '2026001', user: { fullName: 'Siswa Remedial' } },
        }),
      },
      ...overrides,
    };
  }

  it('rejects duplicate source Grade ids before touching persistence', async () => {
    const prisma = baseRemedialPrisma();
    const service = await buildService(prisma);

    await expect(
      service.createRemedialSession(
        {
          title: 'Remedial HTML',
          sourceGradeIds: [GRADE_ID, GRADE_ID],
          questionSelections: [{ questionId: MC_ID, points: 10, order: 0 }],
        },
        GURU,
      ),
    ).rejects.toThrow(BadRequestException);
    expect((prisma.grade as { findMany: jest.Mock }).findMany).not.toHaveBeenCalled();
  });

  it('creates a remedial draft with exact TeachingAssignment and moduleId null', async () => {
    const prisma = baseRemedialPrisma({
      remedialParticipant: {
        ...(baseRemedialPrisma().remedialParticipant as Record<string, unknown>),
        findFirst: jest.fn().mockResolvedValue(null),
      },
    });
    const service = await buildService(prisma);

    await service.createRemedialSession(
      {
        title: 'Remedial HTML',
        sourceGradeIds: [GRADE_ID],
        questionSelections: [{ questionId: MC_ID, points: 10, order: 0 }],
        dueAt: '2026-08-13T09:00:00+07:00',
        instructions: 'Kerjakan ulang soal dasar HTML.',
      },
      GURU,
    );

    const sessionCreate = (prisma.assessmentSession as { create: jest.Mock }).create.mock
      .calls[0][0];
    expect(sessionCreate.data).toEqual(
      expect.objectContaining({
        purpose: 'remedial',
        moduleId: null,
        teachingAssignmentId: 'assignment-1',
        teacherId: 'teacher-1',
        classId: 'class-1',
        gradeTarget: null,
      }),
    );
    expect(
      (prisma.remedialParticipant as { createMany: jest.Mock }).createMany,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [
          expect.objectContaining({
            sessionId: SESSION_ID,
            sourceGradeId: GRADE_ID,
            sourceScore: 60,
            sourceGradeUpdatedAt: UPDATED_AT,
            kktpValue: 80,
            kktpProvenance: 'config',
          }),
        ],
      }),
    );
    const rawPrisma = prisma as unknown as { $executeRaw: jest.Mock; $queryRaw: jest.Mock };
    expect(rawPrisma.$executeRaw).toHaveBeenCalledTimes(2);
    expect((rawPrisma.$executeRaw.mock.calls[0][0] as Prisma.Sql).values.join(' ')).toContain(
      'appointment_due_activation',
    );
    expect((rawPrisma.$executeRaw.mock.calls[1][0] as Prisma.Sql).values.join(' ')).toContain(
      'report-grade',
    );
    expect(rawPrisma.$queryRaw).not.toHaveBeenCalled();
  });

  it('uses explicit system-default KKTP when grade context is complete and no config exists', async () => {
    const prisma = baseRemedialPrisma({
      kktpConfig: { findUnique: jest.fn().mockResolvedValue(null) },
      remedialParticipant: {
        ...(baseRemedialPrisma().remedialParticipant as Record<string, unknown>),
        findFirst: jest.fn().mockResolvedValue(null),
      },
    });
    const service = await buildService(prisma);

    await service.createRemedialSession(
      {
        title: 'Remedial HTML',
        sourceGradeIds: [GRADE_ID],
        questionSelections: [{ questionId: MC_ID, points: 10, order: 0 }],
      },
      GURU,
    );

    expect(
      (prisma.remedialParticipant as { createMany: jest.Mock }).createMany,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [
          expect.objectContaining({
            kktpValue: 75,
            kktpProvenance: 'system_default',
          }),
        ],
      }),
    );
  });

  it('rejects remedial creation when grade context cannot resolve KKTP', async () => {
    const incompleteGrade = {
      ...sourceGrade,
      assignment: { ...assignment, subject: '' },
    };
    const prisma = baseRemedialPrisma({
      grade: {
        findMany: jest.fn().mockResolvedValue([incompleteGrade]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      remedialParticipant: {
        ...(baseRemedialPrisma().remedialParticipant as Record<string, unknown>),
        findFirst: jest.fn().mockResolvedValue(null),
      },
    });
    const service = await buildService(prisma);

    await expect(
      service.createRemedialSession(
        {
          title: 'Remedial HTML',
          sourceGradeIds: [GRADE_ID],
          questionSelections: [{ questionId: MC_ID, points: 10, order: 0 }],
        },
        GURU,
      ),
    ).rejects.toThrow(ConflictException);
  });

  it('rejects remedial creation from historical TeachingAssignment', async () => {
    const historicalGrade = {
      ...sourceGrade,
      academicYear: '2025/2026',
      assignment: { ...assignment, academicYear: '2025/2026' },
    };
    const prisma = baseRemedialPrisma({
      grade: {
        findMany: jest.fn().mockResolvedValue([historicalGrade]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    });
    const service = await buildService(prisma);

    await expect(
      service.createRemedialSession(
        {
          title: 'Remedial HTML',
          sourceGradeIds: [GRADE_ID],
          questionSelections: [{ questionId: MC_ID, points: 10, order: 0 }],
        },
        GURU,
      ),
    ).rejects.toThrow(ConflictException);
    expect((prisma.assessmentSession as { create: jest.Mock }).create).not.toHaveBeenCalled();
  });

  it('updates remedial drafts with owner and updatedAt CAS under the cutover lock', async () => {
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const current = {
      id: SESSION_ID,
      status: 'draft',
      purpose: 'remedial',
      updatedAt: UPDATED_AT,
      teacherId: 'teacher-1',
      teachingAssignment: assignment,
    };
    const prisma = baseRemedialPrisma({
      assessmentSession: {
        findUnique: jest.fn().mockResolvedValue(current),
        updateMany,
        findUniqueOrThrow: jest.fn().mockResolvedValue({ id: SESSION_ID, purpose: 'remedial' }),
      },
    });
    const service = await buildService(prisma);

    await service.updateRemedialSession(SESSION_ID, { title: 'Remedial HTML Revisi' }, GURU);

    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: SESSION_ID,
          status: 'draft',
          purpose: 'remedial',
          teacherId: 'teacher-1',
          updatedAt: UPDATED_AT,
        }),
      }),
    );
    const rawPrisma = prisma as unknown as { $executeRaw: jest.Mock };
    expect((rawPrisma.$executeRaw.mock.calls[0][0] as Prisma.Sql).values.join(' ')).toContain(
      'assessment-session:',
    );
    expect((rawPrisma.$executeRaw.mock.calls[1][0] as Prisma.Sql).values.join(' ')).toContain(
      'appointment_due_activation',
    );
  });

  it('rejects stale remedial draft updates after another request changes the row', async () => {
    const updateMany = jest.fn();
    const stale = {
      id: SESSION_ID,
      status: 'draft',
      purpose: 'remedial',
      updatedAt: UPDATED_AT,
      teacherId: 'teacher-1',
      teachingAssignment: assignment,
    };
    const current = {
      ...stale,
      updatedAt: new Date(UPDATED_AT.getTime() + 1_000),
    };
    const assessmentFindUnique = jest
      .fn()
      .mockResolvedValueOnce(stale)
      .mockResolvedValueOnce(current);
    const prisma = baseRemedialPrisma({
      assessmentSession: {
        findUnique: assessmentFindUnique,
        updateMany,
      },
    });
    const service = await buildService(prisma);

    await expect(
      service.updateRemedialSession(SESSION_ID, { title: 'Late stale update' }, GURU),
    ).rejects.toThrow(ConflictException);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('requires ORANG_TUA to select an owned child before reading family remedials', async () => {
    const childOne = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const childTwo = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const prisma = baseRemedialPrisma({
      user: { findUnique: jest.fn().mockResolvedValue({ id: 'parent-user-1' }) },
      student: { findMany: jest.fn().mockResolvedValue([{ id: childOne }, { id: childTwo }]) },
      assessmentSession: {
        ...(baseRemedialPrisma().assessmentSession as Record<string, unknown>),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
    });
    const service = await buildService(prisma);

    await expect(service.listRemedials({ page: 1, limit: 20 }, ORANG_TUA)).rejects.toThrow(
      ForbiddenException,
    );
    await expect(
      service.listFamilyRemedials(
        { page: 1, limit: 5, studentId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' },
        ORANG_TUA,
      ),
    ).rejects.toThrow(ForbiddenException);

    await service.listFamilyRemedials({ page: 1, limit: 5, studentId: childOne }, ORANG_TUA);
    expect(
      (prisma.assessmentSession as unknown as { findMany: jest.Mock }).findMany,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          remedialParticipants: { some: { studentId: childOne, status: { not: 'cancelled' } } },
        }),
      }),
    );
  });

  it('returns a privacy-safe family remedial projection without questions or answer material', async () => {
    const childOne = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const participantId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const assessmentFindMany = jest.fn().mockResolvedValue([
      {
        id: SESSION_ID,
        title: 'Remedial HTML',
        type: 'formatif',
        status: 'active',
        dueAt: new Date('2026-08-20T02:00:00.000Z'),
        academicYear: '2026/2027',
        semester: 1,
        createdAt: new Date('2026-08-13T02:00:00.000Z'),
        teachingAssignment: { subject: 'Pemrograman Web' },
        remedialParticipants: [
          {
            id: participantId,
            status: 'needs_retry',
            assignedAt: new Date('2026-08-13T02:00:00.000Z'),
            startedAt: null,
            submittedAt: new Date('2026-08-14T02:00:00.000Z'),
            finalizedAt: new Date('2026-08-14T03:00:00.000Z'),
            retryOfParticipantId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
            retryRootParticipantId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
            sourceGradeId: GRADE_ID,
          },
        ],
      },
    ]);
    const prisma = baseRemedialPrisma({
      user: { findUnique: jest.fn().mockResolvedValue({ id: 'parent-user-1' }) },
      student: { findMany: jest.fn().mockResolvedValue([{ id: childOne }]) },
      assessmentSession: {
        ...(baseRemedialPrisma().assessmentSession as Record<string, unknown>),
        findMany: assessmentFindMany,
        count: jest.fn().mockResolvedValue(1),
      },
      remedialParticipant: {
        ...(baseRemedialPrisma().remedialParticipant as Record<string, unknown>),
        findMany: jest.fn().mockResolvedValue([
          { id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', sourceGradeId: GRADE_ID },
          { id: participantId, sourceGradeId: GRADE_ID },
        ]),
      },
    });
    const service = await buildService(prisma);

    const result = await service.listFamilyRemedials(
      { page: 1, limit: 5, studentId: childOne },
      ORANG_TUA,
    );
    const select = assessmentFindMany.mock.calls[0][0].select;

    expect(select).not.toEqual(
      expect.objectContaining({
        questions: true,
        class: expect.anything(),
        teacher: expect.anything(),
      }),
    );
    expect(result.data[0]).toEqual(
      expect.objectContaining({
        title: 'Remedial HTML',
        subject: 'Pemrograman Web',
        participant: expect.objectContaining({
          status: 'needs_retry',
          attemptNumber: 2,
          outcome: 'needs_retry',
        }),
      }),
    );
    const keys = collectKeys(result);
    for (const forbidden of [
      'id',
      'questions',
      'options',
      'answer',
      'rubric',
      'guideAnswer',
      'sourceScore',
      'rawScore',
      'effectiveScore',
      'assignedAt',
      'startedAt',
      'submittedAt',
      'finalizedAt',
      'retryOfParticipantId',
      'retryRootParticipantId',
      'sourceGradeId',
      'createdAt',
    ]) {
      expect(keys.has(forbidden)).toBe(false);
    }
  });

  it('rejects creating a new remedial when the source Grade already needs retry', async () => {
    const prisma = baseRemedialPrisma({
      remedialParticipant: {
        ...(baseRemedialPrisma().remedialParticipant as Record<string, unknown>),
        findFirst: jest.fn().mockResolvedValue({ id: PARTICIPANT_ID, status: 'needs_retry' }),
      },
    });
    const service = await buildService(prisma);

    await expect(
      service.createRemedialSession(
        {
          title: 'Remedial HTML',
          sourceGradeIds: [GRADE_ID],
          questionSelections: [{ questionId: MC_ID, points: 10, order: 0 }],
        },
        GURU,
      ),
    ).rejects.toThrow(ConflictException);
    expect((prisma.assessmentSession as { create: jest.Mock }).create).not.toHaveBeenCalled();
  });

  it('activation creates participant-bound assignment notifications', async () => {
    const notificationCreateMany = jest.fn().mockResolvedValue({ count: 1 });
    const prisma = baseRemedialPrisma({
      assessmentSession: {
        findUnique: jest.fn().mockResolvedValue({
          id: SESSION_ID,
          status: 'draft',
          purpose: 'remedial',
          teachingAssignment: assignment,
          questions: [mcQuestion],
          _count: { remedialParticipants: 1 },
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUniqueOrThrow: jest
          .fn()
          .mockResolvedValue({ id: SESSION_ID, title: 'Remedial HTML', purpose: 'remedial' }),
      },
      remedialParticipant: {
        ...(baseRemedialPrisma().remedialParticipant as Record<string, unknown>),
        findMany: jest.fn().mockResolvedValue([
          {
            id: PARTICIPANT_ID,
            student: {
              user: { phone: '081444444444' },
              parent: { phone: '081444444444' },
            },
          },
        ]),
      },
      notificationLog: {
        createMany: notificationCreateMany,
        findMany: jest.fn().mockResolvedValue([{ id: 'existing-assignment-log' }]),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    });
    const notificationService = {
      enqueueCommittedPendingLogs: jest.fn().mockResolvedValue({ queuedCount: 1 }),
    };
    const service = await buildService(prisma, undefined, undefined, notificationService);

    const result = await service.activateRemedialSession(SESSION_ID, GURU);

    expect(notificationCreateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [
          expect.objectContaining({
            recipient: '+6281444444444',
            refType: 'remedial_assignment',
            refId: `${SESSION_ID}:${PARTICIPANT_ID}:assigned:+6281444444444`,
          }),
        ],
        skipDuplicates: true,
      }),
    );
    expect(notificationService.enqueueCommittedPendingLogs).toHaveBeenCalledWith([
      'existing-assignment-log',
    ]);
    expect(result.notificationHandoff).toEqual({
      status: 'queued',
      requestedCount: 1,
      queuedCount: 1,
    });
  });

  it('due reminder scanner writes idempotent pending reminder logs', async () => {
    const notificationCreateMany = jest.fn().mockResolvedValue({ count: 0 });
    const prisma = baseRemedialPrisma({
      assessmentSession: {
        ...(baseRemedialPrisma().assessmentSession as Record<string, unknown>),
        findMany: jest
          .fn()
          .mockResolvedValue([
            { id: SESSION_ID, title: 'Remedial HTML', dueAt: new Date(Date.now() + 60_000) },
          ]),
      },
      remedialParticipant: {
        ...(baseRemedialPrisma().remedialParticipant as Record<string, unknown>),
        findMany: jest.fn().mockResolvedValue([
          {
            id: PARTICIPANT_ID,
            student: {
              user: { phone: '081555555555' },
              parent: { phone: null },
            },
          },
        ]),
      },
      notificationLog: {
        createMany: notificationCreateMany,
        findMany: jest.fn().mockResolvedValue([{ id: 'existing-due-log' }]),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    });
    const notificationService = {
      enqueueCommittedPendingLogs: jest.fn().mockResolvedValue({ queuedCount: 1 }),
    };
    const service = await buildService(prisma, undefined, undefined, notificationService);

    const result = await service.scanRemedialDueReminders(10);

    expect(result).toEqual({
      sessionCount: 1,
      notificationCount: 1,
      notificationHandoff: {
        status: 'queued',
        requestedCount: 1,
        queuedCount: 1,
        pendingRecoveryCount: 0,
      },
    });
    expect(notificationCreateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [
          expect.objectContaining({
            recipient: '+6281555555555',
            refType: 'remedial_due_reminder',
            refId: `${SESSION_ID}:${PARTICIPANT_ID}:due:+6281555555555`,
          }),
        ],
        skipDuplicates: true,
      }),
    );
    expect(notificationService.enqueueCommittedPendingLogs).toHaveBeenCalledWith([
      'existing-due-log',
    ]);
  });

  it('reports pending recovery when immediate remedial notification handoff fails after commit', async () => {
    const notificationCreateMany = jest.fn().mockResolvedValue({ count: 1 });
    const prisma = baseRemedialPrisma({
      assessmentSession: {
        findUnique: jest.fn().mockResolvedValue({
          id: SESSION_ID,
          status: 'draft',
          purpose: 'remedial',
          teachingAssignment: assignment,
          questions: [mcQuestion],
          _count: { remedialParticipants: 1 },
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUniqueOrThrow: jest
          .fn()
          .mockResolvedValue({ id: SESSION_ID, title: 'Remedial HTML', purpose: 'remedial' }),
      },
      remedialParticipant: {
        ...(baseRemedialPrisma().remedialParticipant as Record<string, unknown>),
        findMany: jest.fn().mockResolvedValue([
          {
            id: PARTICIPANT_ID,
            student: { user: { phone: '081444444444' }, parent: { phone: null } },
          },
        ]),
      },
      notificationLog: {
        createMany: notificationCreateMany,
        findMany: jest.fn().mockResolvedValue([{ id: 'existing-assignment-log' }]),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    });
    const notificationService = {
      enqueueCommittedPendingLogs: jest.fn().mockRejectedValue(new Error('redis down')),
    };
    const service = await buildService(prisma, undefined, undefined, notificationService);

    const result = await service.activateRemedialSession(SESSION_ID, GURU);

    expect(notificationCreateMany).toHaveBeenCalled();
    expect(result.notificationHandoff).toEqual({
      status: 'pending_recovery',
      requestedCount: 1,
      queuedCount: 0,
    });
  });

  it('finalizes a passing remedial by raising source Grade to exact KKTP', async () => {
    const gradeUpdateMany = jest.fn().mockResolvedValue({ count: 1 });
    const prisma = baseRemedialPrisma({
      grade: { findMany: jest.fn(), updateMany: gradeUpdateMany },
    });
    const notificationService = {
      enqueueCommittedPendingLogs: jest.fn().mockResolvedValue({ queuedCount: 2 }),
    };
    const service = await buildService(prisma, undefined, undefined, notificationService);

    await service.finalizeRemedialParticipant(SESSION_ID, { participantId: PARTICIPANT_ID }, GURU);

    expect(
      (prisma.remedialParticipant as { updateMany: jest.Mock }).updateMany,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'passed', rawScore: 80, effectiveScore: 80 }),
      }),
    );
    expect(gradeUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: GRADE_ID, updatedAt: UPDATED_AT },
        data: expect.objectContaining({ score: 80, submittedBy: 'user-guru-1' }),
      }),
    );
  });

  it('finalization notification is participant-bound and does not include raw scores', async () => {
    const notificationCreateMany = jest.fn().mockResolvedValue({ count: 1 });
    const prisma = baseRemedialPrisma({
      notificationLog: {
        createMany: notificationCreateMany,
        findMany: jest
          .fn()
          .mockResolvedValue([{ id: 'existing-result-1' }, { id: 'existing-result-2' }]),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      remedialParticipant: {
        ...(baseRemedialPrisma().remedialParticipant as Record<string, unknown>),
        findMany: jest.fn().mockResolvedValue([
          {
            id: PARTICIPANT_ID,
            student: {
              user: { phone: '081333333333' },
              parent: { phone: '6281333333334' },
            },
          },
        ]),
      },
    });
    const notificationService = {
      enqueueCommittedPendingLogs: jest.fn().mockResolvedValue({ queuedCount: 2 }),
    };
    const service = await buildService(prisma, undefined, undefined, notificationService);

    await service.finalizeRemedialParticipant(SESSION_ID, { participantId: PARTICIPANT_ID }, GURU);

    const data = notificationCreateMany.mock.calls[0][0].data;
    expect(data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ recipient: '+6281333333333', refType: 'remedial_result' }),
        expect.objectContaining({ recipient: '+6281333333334', refType: 'remedial_result' }),
      ]),
    );
    const messageBodies = data.map((row: { body: string }) => row.body).join('\n');
    expect(messageBodies).not.toContain('80');
    expect(messageBodies).not.toContain('60');
    expect(notificationService.enqueueCommittedPendingLogs).toHaveBeenCalledWith([
      'existing-result-1',
      'existing-result-2',
    ]);
  });

  it('does not update source Grade when remedial score is still below KKTP', async () => {
    const gradeUpdateMany = jest.fn();
    const prisma = baseRemedialPrisma({
      grade: { findMany: jest.fn(), updateMany: gradeUpdateMany },
      assessmentResponse: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'response-1',
          score: 70,
          submittedAt: SUBMITTED_AT,
          itemScores: [{ questionId: MC_ID, status: 'auto' }],
        }),
      },
    });
    const service = await buildService(prisma);

    await service.finalizeRemedialParticipant(SESSION_ID, { participantId: PARTICIPANT_ID }, GURU);

    expect(
      (prisma.remedialParticipant as { updateMany: jest.Mock }).updateMany,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'needs_retry', rawScore: 70, effectiveScore: 70 }),
      }),
    );
    expect(gradeUpdateMany).not.toHaveBeenCalled();
  });

  it.each([
    ['assigned', 'Peserta remedial belum mengirim jawaban'],
    ['in_progress', 'Peserta remedial belum mengirim jawaban'],
    ['passed', 'Hasil remedial peserta sudah difinalisasi'],
    ['needs_retry', 'Hasil remedial peserta sudah difinalisasi'],
  ])('returns the correct finalization conflict for status %s', async (status, message) => {
    const prisma = baseRemedialPrisma();
    const participant = await prisma.remedialParticipant.findFirst();
    prisma.remedialParticipant.findFirst.mockResolvedValue({ ...participant, status });
    const service = await buildService(prisma);

    await expect(
      service.finalizeRemedialParticipant(SESSION_ID, { participantId: PARTICIPANT_ID }, GURU),
    ).rejects.toMatchObject({ status: 409, message });
    expect(prisma.assessmentResponse.findUnique).not.toHaveBeenCalled();
    expect(prisma.remedialParticipant.updateMany).not.toHaveBeenCalled();
    expect(prisma.grade.updateMany).not.toHaveBeenCalled();
  });

  it('rejects finalization when the source Grade changed after assignment', async () => {
    const prisma = baseRemedialPrisma({
      remedialParticipant: {
        ...(baseRemedialPrisma().remedialParticipant as Record<string, unknown>),
        findFirst: jest.fn().mockResolvedValue({
          id: PARTICIPANT_ID,
          status: 'submitted',
          sourceGradeUpdatedAt: UPDATED_AT,
          kktpValue: 80,
          session: {
            id: SESSION_ID,
            title: 'Remedial HTML',
            status: 'active',
            teacherId: 'teacher-1',
            type: 'formatif',
            academicYear: '2026/2027',
            semester: 1,
            teachingAssignment: assignment,
          },
          sourceGrade: { ...sourceGrade, updatedAt: new Date('2026-08-13T01:10:00.000Z') },
        }),
      },
    });
    const service = await buildService(prisma);

    await expect(
      service.finalizeRemedialParticipant(SESSION_ID, { participantId: PARTICIPANT_ID }, GURU),
    ).rejects.toThrow(ConflictException);
    expect(
      (prisma.assessmentResponse as { findUnique: jest.Mock }).findUnique,
    ).not.toHaveBeenCalled();
  });

  it('retry creates a successor remedial session and participant atomically', async () => {
    const sessionCreate = jest.fn().mockResolvedValue({ id: RETRY_SESSION_ID });
    const participantCreate = jest.fn().mockResolvedValue({ id: 'retry-participant' });
    const prisma = baseRemedialPrisma({
      assessmentSession: {
        create: sessionCreate,
        findUniqueOrThrow: jest
          .fn()
          .mockResolvedValue({ id: RETRY_SESSION_ID, purpose: 'remedial' }),
      },
      remedialParticipant: {
        ...(baseRemedialPrisma().remedialParticipant as Record<string, unknown>),
        create: participantCreate,
        findFirst: jest.fn().mockResolvedValue({
          id: PARTICIPANT_ID,
          retryRootParticipantId: null,
          sourceGradeUpdatedAt: UPDATED_AT,
          status: 'needs_retry',
          sourceGrade,
        }),
      },
    });
    const service = await buildService(prisma);

    await service.retryRemedialParticipant(
      SESSION_ID,
      {
        participantId: PARTICIPANT_ID,
        title: 'Retry Remedial HTML',
        questionSelections: [{ questionId: MC_ID, points: 10, order: 0 }],
      },
      GURU,
    );

    expect(sessionCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          purpose: 'remedial',
          moduleId: null,
          teachingAssignmentId: 'assignment-1',
          status: 'draft',
        }),
      }),
    );
    expect(participantCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          sessionId: RETRY_SESSION_ID,
          sourceGradeId: GRADE_ID,
          retryOfParticipantId: PARTICIPANT_ID,
          retryRootParticipantId: PARTICIPANT_ID,
        }),
      }),
    );
  });
});

describe('AssessmentService runtime attempt contract', () => {
  it('accepts only a newer autosave revision and reports stale retries without overwriting', async () => {
    const updateMany = jest
      .fn()
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });
    const findUnique = jest
      .fn()
      .mockResolvedValueOnce({
        id: 'response-1',
        startedAt: new Date(),
        submittedAt: null,
        itemScores: [],
        clientRevision: 3,
        lastSavedAt: null,
      })
      .mockResolvedValueOnce({
        id: 'response-1',
        startedAt: new Date(),
        submittedAt: null,
        itemScores: [],
        clientRevision: 5,
        lastSavedAt: new Date('2026-09-23T01:00:00.000Z'),
      })
      .mockResolvedValueOnce({
        submittedAt: null,
        clientRevision: 5,
        lastSavedAt: new Date('2026-09-23T01:00:00.000Z'),
      });
    const service = await buildService(
      studentPrisma({
        assessmentSession: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'session-1',
            status: 'active',
            purpose: 'regular',
            classId: 'class-1',
            questions: [mcQuestion],
            durationMinutes: 30,
            academicYear: '2026/2027',
            semester: 1,
          }),
        },
        assessmentResponse: { findUnique, updateMany },
      }),
    );

    const accepted = await service.autosaveResponse(
      'session-1',
      {
        answers: { [MC_ID]: { type: 'multiple_choice', optionId: 'a' } },
        revision: 4,
        mutationId: '11111111-1111-4111-8111-111111111111',
      },
      SISWA,
    );
    const stale = await service.autosaveResponse(
      'session-1',
      {
        answers: { [MC_ID]: { type: 'multiple_choice', optionId: 'b' } },
        revision: 4,
        mutationId: '22222222-2222-4222-8222-222222222222',
      },
      SISWA,
    );

    expect(accepted).toMatchObject({ saved: true, superseded: false, revision: 4 });
    expect(stale).toMatchObject({ saved: false, superseded: true, revision: 5 });
    expect(updateMany).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        where: expect.objectContaining({ clientRevision: { lt: 4 } }),
        data: expect.objectContaining({ clientRevision: 4 }),
      }),
    );
  });

  it('records integrity events idempotently and keeps heartbeat rows compact', async () => {
    const responseUpdateMany = jest.fn().mockResolvedValue({ count: 1 });
    const eventCreateMany = jest.fn().mockResolvedValue({ count: 1 });
    const service = await buildService(
      studentPrisma({
        assessmentResponse: {
          findUnique: jest.fn().mockResolvedValue({ id: 'response-1', submittedAt: null }),
          updateMany: responseUpdateMany,
        },
        assessmentIntegrityEvent: { createMany: eventCreateMany },
      }),
    );

    await service.recordRuntimeSignal(
      'session-1',
      {
        eventId: '11111111-1111-4111-8111-111111111111',
        type: 'visibility_hidden',
        occurredAt: '2026-09-23T01:00:00.000Z',
      },
      SISWA,
    );
    await service.recordRuntimeSignal(
      'session-1',
      {
        eventId: '22222222-2222-4222-8222-222222222222',
        type: 'heartbeat',
        occurredAt: '2026-09-23T01:00:15.000Z',
      },
      SISWA,
    );

    expect(eventCreateMany).toHaveBeenCalledTimes(1);
    expect(eventCreateMany).toHaveBeenCalledWith(expect.objectContaining({ skipDuplicates: true }));
    expect(responseUpdateMany).toHaveBeenCalledTimes(2);
  });

  it('reports a heartbeat honestly when submit closes the response first', async () => {
    const createMany = jest.fn();
    const service = await buildService(
      studentPrisma({
        assessmentResponse: {
          findUnique: jest.fn().mockResolvedValue({ id: 'response-1', submittedAt: null }),
          updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        },
        assessmentIntegrityEvent: { createMany },
      }),
    );

    const result = await service.recordRuntimeSignal(
      'session-1',
      {
        eventId: '11111111-1111-4111-8111-111111111111',
        type: 'heartbeat',
        occurredAt: '2026-09-23T01:00:00.000Z',
      },
      SISWA,
    );

    expect(result).toMatchObject({ recorded: false, closed: true, delayed: false });
    expect(createMany).not.toHaveBeenCalled();
  });

  it('labels an integrity signal received after an atomic submit race', async () => {
    const responseFindUnique = jest
      .fn()
      .mockResolvedValueOnce({ id: 'response-1', submittedAt: null })
      .mockResolvedValueOnce({ submittedAt: new Date('2026-09-23T01:00:02.000Z') });
    const eventCreateMany = jest.fn().mockResolvedValue({ count: 1 });
    const service = await buildService(
      studentPrisma({
        assessmentResponse: {
          findUnique: responseFindUnique,
          updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        },
        assessmentIntegrityEvent: { createMany: eventCreateMany },
      }),
    );

    const result = await service.recordRuntimeSignal(
      'session-1',
      {
        eventId: '11111111-1111-4111-8111-111111111111',
        type: 'visibility_hidden',
        occurredAt: '2026-09-23T01:00:01.000Z',
      },
      SISWA,
    );

    expect(result).toMatchObject({ recorded: true, closed: true, delayed: true });
    expect(eventCreateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [expect.objectContaining({ receivedAfterSubmit: true })],
      }),
    );
  });

  it('rejects a same-revision autosave from a different tab mutation', async () => {
    const updateMany = jest.fn().mockResolvedValue({ count: 0 });
    const findUnique = jest
      .fn()
      .mockResolvedValueOnce({
        id: 'response-1',
        startedAt: new Date(),
        submittedAt: null,
        itemScores: [],
        clientRevision: 8,
        lastMutationId: '11111111-1111-4111-8111-111111111111',
        lastSavedAt: new Date(),
      })
      .mockResolvedValueOnce({
        submittedAt: null,
        clientRevision: 8,
        lastMutationId: '11111111-1111-4111-8111-111111111111',
        lastSavedAt: new Date(),
      });
    const service = await buildService(
      studentPrisma({
        assessmentSession: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'session-1',
            status: 'active',
            purpose: 'regular',
            classId: 'class-1',
            questions: [mcQuestion],
            academicYear: '2026/2027',
            semester: 1,
          }),
        },
        assessmentResponse: { findUnique, updateMany },
      }),
    );

    const result = await service.autosaveResponse(
      'session-1',
      {
        answers: { [MC_ID]: { type: 'multiple_choice', optionId: 'b' } },
        revision: 8,
        mutationId: '22222222-2222-4222-8222-222222222222',
      },
      SISWA,
    );

    expect(result).toMatchObject({ saved: false, superseded: true, revision: 8 });
  });

  it('uses server-side startedAt and quarantines expired attempts for teacher review', async () => {
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const createMany = jest.fn().mockResolvedValue({ count: 1 });
    const findUniqueOrThrow = jest.fn().mockResolvedValue({
      id: 'response-1',
      sessionId: 'session-1',
      score: null,
      submittedAt: new Date(),
      startedAt: new Date(Date.now() - 35 * 60 * 1000),
      timeSpentSec: 2100,
      lateSubmissionStatus: 'pending',
      lateSubmittedAt: new Date(),
    });
    const service = await buildService(
      studentPrisma({
        assessmentSession: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'session-1',
            status: 'active',
            classId: 'class-1',
            questions: [mcQuestion],
            durationMinutes: 30,
            academicYear: '2026/2027',
            semester: 1,
          }),
        },
        assessmentResponse: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'response-1',
            startedAt: new Date(Date.now() - 35 * 60 * 1000),
            submittedAt: null,
            itemScores: [],
          }),
          updateMany,
          findUniqueOrThrow,
        },
        assessmentIntegrityEvent: { createMany },
      }),
    );

    const result = await service.submitResponse(
      'session-1',
      {
        answers: { [MC_ID]: { type: 'multiple_choice', optionId: 'a' } },
        revision: 1,
        mutationId: '11111111-1111-4111-8111-111111111111',
      },
      SISWA,
    );
    expect(result).toMatchObject({ score: null, lateSubmissionStatus: 'pending' });
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          lateSubmissionStatus: 'pending',
          lateAnswers: { [MC_ID]: { type: 'multiple_choice', optionId: 'a' } },
        }),
      }),
    );
    expect(createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          type: 'offline_submit_review_required',
          occurredAt: expect.any(Date),
        }),
      ],
      skipDuplicates: true,
    });
  });

  it('rejects forged client lock time and expired autosave without updating answers', async () => {
    expect(
      SubmitResponseSchema.safeParse({
        answers: { [MC_ID]: { type: 'multiple_choice', optionId: 'a' } },
        revision: 2,
        mutationId: '22222222-2222-4222-8222-222222222222',
        queuedAt: '2026-09-23T01:00:00.000Z',
      }).success,
    ).toBe(false);
    const updateMany = jest.fn();
    const service = await buildService(
      studentPrisma({
        assessmentSession: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'session-1',
            status: 'active',
            classId: 'class-1',
            questions: [mcQuestion],
            durationMinutes: 30,
          }),
        },
        assessmentResponse: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'response-1',
            startedAt: new Date(Date.now() - 35 * 60 * 1000),
            submittedAt: null,
            itemScores: [],
            clientRevision: 1,
            lastMutationId: '11111111-1111-4111-8111-111111111111',
            lastSavedAt: null,
          }),
          updateMany,
        },
      }),
    );

    await expect(
      service.autosaveResponse(
        'session-1',
        {
          answers: { [MC_ID]: { type: 'multiple_choice', optionId: 'a' } },
          revision: 2,
          mutationId: '22222222-2222-4222-8222-222222222222',
        },
        SISWA,
      ),
    ).rejects.toThrow('autosave tidak diterima');
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('updates an in-progress attempt and never creates submit records from client time', async () => {
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const createMany = jest.fn().mockResolvedValue({ count: 1 });
    const findUniqueOrThrow = jest.fn().mockResolvedValue({
      id: 'response-1',
      sessionId: 'session-1',
      score: 100,
      submittedAt: new Date(),
      startedAt: new Date(),
      timeSpentSec: 10,
      itemScores: [],
    });
    const service = await buildService(
      studentPrisma({
        assessmentSession: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'session-1',
            status: 'active',
            classId: 'class-1',
            questions: [mcQuestion, trueFalseQuestion],
            durationMinutes: 30,
          }),
        },
        assessmentResponse: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'response-1',
            startedAt: new Date(),
            submittedAt: null,
            itemScores: [],
          }),
          updateMany,
          findUniqueOrThrow,
        },
        assessmentIntegrityEvent: { createMany },
      }),
    );

    await service.submitResponse(
      'session-1',
      {
        answers: {
          [MC_ID]: { type: 'multiple_choice', optionId: 'a' },
          [TF_ID]: { type: 'true_false', value: true },
        },
        revision: 2,
        mutationId: '11111111-1111-4111-8111-111111111111',
        signals: [
          {
            eventId: '33333333-3333-4333-8333-333333333333',
            type: 'offline',
            occurredAt: '2026-09-23T01:00:00.000Z',
          },
        ],
      },
      SISWA,
    );

    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: 'response-1',
          submittedAt: null,
          OR: [
            { clientRevision: { lt: 2 } },
            { clientRevision: 2, lastMutationId: '11111111-1111-4111-8111-111111111111' },
            { clientRevision: 0, lastMutationId: null },
          ],
        }),
        data: expect.objectContaining({ score: 100 }),
      }),
    );
    expect(findUniqueOrThrow).toHaveBeenCalled();
    expect(createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          clientEventId: '33333333-3333-4333-8333-333333333333',
          receivedAfterSubmit: false,
        }),
      ],
      skipDuplicates: true,
    });
  });

  it('acknowledges a lost submit response idempotently and drains delayed signals', async () => {
    const createMany = jest.fn().mockResolvedValue({ count: 1 });
    const service = await buildService(
      studentPrisma({
        assessmentSession: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'session-1',
            status: 'active',
            classId: 'class-1',
            questions: [mcQuestion],
          }),
        },
        assessmentResponse: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'response-1',
            startedAt: new Date(),
            submittedAt: new Date(),
            score: 100,
            timeSpentSec: 10,
            answers: { [MC_ID]: { type: 'multiple_choice', optionId: 'a' } },
            itemScores: [],
            clientRevision: 2,
            lastMutationId: '11111111-1111-4111-8111-111111111111',
            lateSubmissionStatus: null,
            lateMutationId: null,
          }),
        },
        assessmentIntegrityEvent: { createMany },
      }),
    );

    const result = await service.submitResponse(
      'session-1',
      {
        answers: { [MC_ID]: { type: 'multiple_choice', optionId: 'a' } },
        revision: 2,
        mutationId: '11111111-1111-4111-8111-111111111111',
        signals: [
          {
            eventId: '33333333-3333-4333-8333-333333333333',
            type: 'pagehide',
            occurredAt: '2026-09-23T01:00:00.000Z',
          },
        ],
      },
      SISWA,
    );

    expect(result).toMatchObject({ id: 'response-1', score: 100 });
    expect(createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ receivedAfterSubmit: true })],
      skipDuplicates: true,
    });
  });

  it('resumes the persisted question order and hides answer keys from students', async () => {
    const service = await buildService(
      studentPrisma({
        assessmentSession: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'session-1',
            status: 'active',
            classId: 'class-1',
            questions: [mcQuestion, trueFalseQuestion],
            durationMinutes: null,
            randomizeOrder: true,
          }),
        },
        assessmentResponse: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'response-1',
            startedAt: new Date('2026-08-06T01:00:00.000Z'),
            submittedAt: null,
            answers: { [TF_ID]: { type: 'true_false', value: true } },
            questionOrder: [TF_ID, MC_ID],
          }),
        },
      }),
    );

    const result = await service.startResponse('session-1', SISWA);

    expect(result.questions.map((question: { id: string }) => question.id)).toEqual([TF_ID, MC_ID]);
    expect(result.answers).toEqual({ [TF_ID]: { type: 'true_false', value: true } });
    expect(result.questions[1]).not.toHaveProperty('answer');
  });

  it('resumes an existing unsubmitted attempt after teacher completion', async () => {
    const create = jest.fn();
    const service = await buildService(
      studentPrisma({
        assessmentSession: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'session-1',
            status: 'completed',
            purpose: 'regular',
            classId: 'class-1',
            questions: [mcQuestion],
            durationMinutes: 30,
            randomizeOrder: false,
            academicYear: '2026/2027',
            semester: 1,
          }),
        },
        assessmentResponse: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'response-1',
            startedAt: new Date('2026-09-23T01:00:00.000Z'),
            submittedAt: null,
            answers: {},
            questionOrder: [MC_ID],
            clientRevision: 4,
            lastMutationId: '11111111-1111-4111-8111-111111111111',
          }),
          create,
        },
      }),
    );

    const result = await service.startResponse('session-1', SISWA);

    expect(result).toMatchObject({
      responseId: 'response-1',
      revision: 4,
      mutationId: '11111111-1111-4111-8111-111111111111',
    });
    expect(create).not.toHaveBeenCalled();
  });

  it('rejects a new participant after teacher completion', async () => {
    const create = jest.fn();
    const service = await buildService(
      studentPrisma({
        assessmentSession: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'session-1',
            status: 'completed',
            purpose: 'regular',
            classId: 'class-1',
            questions: [mcQuestion],
            durationMinutes: 30,
            randomizeOrder: false,
            academicYear: '2026/2027',
            semester: 1,
          }),
        },
        assessmentResponse: { findUnique: jest.fn().mockResolvedValue(null), create },
      }),
    );

    await expect(service.startResponse('session-1', SISWA)).rejects.toThrow(
      'Sesi tidak aktif — tidak bisa dimulai',
    );
    expect(create).not.toHaveBeenCalled();
  });

  it('rejects a new participant when completion wins after the initial active read', async () => {
    const create = jest.fn();
    const sessionFindUnique = jest
      .fn()
      .mockResolvedValueOnce({
        id: 'session-1',
        status: 'active',
        purpose: 'regular',
        classId: 'class-1',
        questions: [mcQuestion],
        durationMinutes: 30,
        randomizeOrder: false,
        academicYear: '2026/2027',
        semester: 1,
      })
      .mockResolvedValueOnce({
        id: 'session-1',
        status: 'completed',
        purpose: 'regular',
        classId: 'class-1',
        academicYear: '2026/2027',
        semester: 1,
      });
    const service = await buildService(
      studentPrisma({
        assessmentSession: { findUnique: sessionFindUnique },
        assessmentResponse: {
          findUnique: jest.fn().mockResolvedValue(null),
          create,
        },
      }),
    );

    await expect(service.startResponse('session-1', SISWA)).rejects.toThrow(
      'Sesi tidak aktif — tidak bisa dimulai',
    );
    expect(sessionFindUnique).toHaveBeenCalledTimes(2);
    expect(create).not.toHaveBeenCalled();
  });

  it('handles concurrent start race by returning the locked in-progress attempt', async () => {
    const responseFindUnique = jest.fn().mockResolvedValue({
      id: 'response-raced',
      startedAt: new Date('2026-08-06T01:00:00.000Z'),
      submittedAt: null,
      answers: {},
      questionOrder: [MC_ID],
    });
    const service = await buildService(
      studentPrisma({
        assessmentSession: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'session-1',
            status: 'active',
            classId: 'class-1',
            questions: [mcQuestion],
            durationMinutes: null,
            randomizeOrder: false,
          }),
        },
        assessmentResponse: {
          findUnique: responseFindUnique,
          create: jest.fn(),
        },
      }),
    );

    const result = await service.startResponse('session-1', SISWA);

    expect(result.responseId).toBe('response-raced');
    expect(responseFindUnique).toHaveBeenCalledTimes(1);
  });

  it('creates an attempt from the locked snapshot when publication wins before start', async () => {
    const prePublication = { id: 'session-1', status: 'draft', purpose: 'regular', classId: 'class-1',
      questions: [mcQuestion], durationMinutes: 30, randomizeOrder: false };
    const postPublication = { ...prePublication, status: 'active',
      questions: [trueFalseQuestion], durationMinutes: 60 };
    const findUnique = jest.fn().mockResolvedValueOnce(prePublication).mockResolvedValueOnce(postPublication);
    const create = jest.fn().mockResolvedValue({ id: 'response-1', startedAt: new Date(), questionOrder: [TF_ID] });
    const service = await buildService(studentPrisma({
      assessmentSession: { findUnique },
      assessmentResponse: { findUnique: jest.fn().mockResolvedValue(null), create },
    }));

    const result = await service.startResponse('session-1', SISWA);

    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ questionOrder: [TF_ID] }),
    }));
    expect(result.questions.map(({ id }) => id)).toEqual([TF_ID]);
    expect(result.durationMinutes).toBe(60);
  });

  it('sanitizes matching questions without exposing raw pair mapping', async () => {
    const service = await buildService(
      studentPrisma({
        assessmentSession: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'session-1',
            status: 'active',
            classId: 'class-1',
            questions: [secureMatchingSnapshot(matchingQuestion)],
            durationMinutes: null,
            randomizeOrder: false,
          }),
        },
        assessmentResponse: {
          findUnique: jest.fn().mockResolvedValue(null),
          create: jest.fn().mockResolvedValue({
            id: 'response-1',
            startedAt: new Date('2026-08-06T01:00:00.000Z'),
            questionOrder: [MATCH_ID],
          }),
        },
      }),
    );

    const result = await service.startResponse('session-1', SISWA);
    const question = result.questions[0] as Record<string, unknown>;

    expect(question).toHaveProperty('prompts');
    expect(question).toHaveProperty('choices');
    expect(question).not.toHaveProperty('pairs');
    expect(question).not.toHaveProperty('answer');
  });
});

describe('AssessmentService grading and analysis', () => {
  it('accepts a quarantined late submission only through the teacher decision CAS', async () => {
    const responseUpdateMany = jest.fn().mockResolvedValue({ count: 1 });
    const eventCreate = jest.fn().mockResolvedValue({ id: 'event-1' });
    const service = await buildService({
      $queryRaw: jest.fn().mockResolvedValue([{ id: 'response-1' }]),
      teacher: { findFirst: jest.fn().mockResolvedValue({ id: 'teacher-1' }) },
      assessmentSession: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'session-1',
          teacherId: 'teacher-1',
          title: 'Formatif HTML',
          type: 'formatif',
          status: 'active',
          purpose: 'regular',
          moduleId: 'module-1',
          classId: 'class-1',
          academicYear: '2026/2027',
          semester: 1,
          questions: [mcQuestion],
          gradeTarget: 'uh',
          module: { subject: 'Pemrograman Web', teacherId: 'teacher-1' },
        }),
      },
      assessmentResponse: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'response-1',
          sessionId: 'session-1',
          studentId: 'student-1',
          lateSubmissionStatus: 'pending',
          lateAnswers: { [MC_ID]: { type: 'multiple_choice', optionId: 'a' } },
          lateRevision: 4,
          lateSubmittedAt: new Date(),
        }),
        updateMany: responseUpdateMany,
        findUniqueOrThrow: jest.fn().mockResolvedValue({
          id: 'response-1',
          score: 100,
          lateSubmissionStatus: 'accepted',
        }),
      },
      assessmentIntegrityEvent: { create: eventCreate, createMany: jest.fn() },
    });

    const result = await service.reviewLateSubmission(
      'session-1',
      'response-1',
      { decision: 'accept', note: 'Koneksi siswa terputus dan telah dikonfirmasi.' },
      GURU,
    );

    expect(result).toMatchObject({ score: 100, lateSubmissionStatus: 'accepted' });
    expect(responseUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ lateSubmissionStatus: 'pending' }),
        data: expect.objectContaining({
          answers: { [MC_ID]: { type: 'multiple_choice', optionId: 'a' } },
          score: 100,
          lateSubmissionStatus: 'accepted',
          lateReviewNote: 'Koneksi siswa terputus dan telah dikonfirmasi.',
        }),
      }),
    );
    expect(eventCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ type: 'offline_submit_accepted' }),
      }),
    );
  });

  it('accepts a pending remedial submission for the assigned teacher and blocks a repeated decision', async () => {
    const questions = [mcQuestion];
    const response = {
      id: 'response-1', sessionId: 'remedial', studentId: 'student-1',
      lateSubmissionStatus: 'pending', lateAnswers: { [MC_ID]: { type: 'multiple_choice', optionId: 'a' } },
      score: null,
    };
    const update = jest.fn(async ({ data }) => {
      Object.assign(response, data);
      return { count: 1 };
    });
    const markSubmitted = jest.fn().mockResolvedValue({ count: 1 });
    const gradeWrite = jest.fn();
    const allowed = jest.fn().mockResolvedValue(false);
    const service = await buildService({
      $queryRaw: jest.fn().mockResolvedValue([{ id: response.id }]),
      teacher: { findFirst: jest.fn().mockResolvedValue({ id: 'teacher-1' }) },
      assessmentSession: { findUnique: jest.fn().mockResolvedValue({
        id: 'remedial', teacherId: 'teacher-1', purpose: 'remedial', status: 'completed',
        academicYear: '2026/2027', semester: 1, questions,
        teachingAssignment: { id: 'assignment-1', teacherId: 'teacher-1', classId: 'class-1',
          subject: 'Pemrograman Web', academicYear: '2026/2027' },
      }) },
      assessmentResponse: { findUnique: jest.fn().mockResolvedValue(response),
        updateMany: update, findUniqueOrThrow: jest.fn().mockResolvedValue(response) },
      remedialParticipant: { findFirst: jest.fn().mockResolvedValue({ id: 'participant-1' }), updateMany: markSubmitted },
      grade: { updateMany: gradeWrite, upsert: gradeWrite },
    }, undefined, undefined, undefined, {
      getAuthoritativePrimaryRole: jest.fn().mockResolvedValue('GURU'), hasFreshPermission: allowed,
    });
    const decision = { decision: 'accept', note: 'Dikonfirmasi setelah pemeriksaan.' } as const;
    await expect(service.reviewLateSubmission('remedial', response.id, decision, GURU)).rejects.toBeInstanceOf(ForbiddenException);
    expect(update).not.toHaveBeenCalled();
    allowed.mockResolvedValue(true);
    await expect(service.reviewLateSubmission('remedial', response.id, decision, GURU))
      .resolves.toMatchObject({ lateSubmissionStatus: 'accepted', score: 100 });
    expect(markSubmitted).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ sessionId: 'remedial', studentId: 'student-1' }),
      data: expect.objectContaining({ status: 'submitted', rawScore: 100 }),
    }));
    await expect(service.reviewLateSubmission('remedial', response.id, decision, GURU)).rejects.toBeInstanceOf(ConflictException);
    expect(update).toHaveBeenCalledTimes(1);
    expect(gradeWrite).not.toHaveBeenCalled();
  });

  it('reconciles Grade and outbox when a late acceptance follows session completion', async () => {
    const gradeCreate = jest
      .fn()
      .mockResolvedValue({ id: 'grade-1', studentId: 'student-1', type: 'uh' });
    const outboxCreateMany = jest.fn().mockResolvedValue({ count: 2 });
    const findSubmitted = jest.fn().mockResolvedValue([{
      id: 'response-1', studentId: 'student-1', score: 100,
      itemScores: [{ questionId: MC_ID, status: 'auto' }],
    }]);
    const service = await buildService({
      $queryRaw: jest.fn().mockResolvedValue([{ id: 'response-1' }]),
      student: { findFirst: jest.fn().mockResolvedValue({ id: 'student-1' }) },
      reportCard: { findFirst: jest.fn().mockResolvedValue(null) },
      auditLog: { findFirst: jest.fn().mockResolvedValue(null) },
      teacher: {
        findFirst: jest.fn().mockResolvedValue({ id: 'teacher-1' }),
        findUnique: jest.fn().mockResolvedValue({ userId: 'user-teacher-1' }),
      },
      teachingAssignment: {
        findFirst: jest.fn().mockResolvedValue({ id: 'assignment-1', academicYear: '2026/2027' }),
      },
      assessmentSession: {
        findUnique: jest
          .fn()
          .mockResolvedValueOnce({
            id: 'session-1',
            teacherId: 'teacher-1',
            title: 'Formatif HTML',
            type: 'formatif',
            status: 'active',
            purpose: 'regular',
            moduleId: 'module-1',
            classId: 'class-1',
            academicYear: '2026/2027',
            semester: 1,
            questions: [mcQuestion],
            gradeTarget: 'uh',
            module: { subject: 'Pemrograman Web', teacherId: 'teacher-1' },
          })
          .mockResolvedValueOnce({ status: 'completed', questions: [{ ...mcQuestion, points: 40 }] }),
      },
      assessmentResponse: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'response-1',
          sessionId: 'session-1',
          studentId: 'student-1',
          lateSubmissionStatus: 'pending',
          lateAnswers: { [MC_ID]: { type: 'multiple_choice', optionId: 'a' } },
          lateRevision: 4,
          lateSubmittedAt: new Date(),
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUniqueOrThrow: jest.fn().mockResolvedValue({
          id: 'response-1',
          score: 100,
          lateSubmissionStatus: 'accepted',
        }),
        findMany: findSubmitted,
      },
      grade: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: gradeCreate,
      },
      assessmentEventOutbox: {
        createMany: outboxCreateMany,
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        update: jest.fn(),
      },
    });

    await service.reviewLateSubmission(
      'session-1',
      'response-1',
      { decision: 'accept', note: 'Koneksi siswa terputus dan telah dikonfirmasi.' },
      GURU,
    );

    expect(findSubmitted).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ sessionId: 'session-1', id: 'response-1', studentId: 'student-1' }),
    }));
    expect(gradeCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ sourceAssessmentSessionId: 'session-1', score: 100 }),
      }),
    );
    expect(outboxCreateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.arrayContaining([
          expect.objectContaining({ eventType: 'grade.submitted' }),
          expect.objectContaining({ eventType: 'assessment.completed' }),
        ]),
      }),
    );
  });

  it('rejects a quarantined late submission without copying answers into the graded response', async () => {
    const responseUpdateMany = jest.fn().mockResolvedValue({ count: 1 });
    const service = await buildService({
      $queryRaw: jest.fn().mockResolvedValue([{ id: 'response-1' }]),
      teacher: { findFirst: jest.fn().mockResolvedValue({ id: 'teacher-1' }) },
      assessmentSession: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'session-1',
          teacherId: 'teacher-1',
          title: 'Formatif HTML',
          type: 'formatif',
          status: 'active',
          purpose: 'regular',
          moduleId: 'module-1',
          classId: 'class-1',
          academicYear: '2026/2027',
          semester: 1,
          questions: [mcQuestion],
          gradeTarget: 'uh',
          module: { subject: 'Pemrograman Web', teacherId: 'teacher-1' },
        }),
      },
      assessmentResponse: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'response-1',
          sessionId: 'session-1',
          studentId: 'student-1',
          lateSubmissionStatus: 'pending',
          lateAnswers: { [MC_ID]: { type: 'multiple_choice', optionId: 'a' } },
          lateRevision: 4,
          lateSubmittedAt: new Date(),
        }),
        updateMany: responseUpdateMany,
        findUniqueOrThrow: jest.fn().mockResolvedValue({
          id: 'response-1',
          score: null,
          lateSubmissionStatus: 'rejected',
        }),
      },
      assessmentIntegrityEvent: {
        create: jest.fn().mockResolvedValue({ id: 'event-1' }),
        createMany: jest.fn(),
      },
    });

    await service.reviewLateSubmission(
      'session-1',
      'response-1',
      { decision: 'reject', note: 'Alasan keterlambatan tidak dapat dikonfirmasi.' },
      GURU,
    );

    const data = responseUpdateMany.mock.calls[0][0].data;
    expect(data).toMatchObject({ lateSubmissionStatus: 'rejected' });
    expect(data).not.toHaveProperty('answers');
    expect(data).not.toHaveProperty('score');
    expect(data).not.toHaveProperty('itemScores');
  });

  it('allows only one concurrent teacher decision for a late submission', async () => {
    const service = await buildService({
      $queryRaw: jest.fn().mockResolvedValue([{ id: 'response-1' }]),
      teacher: { findFirst: jest.fn().mockResolvedValue({ id: 'teacher-1' }) },
      assessmentSession: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'session-1',
          teacherId: 'teacher-1',
          status: 'active',
          purpose: 'regular',
          academicYear: '2026/2027',
          semester: 1,
          questions: [mcQuestion],
        }),
      },
      assessmentResponse: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'response-1',
          sessionId: 'session-1',
          studentId: 'student-1',
          lateSubmissionStatus: 'pending',
          lateAnswers: { [MC_ID]: { type: 'multiple_choice', optionId: 'a' } },
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    });

    await expect(
      service.reviewLateSubmission(
        'session-1',
        'response-1',
        { decision: 'accept', note: 'Konfirmasi guru selesai.' },
        GURU,
      ),
    ).rejects.toThrow('telah diputuskan oleh pengguna lain');
  });

  it('rejects starting a draft session when the owner no longer has the teaching assignment', async () => {
    const updateMany = jest.fn();
    const service = await buildService({
      teacher: { findFirst: jest.fn().mockResolvedValue({ id: 'teacher-1' }) },
      teachingAssignment: { findFirst: jest.fn().mockResolvedValue(null) },
      assessmentSession: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'session-1',
          status: 'draft',
          classId: 'class-1',
          academicYear: '2026/2027',
          semester: 1,
          module: { subject: 'Pemrograman Web', classId: 'class-1' },
        }),
        updateMany,
      },
    });

    await expect(service.startSession('session-1', GURU)).rejects.toThrow(ForbiddenException);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('keeps mixed auto/manual submissions pending until essay is graded', async () => {
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const service = await buildService(
      studentPrisma({
        assessmentSession: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'session-1',
            status: 'active',
            classId: 'class-1',
            questions: [mcQuestion, essayQuestion],
            durationMinutes: null,
          }),
        },
        assessmentResponse: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'response-1',
            startedAt: new Date(),
            submittedAt: null,
            itemScores: [],
          }),
          updateMany,
          findUniqueOrThrow: jest.fn().mockResolvedValue({
            id: 'response-1',
            sessionId: 'session-1',
            score: null,
            itemScores: [],
            submittedAt: new Date(),
            startedAt: new Date(),
            timeSpentSec: 1,
          }),
        },
      }),
    );

    await service.submitResponse(
      'session-1',
      {
        answers: {
          [MC_ID]: { type: 'multiple_choice', optionId: 'a' },
          [ESSAY_ID]: { type: 'essay', text: 'CSS mengatur tampilan.' },
        },
        revision: 2,
        mutationId: '11111111-1111-4111-8111-111111111111',
      },
      SISWA,
    );

    const updateData = updateMany.mock.calls[0][0].data;
    expect(updateData.score).toBeNull();
    expect(updateData.itemScores).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ questionId: MC_ID, status: 'auto' }),
        expect.objectContaining({ questionId: ESSAY_ID, status: 'manual_pending' }),
      ]),
    );
  });

  it('grades essay from immutable session snapshot rubric', async () => {
    const queryRaw = jest.fn().mockResolvedValue([{ id: 'response-1' }]);
    const responseUpdate = jest
      .fn()
      .mockImplementation((args: { data: { score: number | null; itemScores: unknown } }) =>
        Promise.resolve({
          id: 'response-1',
          sessionId: 'session-1',
          score: args.data.score,
          itemScores: args.data.itemScores,
          submittedAt: new Date(),
        }),
      );
    const service = await buildService({
      $queryRaw: queryRaw,
      teacher: { findFirst: jest.fn().mockResolvedValue({ id: 'teacher-1' }) },
      teachingAssignment: { findFirst: jest.fn().mockResolvedValue({ id: 'assignment-1' }) },
      assessmentSession: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'session-1',
          status: 'active',
          teacherId: 'teacher-1',
          questions: [essayQuestion],
          title: 'Esai CSS',
          type: 'formatif',
          moduleId: 'module-1',
          classId: 'class-1',
          academicYear: '2026/2027',
          semester: 1,
          gradeTarget: 'uh',
          module: { subject: 'Pemrograman Web', teacherId: 'teacher-1' },
        }),
      },
      assessmentResponse: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'response-1',
          sessionId: 'session-1',
          answers: { [ESSAY_ID]: { type: 'essay', text: 'CSS mengatur tampilan.' } },
          itemScores: [],
          submittedAt: new Date(),
        }),
        update: responseUpdate,
      },
    });

    const result = await service.gradeEssayResponse(
      'session-1',
      'response-1',
      {
        questionId: ESSAY_ID,
        criteriaScores: { c1: 80, c2: 70 },
      },
      GURU,
    );

    expect(result.score).toBe(76);
    expect(responseUpdate.mock.calls[0][0].data.itemScores).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ questionId: ESSAY_ID, status: 'manual_scored', scorePct: 76 }),
      ]),
    );
    const lockSql = queryRaw.mock.calls
      .map(([sql]) => sql as Prisma.Sql)
      .find((sql) => sql.strings.join(' ').includes('assessment_responses'));
    expect(lockSql?.strings.join(' ')).toContain('FROM "academic"."assessment_responses"');
    expect(lockSql?.strings.join(' ')).toContain('FOR UPDATE');
  });

  it('recalculates the score with new weights and retains the persisted non-default KKTP', async () => {
    const answers = { [MC_ID]: { type: 'multiple_choice', optionId: 'a' }, [TF_ID]: { type: 'true_false', value: false } };
    const session = {
      id: 'weights', status: 'active', teacherId: 'teacher-1', purpose: 'regular',
      gradeTarget: 'uas', classId: 'class-1', academicYear: '2026/2027', semester: 1,
      examSchedule: { publishedAt: new Date('2026-01-01'), cancelledAt: null, closesAt: new Date('2026-01-02'),
        makeupOfSessionId: 'ujian-asal' },
      module: { subject: 'Pemrograman Web', kktp: 82 }, teachingAssignment: { subject: 'Pemrograman Web' },
      questions: [mcQuestion, trueFalseQuestion], correctionWeightRevision: 1,
    };
    const response = { id: 'response', answers, score: 50, itemScores: [] };
    const update = jest.fn(async ({ data }) => {
      session.questions = data.questions;
      session.correctionWeightRevision++;
      return session;
    });
    const service = await buildService({
      teacher: { findFirst: jest.fn().mockResolvedValue({ id: 'teacher-1' }) },
      assessmentSession: {
        findFirst: jest.fn().mockResolvedValue(session), findUnique: jest.fn().mockResolvedValue(session), update,
      },
      assessmentResponse: {
        count: jest.fn().mockResolvedValue(0), findMany: jest.fn().mockResolvedValue([response]),
      },
      examParticipant: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([
          { makeupGradeSnapshot: { originalScore: 70, originalGradeVersion: '2026-01-01T00:00:00Z', kktp: 75, provenance: 'config' } },
          { makeupGradeSnapshot: { originalScore: 65, originalGradeVersion: '2026-01-01T00:00:00Z', kktp: 75, provenance: 'module' } },
          { makeupGradeSnapshot: null },
        ]),
      },
      grade: { findFirst: jest.fn().mockResolvedValue(null) },
      auditLog: { create: jest.fn() },
      $executeRaw: jest.fn(async (query: Prisma.Sql) => {
        if (query.strings.join(' ').includes('jsonb_to_recordset')) {
          const result = JSON.parse(String(query.values[0])) as Array<{ score: number }>;
          response.score = result[0]!.score;
          return 1;
        }
        return 0;
      }),
    }, undefined, undefined, undefined, {
      getAuthoritativePrimaryRole: jest.fn().mockResolvedValue('GURU'),
      hasFreshPermission: jest.fn().mockResolvedValue(true),
    });
    const first = await service.getCorrectionWeights('weights', GURU);
    expect(first.kktp).toEqual({ value: 82, provenance: 'module' });
    expect(first.makeupKktp).toEqual({ thresholds: [75], missingCount: 1 });
    await service.updateCorrectionWeights('weights', {
      version: first.version, config: { mode: 'auto', maximum: 100, locked: { [MC_ID]: 80 } },
      reason: 'Porsi soal objektif diperbarui',
    }, GURU);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0]![0].data).not.toHaveProperty('kktp');
    expect(await service.getCorrectionWeights('weights', GURU)).toMatchObject({
      kktp: first.kktp, makeupKktp: first.makeupKktp,
    });
    expect((await service.getSessionAnalysis('weights', GURU)).summary).toMatchObject({
      avgScore: 80, kktpValue: 82, tuntasCount: 0, belumTuntasCount: 1,
    });
  });

  it('lists the actual remedial response, distinguishing pending essays from valid zero and absent responses', async () => {
    const students = ['essay', 'zero', 'absent', 'late', 'rejected'];
    const submittedAt = new Date();
    const findResponses = jest.fn().mockResolvedValue([
      { id: 'essay-response', sessionId: 'remedial', studentId: 'essay', score: null,
        submittedAt, lateSubmissionStatus: null, itemScores: [{ status: 'manual_pending' }] },
      { id: 'zero-response', sessionId: 'remedial', studentId: 'zero', score: 0,
        submittedAt, lateSubmissionStatus: 'accepted', itemScores: [{ status: 'manual_scored' }] },
      { id: 'late-response', sessionId: 'remedial', studentId: 'late', score: null,
        submittedAt, lateSubmittedAt: submittedAt, lateSubmissionStatus: 'pending' },
      { id: 'rejected-response', sessionId: 'remedial', studentId: 'rejected', score: null,
        submittedAt, lateSubmissionStatus: 'rejected' },
    ]);
    const service = await buildService({
      teacher: { findFirst: jest.fn().mockResolvedValue({ id: 'teacher-1' }) },
      assessmentSession: {
        count: jest.fn().mockResolvedValue(1),
        findMany: jest.fn().mockResolvedValue([{
          id: 'remedial', questions: [essayQuestion], status: 'active', dueAt: new Date('2026-01-01'),
          remedialParticipants: students.map((id) => ({
            id, student: { id }, status: id === 'absent' ? 'assigned'
              : id === 'late' || id === 'rejected' ? 'in_progress' : 'submitted', rawScore: null,
          })),
        }]),
      },
      assessmentResponse: { findMany: findResponses },
    });
    const result = await service.listRemedials(ListAssessmentSessionSchema.parse({ scope: 'own' }), GURU);
    expect(result.data[0]).toMatchObject({ closedForWork: true, remedialParticipants: [
      { responseId: 'essay-response', needsEssay: true, canFinalize: false },
      { responseId: 'zero-response', needsEssay: false, canFinalize: true, rawScore: 0 },
      { responseId: null, needsEssay: false, canFinalize: false, rawScore: null },
      { responseId: 'late-response', lateSubmissionStatus: 'pending', lateSubmittedAt: submittedAt, canFinalize: false },
      { responseId: 'rejected-response', lateSubmissionStatus: 'rejected', canFinalize: false },
    ] });
    expect(findResponses.mock.calls[0][0].where.OR).toEqual([
      { sessionId: 'remedial', studentId: { in: students } },
    ]);
  });

  it('uses the same personal deadline at the panel boundary and at remedial resume', async () => {
    const now = new Date('2026-12-09T03:00:00Z');
    const startedAt = new Date('2026-12-09T02:45:00Z');
    const response = { id: 'attempt', sessionId: 'remedial', studentId: 'student-1', startedAt, submittedAt: null };
    const session = { id: 'remedial', classId: 'class-1', purpose: 'remedial', status: 'active',
      questions: [mcQuestion], durationMinutes: 15, dueAt: new Date('2026-12-09T03:20:00Z'),
      remedialParticipants: [{ student: { id: 'student-1' }, status: 'in_progress' }],
    };
    const service = await buildService(studentPrisma({
      teacher: { findFirst: jest.fn().mockResolvedValue({ id: 'teacher-1' }) },
      assessmentSession: { count: jest.fn().mockResolvedValue(1), findMany: jest.fn().mockResolvedValue([session]),
        findUnique: jest.fn().mockResolvedValue(session) },
      assessmentResponse: { findUnique: jest.fn().mockResolvedValue(response), findMany: jest.fn().mockResolvedValue([response]) },
      remedialParticipant: { findFirst: jest.fn().mockResolvedValue({ id: 'participant' }) },
    }));
    const query = ListAssessmentSessionSchema.parse({ scope: 'own' });
    jest.useFakeTimers({ now: now.getTime() - 1 });
    try {
      expect((await service.listRemedials(query, GURU)).data[0]).toMatchObject({
        closedForWork: false, remedialParticipants: [{ workTimeExpired: false, workDeadlineAt: now }],
      });
      jest.setSystemTime(now);
      expect((await service.listRemedials(query, GURU)).data[0]).toMatchObject({
        closedForWork: false, remedialParticipants: [{ workTimeExpired: true, workDeadlineAt: now }],
      });
      await expect(service.startResponse('remedial', SISWA)).rejects.toThrow('Waktu remedial telah berakhir.');
    } finally {
      jest.useRealTimers();
    }
  });

  it('regrades the remedial response with an explicit zero and rejects an already finalized participant', async () => {
    const participant = jest.fn().mockResolvedValue({ id: 'participant' });
    const response: { id: string; sessionId: string; studentId: string; submittedAt: Date;
      answers: Record<string, unknown>; score: number | null; itemScores: unknown } = {
      id: 'response-remedial', sessionId: 'remedial', studentId: 'student', submittedAt: new Date(), answers: {}, score: null, itemScores: [],
    };
    const update = jest.fn().mockImplementation(({ data }) => Promise.resolve(Object.assign(response, data)));
    const allowed = jest.fn().mockResolvedValue(true);
    const service = await buildService({
      $queryRaw: jest.fn().mockResolvedValue([{ id: 'response-remedial' }]),
      teacher: { findFirst: jest.fn().mockResolvedValue({ id: 'teacher-1' }) },
      assessmentSession: { findUnique: jest.fn().mockResolvedValue({
        status: 'active', teacherId: 'teacher-1', purpose: 'remedial', classId: 'class-1',
        academicYear: '2026/2027', semester: 1, questions: [essayQuestion],
        teachingAssignment: { id: 'assignment-1', classId: 'class-1', teacherId: 'teacher-1',
          subject: 'Pemrograman Web', academicYear: '2026/2027' },
      }) },
      assessmentResponse: { findUnique: jest.fn().mockResolvedValue(response), update },
      remedialParticipant: { findFirst: participant },
    }, undefined, undefined, undefined, {
      getAuthoritativePrimaryRole: jest.fn().mockResolvedValue('GURU'),
      hasFreshPermission: allowed,
    });
    const score = { questionId: ESSAY_ID, criteriaScores: { c1: 0, c2: 0 }, expectedCriteriaScores: null };
    await expect(service.gradeEssayResponse('remedial', 'response-remedial', {
      ...score, criteriaScores: { c1: 0 },
    }, GURU)).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.gradeEssayResponse('remedial', 'response-remedial', score, GURU)).resolves.toMatchObject({
      score: 0, itemScores: [{ status: 'manual_scored', scorePct: 0, rubricScores: { c1: 0, c2: 0 } }],
    });
    expect(update.mock.calls[0][0].where).toEqual({ id: 'response-remedial' });
    expect(update.mock.calls[0][0].data).not.toHaveProperty('answers');
    await expect(service.gradeEssayResponse('remedial', 'response-remedial', score, GURU)).resolves.toMatchObject({
      id: 'response-remedial', score: 0,
    });
    await expect(service.gradeEssayResponse('remedial', 'response-remedial', {
      ...score, criteriaScores: { c1: 1, c2: 0 },
    }, GURU)).rejects.toThrow('Nilai esai sudah berubah');
    participant.mockResolvedValue(null);
    await expect(service.gradeEssayResponse('remedial', 'response-remedial', score, GURU)).rejects.toThrow(
      'Pengerjaan remedial tidak lagi menunggu koreksi',
    );
    allowed.mockResolvedValue(false);
    await expect(service.gradeEssayResponse('remedial', 'response-remedial', score, GURU)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(update).toHaveBeenCalledTimes(1);
  });

  it.each(['pending', 'rejected'] as const)(
    'rejects essay grading for a %s late submission before any score write',
    async (lateSubmissionStatus) => {
      const responseUpdate = jest.fn();
      const service = await buildService({
        $queryRaw: jest.fn().mockResolvedValue([{ id: 'response-1' }]),
        teacher: { findFirst: jest.fn().mockResolvedValue({ id: 'teacher-1' }) },
        teachingAssignment: { findFirst: jest.fn().mockResolvedValue({ id: 'assignment-1' }) },
        assessmentSession: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'session-1',
            status: 'completed',
            teacherId: 'teacher-1',
            questions: [essayQuestion],
            title: 'Esai CSS',
            type: 'formatif',
            purpose: 'regular',
            moduleId: 'module-1',
            classId: 'class-1',
            academicYear: '2026/2027',
            semester: 1,
            gradeTarget: 'uh',
            module: { subject: 'Pemrograman Web', teacherId: 'teacher-1' },
          }),
        },
        assessmentResponse: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'response-1',
            sessionId: 'session-1',
            answers: { [ESSAY_ID]: { type: 'essay', text: 'CSS mengatur tampilan.' } },
            itemScores: [],
            submittedAt: new Date(),
            lateSubmissionStatus,
          }),
          update: responseUpdate,
        },
      });

      await expect(
        service.gradeEssayResponse(
          'session-1',
          'response-1',
          {
            questionId: ESSAY_ID,
            criteriaScores: { c1: 80, c2: 70 },
          },
          GURU,
        ),
      ).rejects.toThrow('harus diterima guru');
      expect(responseUpdate).not.toHaveBeenCalled();
    },
  );

  it('preserves both manual scores when two essay grades arrive concurrently', async () => {
    const submittedAt = new Date();
    const storedResponse: {
      id: string;
      sessionId: string;
      answers: Record<string, unknown>;
      itemScores: unknown[];
      score: number | null;
      submittedAt: Date;
    } = {
      id: 'response-1',
      sessionId: 'session-1',
      submittedAt,
      score: null,
      itemScores: [],
      answers: {
        [ESSAY_ID]: { type: 'essay', text: 'CSS mengatur tampilan.' },
        [ESSAY_TWO_ID]: { type: 'essay', text: 'JavaScript mengatur interaksi.' },
      },
    };
    const queryRaw = jest.fn().mockResolvedValue([{ id: 'response-1' }]);
    const responseFindUnique = jest.fn().mockImplementation(() =>
      Promise.resolve({
        ...storedResponse,
        itemScores: [...storedResponse.itemScores],
      }),
    );
    const responseUpdate = jest
      .fn()
      .mockImplementation((args: { data: { score: number | null; itemScores: unknown } }) => {
        storedResponse.score = args.data.score;
        storedResponse.itemScores = args.data.itemScores as unknown[];
        return Promise.resolve({ ...storedResponse });
      });
    const prisma: Record<string, unknown> = {
      $queryRaw: queryRaw,
      teacher: { findFirst: jest.fn().mockResolvedValue({ id: 'teacher-1' }) },
      teachingAssignment: { findFirst: jest.fn().mockResolvedValue({ id: 'assignment-1' }) },
      assessmentSession: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'session-1',
          status: 'active',
          teacherId: 'teacher-1',
          questions: [essayQuestion, secondEssayQuestion],
          title: 'Dua Esai',
          type: 'formatif',
          moduleId: 'module-1',
          classId: 'class-1',
          academicYear: '2026/2027',
          semester: 1,
          gradeTarget: 'uh',
          module: { subject: 'Pemrograman Web', teacherId: 'teacher-1' },
        }),
      },
      assessmentResponse: { findUnique: responseFindUnique, update: responseUpdate },
    };
    let transactionTail: Promise<void> = Promise.resolve();
    const transaction = jest.fn((callback: (tx: Record<string, unknown>) => Promise<unknown>) => {
      const result = transactionTail.then(() => callback(prisma));
      transactionTail = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    });
    prisma.$transaction = transaction;
    const service = await buildService(prisma);

    await Promise.all([
      service.gradeEssayResponse(
        'session-1',
        'response-1',
        {
          questionId: ESSAY_ID,
          criteriaScores: { c1: 80, c2: 70 },
        },
        GURU,
      ),
      service.gradeEssayResponse(
        'session-1',
        'response-1',
        {
          questionId: ESSAY_TWO_ID,
          criteriaScores: { d1: 90, d2: 80 },
        },
        GURU,
      ),
    ]);

    expect(storedResponse.itemScores).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ questionId: ESSAY_ID, status: 'manual_scored', scorePct: 76 }),
        expect.objectContaining({
          questionId: ESSAY_TWO_ID,
          status: 'manual_scored',
          scorePct: 85,
        }),
      ]),
    );
    expect(transaction).toHaveBeenCalledTimes(2);
    expect(queryRaw).toHaveBeenCalledTimes(2);
  });

  it('rejects essay grading when the owner no longer has the teaching assignment', async () => {
    const responseFindFirst = jest.fn();
    const service = await buildService({
      teacher: { findFirst: jest.fn().mockResolvedValue({ id: 'teacher-1' }) },
      teachingAssignment: { findFirst: jest.fn().mockResolvedValue(null) },
      assessmentSession: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'session-1',
          status: 'active',
          teacherId: 'teacher-1',
          questions: [essayQuestion],
          title: 'Esai CSS',
          type: 'formatif',
          moduleId: 'module-1',
          classId: 'class-1',
          academicYear: '2026/2027',
          semester: 1,
          gradeTarget: 'uh',
          module: { subject: 'Pemrograman Web', teacherId: 'teacher-1' },
        }),
      },
      assessmentResponse: { findFirst: responseFindFirst },
    });

    await expect(
      service.gradeEssayResponse(
        'session-1',
        'response-1',
        {
          questionId: ESSAY_ID,
          criteriaScores: { c1: 80, c2: 70 },
        },
        GURU,
      ),
    ).rejects.toThrow(ForbiddenException);
    expect(responseFindFirst).not.toHaveBeenCalled();
  });

  it('creates Grade idempotently by source assessment session on completion', async () => {
    const emit = jest.fn();
    const responseFindMany = jest.fn().mockResolvedValue([
      {
        id: 'response-1',
        studentId: 'student-1',
        score: 88,
        itemScores: [{ questionId: MC_ID, status: 'auto' }],
      },
    ]);
    const gradeUpsert = jest
      .fn()
      .mockResolvedValue({ id: 'grade-1', studentId: 'student-1', type: 'uh' });
    const outboxCreateMany = jest.fn().mockResolvedValue({ count: 2 });
    const service = await buildService(
      {
        teacher: {
          findFirst: jest.fn().mockResolvedValue({ id: 'teacher-1' }),
          findUnique: jest.fn().mockResolvedValue({ userId: 'user-teacher-1' }),
        },
        assessmentSession: {
          findFirst: jest.fn().mockResolvedValue({
            id: 'session-1',
            status: 'active',
            title: 'Formatif HTML',
            type: 'formatif',
            moduleId: 'module-1',
            classId: 'class-1',
            academicYear: '2026/2027',
            semester: 1,
            questions: [mcQuestion],
            gradeTarget: 'uh',
            module: { subject: 'Pemrograman Web', teacherId: 'teacher-1' },
          }),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
          findUniqueOrThrow: jest.fn().mockResolvedValue({ id: 'session-1', status: 'completed' }),
        },
        assessmentResponse: {
          findMany: responseFindMany,
        },
        teachingAssignment: {
          findFirst: jest.fn().mockResolvedValue({ id: 'assignment-1', academicYear: '2026/2027' }),
        },
        grade: {
          findUnique: jest.fn().mockResolvedValue(null),
          upsert: gradeUpsert,
        },
        assessmentEventOutbox: {
          createMany: outboxCreateMany,
          findMany: jest.fn().mockResolvedValue([]),
          updateMany: jest.fn().mockResolvedValue({ count: 0 }),
          update: jest.fn(),
        },
      },
      emit,
    );

    const result = await service.completeSession('session-1', GURU);

    expect(result.gradingSummary).toEqual({
      gradedCount: 1,
      pendingManualCount: 0,
      skippedCount: 0,
      gradeTarget: 'uh',
    });
    expect(responseFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          submittedAt: { not: null },
          OR: [{ lateSubmissionStatus: null }, { lateSubmissionStatus: 'accepted' }],
        }),
      }),
    );
    expect(gradeUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ sourceAssessmentSessionId: 'session-1', type: 'uh' }),
      }),
    );
    expect(outboxCreateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.arrayContaining([
          expect.objectContaining({
            eventType: 'grade.submitted',
            dedupeKey: 'grade.submitted:grade-1',
          }),
          expect.objectContaining({
            eventType: 'assessment.completed',
            dedupeKey: 'assessment.completed:session-1',
          }),
        ]),
        skipDuplicates: true,
      }),
    );
    expect(emit).not.toHaveBeenCalled();
  });

  it('marks outbox events emitted only after async listeners complete', async () => {
    const emitAsync = jest.fn().mockResolvedValue(['ok']);
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const update = jest.fn().mockResolvedValue({});
    const service = await buildService(
      {
        assessmentEventOutbox: {
          createMany: jest.fn().mockResolvedValue({ count: 0 }),
          findMany: jest.fn().mockResolvedValue([
            {
              id: 'event-1',
              eventType: 'grade.submitted',
              payload: { gradeId: 'grade-1', deliveryMode: 'outbox' },
              attempts: 0,
            },
          ]),
          updateMany,
          update,
        },
      },
      jest.fn(),
      emitAsync,
    );

    await (
      service as unknown as { dispatchAssessmentEventOutbox: () => Promise<void> }
    ).dispatchAssessmentEventOutbox();

    expect(emitAsync).toHaveBeenCalledWith('grade.submitted', {
      gradeId: 'grade-1',
      deliveryMode: 'outbox',
    });
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'event-1' },
        data: expect.objectContaining({ status: 'emitted', lastError: null }),
      }),
    );
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'event-1' }),
        data: expect.objectContaining({ status: 'emitting' }),
      }),
    );
  });

  it('keeps outbox events retryable when async listeners fail', async () => {
    const emitAsync = jest.fn().mockRejectedValue(new Error('listener failed'));
    const update = jest.fn().mockResolvedValue({});
    const service = await buildService(
      {
        assessmentEventOutbox: {
          createMany: jest.fn().mockResolvedValue({ count: 0 }),
          findMany: jest.fn().mockResolvedValue([
            {
              id: 'event-1',
              eventType: 'assessment.completed',
              payload: { sessionId: 'session-1', deliveryMode: 'outbox' },
              attempts: 0,
            },
          ]),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
          update,
        },
      },
      jest.fn(),
      emitAsync,
    );

    await (
      service as unknown as { dispatchAssessmentEventOutbox: () => Promise<void> }
    ).dispatchAssessmentEventOutbox();

    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'event-1' },
        data: expect.objectContaining({
          status: 'failed',
          lastError: 'listener failed',
          nextAttemptAt: expect.any(Date),
        }),
      }),
    );
    expect(update).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'emitted' }),
      }),
    );
  });

  it('dead-letters outbox events after the retry limit', async () => {
    const emitAsync = jest.fn().mockRejectedValue(new Error('listener failed'));
    const update = jest.fn().mockResolvedValue({});
    const service = await buildService(
      {
        assessmentEventOutbox: {
          createMany: jest.fn().mockResolvedValue({ count: 0 }),
          findMany: jest.fn().mockResolvedValue([
            {
              id: 'event-1',
              eventType: 'assessment.completed',
              payload: { sessionId: 'session-1', deliveryMode: 'outbox' },
              attempts: 4,
            },
          ]),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
          update,
        },
      },
      jest.fn(),
      emitAsync,
    );

    await (
      service as unknown as { dispatchAssessmentEventOutbox: () => Promise<void> }
    ).dispatchAssessmentEventOutbox();

    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'event-1' },
        data: expect.objectContaining({
          status: 'dead_letter',
          lastError: 'listener failed',
          deadLetterAt: expect.any(Date),
        }),
      }),
    );
  });

  it('exposes PII-safe outbox health for reviewers', async () => {
    const service = await buildService({
      assessmentEventOutbox: {
        createMany: jest.fn().mockResolvedValue({ count: 0 }),
        groupBy: jest.fn().mockResolvedValue([
          { status: 'pending', _count: { _all: 2 } },
          { status: 'dead_letter', _count: { _all: 1 } },
          { status: 'emitted', _count: { _all: 7 } },
        ]),
        findFirst: jest.fn().mockResolvedValue({ createdAt: new Date('2026-08-10T01:00:00.000Z') }),
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'event-dead',
            eventType: 'grade.submitted',
            attempts: 5,
            lastError: 'listener failed',
            deadLetterAt: new Date('2026-08-10T02:00:00.000Z'),
            updatedAt: new Date('2026-08-10T02:00:00.000Z'),
          },
        ]),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        update: jest.fn(),
      },
    });

    await expect(service.getOutboxHealth(SUPER_ADMIN)).resolves.toEqual({
      counts: { pending: 2, emitting: 0, failed: 0, emitted: 7, deadLetter: 1 },
      oldestRetryableAt: new Date('2026-08-10T01:00:00.000Z'),
      recentDeadLetters: [
        {
          id: 'event-dead',
          eventType: 'grade.submitted',
          attempts: 5,
          lastError: 'listener failed',
          deadLetterAt: new Date('2026-08-10T02:00:00.000Z'),
          updatedAt: new Date('2026-08-10T02:00:00.000Z'),
        },
      ],
    });
  });

  it('does not create Grade for diagnostic sessions', async () => {
    const gradeUpsert = jest.fn();
    const service = await buildService({
      teacher: { findFirst: jest.fn().mockResolvedValue({ id: 'teacher-1' }) },
      assessmentSession: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'session-1',
          status: 'active',
          title: 'Diagnostik awal',
          type: 'diagnostik',
          moduleId: 'module-1',
          classId: 'class-1',
          academicYear: '2026/2027',
          semester: 1,
          questions: [mcQuestion],
          gradeTarget: null,
          module: { subject: 'Pemrograman Web', teacherId: 'teacher-1' },
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUniqueOrThrow: jest.fn().mockResolvedValue({ id: 'session-1', status: 'completed' }),
      },
      assessmentResponse: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'response-1',
            studentId: 'student-1',
            score: 88,
            itemScores: [{ questionId: MC_ID, status: 'auto' }],
          },
        ]),
      },
      grade: { upsert: gradeUpsert },
    });

    const result = await service.completeSession('session-1', GURU);

    expect(result.gradingSummary.gradeTarget).toBeNull();
    expect(gradeUpsert).not.toHaveBeenCalled();
  });

  it('computes item analysis from typed answers and item scores', async () => {
    const service = await buildService({
      teacher: { findFirst: jest.fn().mockResolvedValue({ id: 'teacher-1' }) },
      assessmentSession: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'session-1',
          title: 'Analisis',
          type: 'formatif',
          status: 'completed',
          teacherId: 'teacher-1',
          classId: 'class-1',
          questions: [mcQuestion, trueFalseQuestion],
        }),
      },
      assessmentResponse: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'r1',
            score: 100,
            itemScores: [],
            answers: {
              [MC_ID]: { type: 'multiple_choice', optionId: 'a' },
              [TF_ID]: { type: 'true_false', value: true },
            },
          },
          {
            id: 'r2',
            score: 0,
            itemScores: [],
            answers: {
              [MC_ID]: { type: 'multiple_choice', optionId: 'b' },
              [TF_ID]: { type: 'true_false', value: false },
            },
          },
        ]),
      },
    });

    const result = await service.getSessionAnalysis('session-1', GURU);

    expect(result.summary.totalStudents).toBe(2);
    expect(result.itemAnalysis[0]).toEqual(
      expect.objectContaining({ questionId: MC_ID, correctCount: 1, wrongCount: 1 }),
    );
    expect(result.itemAnalysis[1]).toEqual(
      expect.objectContaining({ questionId: TF_ID, correctCount: 1, wrongCount: 1 }),
    );
  });
});
