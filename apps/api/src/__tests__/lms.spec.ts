// =============================================================================
// 2P-1: LmsService — ownership di query, visibilitas siswa, progres (upsert).
// =============================================================================

jest.mock('@smk/logger', () => ({
  logger: { error: jest.fn(), info: jest.fn(), warn: jest.fn(), debug: jest.fn() },
  auditLog: jest.fn(),
}));

import { Test, TestingModule } from '@nestjs/testing';
import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { AuthUser } from '@smk/auth';
import { LmsController } from '../lms/lms.controller';
import { CreateLmsModuleSchema, UpdateLmsModuleSchema } from '../lms/dto/lms.dto';
import { LmsEventListener } from '../lms/lms.event-listener';
import { LmsService } from '../lms/lms.service';
import { PrismaService } from '../prisma/prisma.service';
import { AcademicPeriodService } from '../academic-period/academic-period.service';

const GURU: AuthUser = { keycloakId: 'kc-guru', username: 'guru1', roles: ['GURU'] } as AuthUser;
const SISWA: AuthUser = {
  keycloakId: 'kc-siswa',
  username: 'siswa1',
  roles: ['SISWA'],
} as AuthUser;
const WAKA: AuthUser = {
  keycloakId: 'kc-waka',
  username: 'waka',
  roles: ['GURU', 'WAKA_KURIKULUM'],
} as AuthUser;

const baseCreate = {
  subject: 'Pemrograman Web',
  title: 'Struktur HTML',
  kktp: 75,
  orderIndex: 0,
  classId: 'class-1',
  academicYear: '2025/2026',
  semester: 1,
};

