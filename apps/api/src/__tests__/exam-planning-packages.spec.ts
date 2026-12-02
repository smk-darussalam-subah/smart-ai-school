import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { AuthUser } from '@smk/auth';
import type { AcademicPeriodService } from '../academic-period/academic-period.service';
import { ExamPlanningPackagesSchema } from '../assessment/exam-contract';
import { compareExamPackage } from '../assessment/exam-agenda-planning.service';
import { ExamScheduleService } from '../assessment/exam-schedule.service';
import type { PermissionsService } from '../permissions/permissions.service';
import type { PrismaService } from '../prisma/prisma.service';

const actor: AuthUser = { keycloakId: 'qa-admin', username: 'qa-admin', email: 'qa@example.invalid',
  fullName: 'QA Admin', roles: ['SUPER_ADMIN'] };
const title = 'Sumatif UAS Matematika - X TO 1';
const assignment = { subject: 'Matematika', teacherId: 'teacher', classId: 'class', academicYear: '2026/2027' };
const draft = { ...assignment, title, durationMinutes: 120, teachingAssignment: assignment, program: null };
const original = { id: 'original', title, subject: assignment.subject, version: 1 };

describe('exam agenda package equivalence', () => {
  const question = { id: 'one', text: '2 + 2', options: [{ id: 'a', text: '4' }, { id: 'b', text: '5' }], answer: 'a',
    image: 'figure-a', rubric: 'rubric', points: 5 };
  const another = { id: 'two', text: '3 + 3', points: 5 };
  const weights = { maxScore: 100 };
  const draft = [question, another];

  it('distinguishes exact snapshots from reordered questions', () => {
    expect(compareExamPackage(draft, draft, weights, weights)).toBe('exact');
    expect(compareExamPackage(draft, [another, question], weights, weights)).toBe('reordered');
  });

  it.each([{ answer: 'b' }, { options: [...question.options].reverse() }, { image: 'figure-b' },
    { rubric: 'new rubric' }, { points: 4 }, { text: '2 + 3' }, { id: 'three' }])(
    'blocks a change to the question snapshot: %o', (change) => {
      expect(compareExamPackage(draft, [{ ...question, ...change }, another], weights, weights)).toBe('different');
    },
  );

  it('blocks differences in weights, duplicate IDs and missing snapshots', () => {
    expect(compareExamPackage(draft, draft, weights, { maxScore: 90 })).toBe('different');
    expect(compareExamPackage([question, question], [question, question], null, null)).toBe('different');
    expect(compareExamPackage([], [], null, null)).toBe('different');
  });
});

function setup() {
  const db = {
    user: { findFirst: jest.fn().mockResolvedValue({ id: 'admin', role: 'SUPER_ADMIN' }) },
    assessmentSession: { findFirst: jest.fn().mockResolvedValue(draft) },
    examPackage: { findFirst: jest.fn(), findMany: jest.fn().mockResolvedValue([original]) },
  };
  const permissions = {
    getActivePositionCodes: jest.fn().mockResolvedValue(new Set()),
    hasFreshPermission: jest.fn().mockResolvedValue(true),
  };
  const service = new ExamScheduleService(db as unknown as PrismaService, {} as AcademicPeriodService,
    permissions as unknown as PermissionsService);
  return { service, db, permissions };
}

describe('exam planning package options', () => {
  it('queries the exact draft title, teacher and subject before limiting the result', async () => {
    const { service, db } = setup();
    await expect(service.planningPackages('draft', ExamPlanningPackagesSchema.parse({}), actor)).resolves.toEqual({
      packages: [original], nextCursor: null, allowsOtherPackages: true,
    });
    expect(db.examPackage.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { teacherId: assignment.teacherId, subject: assignment.subject, title },
      take: 51, select: { id: true, title: true, subject: true, version: true },
    }));
  });

  it('scopes an alternate-package cursor and applies a deterministic order for tied timestamps', async () => {
    const { service, db } = setup();
    const anchor = { id: 'other-package', createdAt: new Date('2026-08-01') };
    db.examPackage.findFirst.mockResolvedValueOnce(anchor);
    const scope = { teacherId: assignment.teacherId, subject: assignment.subject, title: { not: title } };
    await service.planningPackages('draft', { scope: 'other', after: anchor.id }, actor);
    expect(db.examPackage.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { ...scope, id: anchor.id } }));
    expect(db.examPackage.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { ...scope, OR: [{ createdAt: { lt: anchor.createdAt } }, { createdAt: anchor.createdAt, id: { gt: anchor.id } }] },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    }));
    db.examPackage.findFirst.mockResolvedValueOnce(null);
    await expect(service.planningPackages('draft', { scope: 'other', after: original.id }, actor))
      .rejects.toBeInstanceOf(BadRequestException);
  });

  it('denies revoked authority before reading drafts and rejects a mismatched class assignment', async () => {
    const { service, db, permissions } = setup();
    permissions.hasFreshPermission.mockResolvedValueOnce(false);
    await expect(service.planningPackages('draft', { scope: 'draft' }, actor)).rejects.toBeInstanceOf(ForbiddenException);
    expect(db.assessmentSession.findFirst).not.toHaveBeenCalled();
    db.assessmentSession.findFirst.mockResolvedValueOnce({ ...draft, classId: 'wrong-class' });
    await expect(service.planningPackages('draft', { scope: 'draft' }, actor)).rejects.toBeInstanceOf(NotFoundException);
    expect(db.examPackage.findMany).not.toHaveBeenCalled();
  });

  it('keeps a program on its existing package without offering alternates', async () => {
    const { service, db } = setup();
    const programDraft = { ...draft, program: { ownerId: 'owner', packageId: original.id } };
    db.assessmentSession.findFirst.mockResolvedValue(programDraft);
    db.examPackage.findFirst.mockResolvedValue(original);
    await expect(service.planningPackages('draft', { scope: 'draft' }, actor)).resolves.toEqual({
      packages: [original], nextCursor: null, allowsOtherPackages: false,
    });
    expect(db.examPackage.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: original.id, teacherId: assignment.teacherId }),
    }));
    await expect(service.planningPackages('draft', { scope: 'other' }, actor)).rejects.toBeInstanceOf(BadRequestException);
  });
});