describe('LmsService', () => {
  let service: LmsService;
  const teacherFindFirst = jest.fn();
  const teachingAssignmentFindFirst = jest.fn();
  const studentFindFirst = jest.fn();
  const findFirst = jest.fn();
  const findUnique = jest.fn();
  const findMany = jest.fn();
  const count = jest.fn();
  const create = jest.fn();
  const update = jest.fn();
  const updateMany = jest.fn();
  const deleteMany = jest.fn();
  const del = jest.fn();
  const progressUpsert = jest.fn();
  const progressFindMany = jest.fn();
  const progressFindUnique = jest.fn();
  const studentCount = jest.fn();
  const rppFindUnique = jest.fn();
  const kktpFindUnique = jest.fn();

  beforeEach(async () => {
    [
      teacherFindFirst,
      teachingAssignmentFindFirst,
      studentFindFirst,
      findFirst,
      findUnique,
      findMany,
      count,
      create,
      update,
      updateMany,
      deleteMany,
      del,
      progressUpsert,
      progressFindMany,
      progressFindUnique,
      studentCount,
      rppFindUnique,
      kktpFindUnique,
    ].forEach((m) => m.mockReset());
    teacherFindFirst.mockResolvedValue({ id: 'teacher-1' });
    // W3-6: default — GURU has matching assignment for any create call in legacy tests.
    teachingAssignmentFindFirst.mockResolvedValue({ id: 'ta-1' });
    studentFindFirst.mockResolvedValue({ id: 'student-1', classId: 'class-1' });
    findUnique.mockResolvedValue({
      ...baseCreate,
      id: 'lms-1',
      teacherId: 'teacher-1',
      rppId: null,
      status: 'draft',
    });
    updateMany.mockResolvedValue({ count: 1 });
    deleteMany.mockResolvedValue({ count: 1 });
    create.mockImplementation((a: { data: Record<string, unknown> }) =>
      Promise.resolve({ id: 'lms-1', ...a.data }),
    );
    update.mockImplementation((a: { data: Record<string, unknown> }) =>
      Promise.resolve({ id: 'lms-1', ...a.data }),
    );
    progressUpsert.mockImplementation((a: { create: Record<string, unknown> }) =>
      Promise.resolve({ id: 'prog-1', ...a.create }),
    );
    count.mockResolvedValue(0);
    findMany.mockResolvedValue([]);
    progressFindMany.mockResolvedValue([]);
    progressFindUnique.mockResolvedValue(null);
    studentCount.mockResolvedValue(0);

    const prisma = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      teacher: { findFirst: teacherFindFirst },
      teachingAssignment: { findFirst: teachingAssignmentFindFirst },
      student: { findFirst: studentFindFirst, count: studentCount },
      rpp: { findUnique: rppFindUnique },
      kktpConfig: { findUnique: kktpFindUnique },
      lmsModule: {
        findFirst,
        findUnique,
        findUniqueOrThrow: findUnique,
        findMany,
        count,
        create,
        update,
        updateMany,
        deleteMany,
        delete: del,
      },
      lmsModuleProgress: {
        upsert: progressUpsert,
        findMany: progressFindMany,
        findUnique: progressFindUnique,
      },
    };
    const database = {
      ...prisma,
      $transaction: (callback: (tx: typeof prisma) => Promise<unknown>) => callback(prisma),
    };
    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        LmsService,
        { provide: PrismaService, useValue: database },
        {
          provide: AcademicPeriodService,
          useValue: {
            acquireCutoverLock: jest.fn().mockResolvedValue(undefined),
            assertWritablePeriodWithCutoverLock: jest.fn().mockResolvedValue(undefined),
            assertWritablePeriod: jest.fn().mockResolvedValue(undefined),
          },
        },
      ],
    }).compile();
    service = moduleRef.get(LmsService);
  });

  it('create publish=true → status published', async () => {
    await service.create({ ...baseCreate, publish: true }, GURU);
    expect(create.mock.calls[0][0].data.status).toBe('published');
  });

  it.each([82, null])('inherits the configured KKTP, falling back only when absent (%p)', async (configured) => {
    kktpFindUnique.mockResolvedValue(configured === null ? null : { kktp: configured });
    const dto = CreateLmsModuleSchema.parse({ ...baseCreate, classId: undefined, kktp: undefined });
    await service.create({ ...dto, classId: baseCreate.classId }, GURU);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ kktp: configured ?? 75 }),
    }));
  });

  it('preserves KKTP when omitted from a patch and accepts explicit zero', async () => {
    for (const empty of [null, '', ' ']) {
      expect(UpdateLmsModuleSchema.safeParse({ kktp: empty }).success).toBe(false);
    }
    await service.update('lms-1', UpdateLmsModuleSchema.parse({ title: 'Materi disunting' }), GURU);
    expect(updateMany.mock.calls[0][0].data).not.toHaveProperty('kktp');
    await service.update('lms-1', UpdateLmsModuleSchema.parse({ kktp: 0 }), GURU);
    expect(updateMany.mock.calls[1][0].data).toEqual({ kktp: 0 });
  });

  it('uses the configured threshold for draft modules automatically created from an approved RPP', async () => {
    const createDraft = jest.fn();
    const listener = new LmsEventListener({
      lmsModule: { findFirst: jest.fn().mockResolvedValue(null), create: createDraft.mockResolvedValue({ id: 'module' }) },
      rpp: { findUnique: jest.fn().mockResolvedValue({
        id: 'rpp', teacherId: 'teacher', classId: 'class', subject: 'Pemrograman Web',
        title: 'Struktur HTML', academicYear: '2025/2026', semester: 1, body: {},
      }) },
      kktpConfig: { findUnique: jest.fn().mockResolvedValue({ kktp: 83 }) },
    } as unknown as PrismaService);
    await listener.handleRppReviewed({
      rppId: 'rpp', teacherId: 'teacher', title: 'Struktur HTML',
      decision: 'approved', note: null, reviewedAtIso: '2026-07-05T10:00:00Z',
    });
    expect(createDraft).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ kktp: 83 }),
    }));
  });

  it('create publish=false → status draft', async () => {
    await service.create({ ...baseCreate, publish: false }, GURU);
    expect(create.mock.calls[0][0].data.status).toBe('draft');
  });

  it('findAll GURU → di-scope ke teacherId sendiri', async () => {
    await service.findAll({ page: 1, limit: 50 } as never, GURU);
    expect(findMany.mock.calls[0][0].where.teacherId).toBe('teacher-1');
  });

  it('findAll WAKA_KURIKULUM hasil active appointment → reviewer, tidak di-scope teacher sendiri', async () => {
    await service.findAll({ page: 1, limit: 50 } as never, WAKA);
    expect(findMany.mock.calls[0][0].where.teacherId).toBeUndefined();
    expect(teacherFindFirst).not.toHaveBeenCalled();
  });

  it('findAll SISWA → hanya published + visibilitas kelas, ratakan myProgress', async () => {
    findMany.mockResolvedValueOnce([
      {
        id: 'lms-1',
        subject: 'X',
        progress: [{ progress: 50, status: 'active', startedAt: null, completedAt: null }],
      },
    ]);
    const res = await service.findAll({ page: 1, limit: 50 } as never, SISWA);
    const where = findMany.mock.calls[0][0].where;
    expect(where.status).toBe('published');
    const first = res.data[0] as { myProgress: { progress: number } };
    expect(first.myProgress.progress).toBe(50);
  });

  it('updateProgress modul belum published → Forbidden', async () => {
    findUnique.mockResolvedValue({ id: 'lms-1', status: 'draft', classId: 'class-1' });
    await expect(service.updateProgress('lms-1', { progress: 30 }, SISWA)).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('updateProgress progress=100 → status completed + completedAt', async () => {
    findUnique.mockResolvedValue({ id: 'lms-1', status: 'published', classId: null });
    await service.updateProgress('lms-1', { progress: 100 }, SISWA);
    const arg = progressUpsert.mock.calls[0][0];
    expect(arg.create.status).toBe('completed');
    expect(arg.create.completedAt).toBeInstanceOf(Date);
    expect(arg.update.status).toBe('completed');
  });

  it('update modul bukan milik sendiri → NotFound', async () => {
    findUnique.mockResolvedValue(null);
    await expect(service.update('lms-x', { title: 'baru' }, GURU)).rejects.toThrow(
      NotFoundException,
    );
  });

  it('setStatus publish modul milik sendiri', async () => {
    await service.setStatus('lms-1', 'published', GURU);
    expect(updateMany.mock.calls[0][0].data.status).toBe('published');
  });

  it('getProgress milik sendiri → progres siswa + classStudentCount', async () => {
    findUnique.mockResolvedValue({
      id: 'lms-1',
      title: 'M',
      subject: 'X',
      classId: 'class-1',
      teacherId: 'teacher-1',
    });
    progressFindMany.mockResolvedValue([
      {
        progress: 100,
        status: 'completed',
        startedAt: new Date(),
        completedAt: new Date(),
        student: { nis: '101', user: { fullName: 'Ani' } },
      },
    ]);
    studentCount.mockResolvedValue(30);
    const res = await service.getProgress('lms-1', GURU);
    expect(res.progress[0]).toMatchObject({
      name: 'Ani',
      nis: '101',
      progress: 100,
      status: 'completed',
    });
    expect(res.classStudentCount).toBe(30);
  });

  it('getProgress modul bukan milik sendiri → Forbidden', async () => {
    findUnique.mockResolvedValue({
      id: 'lms-1',
      title: 'M',
      subject: 'X',
      classId: null,
      teacherId: 'teacher-LAIN',
    });
    await expect(service.getProgress('lms-1', GURU)).rejects.toThrow(ForbiddenException);
  });

  it('getProgress WAKA_KURIKULUM hasil active appointment → boleh monitor modul guru lain', async () => {
    findUnique.mockResolvedValue({
      id: 'lms-1',
      title: 'M',
      subject: 'X',
      classId: 'class-1',
      teacherId: 'teacher-LAIN',
    });
    progressFindMany.mockResolvedValue([]);
    studentCount.mockResolvedValue(31);
    const res = await service.getProgress('lms-1', WAKA);
    expect(res.classStudentCount).toBe(31);
    expect(teacherFindFirst).not.toHaveBeenCalled();
  });

  // ── findMyLearning (W1-2) ─────────────────────────────────────────────────

  it('findMyLearning SISWA → modul published + myProgress + stats', async () => {
    findMany.mockResolvedValueOnce([
      {
        id: 'lms-1',
        subject: 'X',
        status: 'published',
        classId: 'class-1',
        progress: [{ progress: 100, status: 'completed', startedAt: null, completedAt: null }],
      },
      {
        id: 'lms-2',
        subject: 'Y',
        status: 'published',
        classId: 'class-1',
        progress: [{ progress: 50, status: 'active', startedAt: null, completedAt: null }],
      },
      { id: 'lms-3', subject: 'Z', status: 'published', classId: 'class-1', progress: [] },
    ]);
    const res = await service.findMyLearning(SISWA);
    expect(res.data).toHaveLength(3);
    expect((res.data[0] as { myProgress: { progress: number } }).myProgress.progress).toBe(100);
    expect((res.data[2] as { myProgress: unknown }).myProgress).toBeNull();
    expect(res.stats).toEqual({
      total: 3,
      completed: 1,
      inProgress: 1,
      notStarted: 1,
      avgProgress: 50,
    });
  });

  it('findMyLearning SISWA → visibilitas published + kelas sendiri', async () => {
    findMany.mockResolvedValueOnce([]);
    await service.findMyLearning(SISWA);
    const where = findMany.mock.calls[0][0].where;
    expect(where.status).toBe('published');
    expect(where.OR).toBeDefined();
  });

  // ── findOne SISWA myProgress (W1-2) ────────────────────────────────────────

  it('findOne SISWA published → sertakan myProgress', async () => {
    findUnique.mockResolvedValue({
      id: 'lms-1',
      status: 'published',
      classId: 'class-1',
      class: { id: 'class-1', name: 'X' },
      teacherId: 't-1',
    });
    progressFindUnique.mockResolvedValue({
      id: 'prog-1',
      progress: 75,
      status: 'active',
      startedAt: new Date(),
      completedAt: null,
    });
    const res = (await service.findOne('lms-1', SISWA)) as { myProgress: { progress: number } };
    expect(res.myProgress.progress).toBe(75);
    expect(progressFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { moduleId_studentId: { moduleId: 'lms-1', studentId: 'student-1' } },
      }),
    );
  });

  it('findOne SISWA draft → Forbidden (belum published)', async () => {
    findUnique.mockResolvedValue({
      id: 'lms-1',
      status: 'draft',
      classId: 'class-1',
      class: { id: 'class-1', name: 'X' },
      teacherId: 't-1',
    });
    await expect(service.findOne('lms-1', SISWA)).rejects.toThrow(ForbiddenException);
  });

  // ── W3-6: RPP/LMS ownership validation ─────────────────────────────────
  it('W3-6: GURU create tanpa rppId + classId di luar assignment → Forbidden', async () => {
    teachingAssignmentFindFirst.mockResolvedValue(null);
    await expect(
      service.create(
        {
          ...baseCreate,
          classId: 'class-lain',
          publish: false,
        },
        GURU,
      ),
    ).rejects.toThrow(ForbiddenException);
  });

  it('W3-6: GURU create tanpa rppId & tanpa classId → Forbidden (class wajib)', async () => {
    await expect(
      service.create(
        {
          ...baseCreate,
          classId: undefined,
          publish: false,
        },
        GURU,
      ),
    ).rejects.toThrow(ForbiddenException);
  });

  it('W3-6: GURU create dengan rppId milik sendiri → sukses, derive dari RPP', async () => {
    rppFindUnique.mockResolvedValue({
      id: 'rpp-1',
      teacherId: 'teacher-1',
      classId: 'class-from-rpp',
      subject: 'Subjek From RPP',
      academicYear: '2026/2027',
      status: 'approved',
      semester: 1,
    });
    await service.create({ ...baseCreate, rppId: 'rpp-1', publish: false }, GURU);
    const data = create.mock.calls[0][0].data;
    expect(data.rppId).toBe('rpp-1');
    expect(data.classId).toBe('class-from-rpp'); // derived from RPP
    expect(data.subject).toBe('Subjek From RPP');
    expect(data.academicYear).toBe('2026/2027');
  });

  it('W3-6: GURU create dengan rppId milik guru lain → Forbidden', async () => {
    rppFindUnique.mockResolvedValue({
      id: 'rpp-1',
      teacherId: 'teacher-LAIN',
      classId: 'class-x',
      subject: 'X',
      academicYear: '2026/2027',
      status: 'approved',
    });
    await expect(
      service.create({ ...baseCreate, rppId: 'rpp-1', publish: false }, GURU),
    ).rejects.toThrow(ForbiddenException);
  });

  it('W3-6: GURU create dengan rppId yang tidak ada → NotFound', async () => {
    rppFindUnique.mockResolvedValue(null);
    await expect(
      service.create({ ...baseCreate, rppId: 'rpp-fiktif', publish: false }, GURU),
    ).rejects.toThrow(NotFoundException);
  });

  it.each(['draft', 'published'])(
    'R01 rejects class→null for %s, not just published',
    async (status) => {
      findUnique.mockResolvedValue({
        ...baseCreate,
        id: 'lms-1',
        teacherId: 'teacher-1',
        rppId: null,
        status,
      });
      await expect(service.update('lms-1', { classId: null }, GURU)).rejects.toThrow(
        ForbiddenException,
      );
      expect(updateMany).not.toHaveBeenCalled();
    },
  );
  it('R01 rejects foreign RPP on owned module, including reviewer teacher', async () => {
    rppFindUnique.mockResolvedValue({ teacherId: 'teacher-other' });
    await expect(service.update('lms-1', { rppId: 'rpp-foreign' }, WAKA)).rejects.toThrow(
      ForbiddenException,
    );
    expect(updateMany).not.toHaveBeenCalled();
  });
  it('R01 validates effective assignment for title-only edit', async () => {
    teachingAssignmentFindFirst.mockResolvedValue(null);
    await expect(service.update('lms-1', { title: 'New content' }, GURU)).rejects.toThrow(
      ForbiddenException,
    );
    expect(updateMany).not.toHaveBeenCalled();
  });
  it('R01 preserves content edits of existing general module without new audience', async () => {
    findUnique.mockResolvedValue({
      ...baseCreate,
      id: 'lms-1',
      teacherId: 'teacher-1',
      rppId: null,
      classId: null,
      status: 'published',
    });
    await service.update('lms-1', { title: 'General content', classId: null }, GURU);
    expect(updateMany).toHaveBeenCalled();
    expect(teachingAssignmentFindFirst).not.toHaveBeenCalled();
    await expect(
      service.update('lms-1', { subject: 'Different public context' }, GURU),
    ).rejects.toThrow(ForbiddenException);
  });
  it('R01 permits explicit RPP detach but rejects mismatched linked period', async () => {
    const current = {
      ...baseCreate,
      id: 'lms-1',
      teacherId: 'teacher-1',
      rppId: 'rpp-own',
      status: 'published',
    };
    findUnique.mockResolvedValue(current);
    rppFindUnique.mockResolvedValue({ ...current, id: 'rpp-own', semester: 2 });
    await expect(service.update('lms-1', { title: 'Updated title' }, GURU)).rejects.toThrow(
      ForbiddenException,
    );
    await service.update('lms-1', { rppId: null, title: 'Detached source' }, GURU);
    expect(updateMany.mock.calls[0][0].data.rppId).toBeNull();
  });
  it('R02 completed timestamp and max progress survive sequential stale value', async () => {
    findUnique.mockResolvedValue({
      ...baseCreate,
      id: 'lms-1',
      teacherId: 'teacher-1',
      status: 'published',
    });
    const completedAt = new Date('2026-10-24T01:00:00Z');
    progressFindUnique.mockResolvedValue({ progress: 100, status: 'completed', completedAt });
    await service.updateProgress('lms-1', { progress: 20, status: 'active' }, SISWA);
    expect(progressUpsert.mock.calls[0][0].update).toEqual({
      progress: 100,
      status: 'completed',
      completedAt,
    });
  });
  it.each<AuthUser>([GURU, { ...GURU, roles: ['SUPER_ADMIN'] }])(
    'R03 archived delete conflicts for $roles',
    async (actor) => {
      findUnique.mockResolvedValue({
        ...baseCreate,
        id: 'lms-1',
        teacherId: 'teacher-1',
        status: 'archived',
      });
      await expect(service.remove('lms-1', actor)).rejects.toThrow(ConflictException);
      expect(deleteMany).not.toHaveBeenCalled();
    },
  );
});

describe('LmsController appointment-aware reviewer metadata', () => {
  it('GET reviewer paths request WAKA_KURIKULUM so RolesGuard can enrich from active Appointment', () => {
    expect(Reflect.getMetadata('roles', LmsController.prototype.findAll)).toEqual([
      'SUPER_ADMIN',
      'KEPALA_SEKOLAH',
      'WAKA_KURIKULUM',
      'GURU',
      'SISWA',
    ]);
    expect(Reflect.getMetadata('roles', LmsController.prototype.findOne)).toEqual([
      'SUPER_ADMIN',
      'KEPALA_SEKOLAH',
      'WAKA_KURIKULUM',
      'GURU',
      'SISWA',
    ]);
    expect(Reflect.getMetadata('roles', LmsController.prototype.getProgress)).toEqual([
      'SUPER_ADMIN',
      'KEPALA_SEKOLAH',
      'WAKA_KURIKULUM',
      'GURU',
    ]);
  });

  it('write paths stay GURU-owned and do not grant WAKA broad LMS mutation', () => {
    expect(Reflect.getMetadata('roles', LmsController.prototype.create)).toEqual(['GURU']);
    expect(Reflect.getMetadata('roles', LmsController.prototype.update)).toEqual(['GURU']);
    expect(Reflect.getMetadata('roles', LmsController.prototype.publish)).toEqual(['GURU']);
    expect(Reflect.getMetadata('roles', LmsController.prototype.archive)).toEqual(['GURU']);
    expect(Reflect.getMetadata('roles', LmsController.prototype.updateProgress)).toEqual(['SISWA']);
  });
});
