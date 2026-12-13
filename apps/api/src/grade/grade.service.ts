// =============================================================================
// GradeService — CRUD nilai + ownership
//
// RBAC (di service layer, pola SMA-36):
//   POST:  hanya GURU; harus punya TeachingAssignment untuk assignment tersebut.
//   GET:   SA/KS/TU → semua; GURU → nilai kelas sendiri; SISWA → diri sendiri;
//          ORANG_TUA → nilai anak.
//   PATCH: SA → selalu bisa; GURU(own) → hanya jika submittedBy === userId
//          DAN dalam 7 hari kalender sejak createdAt.
//
// DOBEL GUARD (service layer):
//   UTS/UAS → cek duplikat (studentId, assignmentId, semester, type) sebelum INSERT.
//   UH/praktik/sikap → boleh banyak.
//
// submittedBy = auth.users.id (bukan teacherId), konsisten dengan audit field schema.
// =============================================================================

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { GradeType, Prisma } from '@prisma/client';
import { AuthUser } from '@smk/auth';
import { PrismaService } from '../prisma/prisma.service';
import { isGuruOnly, isSiswaOnly, isOrangTuaOnly, resolveUserId, resolveTeacherId, resolveSiswaId } from '../common/helpers/role-helpers';
import { CreateGradeDto } from './dto/create-grade.dto';
import { UpdateGradeDto } from './dto/update-grade.dto';
import { ListGradesQuery } from './dto/list-grades.dto';
import { EVENTS, GradeSubmittedPayload } from '../events/events.types';
import { AcademicPeriodService } from '../academic-period/academic-period.service';
import { PermissionsService } from '../permissions/permissions.service';
import { assertFreshMutationAuthority } from '../common/helpers/identity-mutation-lock';
import { OPERATIONAL_TEACHER_WHERE } from '../common/helpers/operational-teacher';
import { parseMakeupGradeSnapshot } from '../assessment/exam-makeup-grade';

// ── Konstanta ─────────────────────────────────────────────────────────────────

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

// ── Select shape ─────────────────────────────────────────────────────────────

const GRADE_SELECT = {
  id:           true,
  studentId:    true,
  assignmentId: true,
  semester:     true,
  academicYear: true,
  score:        true,
  type:         true,
  notes:        true,
  submittedBy:  true,
  sourceAssessmentSessionId: true,
  requestId: true,
  archivedAt: true,
  archivedBy: true,
  archiveReason: true,
  sourceAssessmentSession: { select: { title: true, examSchedule: { select: { makeupOfSessionId: true } } } },
  createdAt:    true,
  updatedAt:    true,
  student: {
    select: {
      id:  true,
      nis: true,
      user: { select: { fullName: true } },
    },
  },
  assignment: {
    select: {
      id:          true,
      subject:     true,
      teacherId:   true,
      classId:     true,
      academicYear: true,
      class:   { select: { id: true, name: true } },
      teacher: { select: { id: true, user: { select: { fullName: true } } } },
    },
  },
} as const;

// ── Service ───────────────────────────────────────────────────────────────────

@Injectable()
export class GradeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly eventEmitter: EventEmitter2,
    private readonly academicPeriod: AcademicPeriodService,
  ) {}

  async roster(
    { assignmentId, academicYear, semester }: { assignmentId: string; academicYear: string; semester: number },
    user: AuthUser,
  ) {
    const teacherId = await resolveTeacherId(this.prisma, user.keycloakId);
    return this.prisma.$transaction(async tx => {
      const assignment = await tx.teachingAssignment.findFirst({
        where: { id: assignmentId, academicYear, teacherId },
        select: { classId: true },
      });
      if (!assignment) throw new NotFoundException('Penugasan rombel untuk periode ini tidak ditemukan.');

      const active = await this.academicPeriod.getActivePeriod(tx);
      const period = await this.academicPeriod.findPeriodByCodeAndSemester(academicYear, semester, tx);
      const { classId } = assignment;
      const historical = active.semesterId !== period.semesterId;
      const where: Prisma.StudentWhereInput = historical
        ? {
          deletedAt: null,
          joinedAt: { lte: period.endDate },
          OR: [
            { grades: { some: { assignmentId, academicYear, semester } } },
            { reportCards: { some: { classId, academicYear, semester, distributedAt: { not: null } } } },
            { attendance: { some: { classId, date: { gte: period.startDate, lte: period.endDate } } } },
            { sessionAttendance: { some: { session: { classId, semesterId: period.semesterId } } } },
            { examParticipations: { some: { rosterClassId: classId, schedule: {
              publishedAt: { not: null }, cancelledAt: null, session: { academicYear, semester },
            } } } },
            { examParticipations: { some: { rosterClassId: null, schedule: {
              publishedAt: { not: null }, cancelledAt: null,
              session: { classId, academicYear, semester, program: null },
            } } } },
          ],
        }
        : { classId, status: 'active', deletedAt: null, joinedAt: { lte: period.endDate } };
      const rows = await tx.student.findMany({
        where,
        orderBy: [{ user: { fullName: 'asc' } }, { id: 'asc' }],
        select: { id: true, nis: true, user: { select: { fullName: true } } },
      });
      return {
        historical,
        students: rows.map(row => ({ id: row.id, nis: row.nis, name: row.user.fullName })),
      };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

  /** keycloakId → student.id[] (satu atau lebih anak untuk ORANG_TUA) */
  private async resolveChildStudentIds(keycloakId: string): Promise<string[]> {
    const userId = await resolveUserId(this.prisma, keycloakId);
    const children = await this.prisma.student.findMany({
      where: { parentId: userId },
      select: { id: true },
    });
    if (children.length === 0) {
      throw new ForbiddenException('Tidak ada data anak yang terdaftar untuk akun ini');
    }
    return children.map((c) => c.id);
  }

  // ── findAll ─────────────────────────────────────────────────────────────────

  async findAll(query: ListGradesQuery, user: AuthUser) {
    const where: Prisma.GradeWhereInput = {};

    // Query filters yang umum untuk semua role
    if (query.assignmentId) where.assignmentId = query.assignmentId;
    if (query.semester)     where.semester = query.semester;
    if (query.academicYear) where.academicYear = query.academicYear;
    if (query.type)         where.type = query.type as GradeType;

    // Ownership filter — dibangun berdasarkan role
    const assignmentFilter: Prisma.TeachingAssignmentWhereInput = {};
    if (query.classId) assignmentFilter.classId = query.classId;

    const ownsAssignments = isGuruOnly(user) && (!user.roles.includes('WAKA_KURIKULUM') || query.includeArchived);
    const includeHistory = query.includeArchived && (ownsAssignments || user.roles.includes('SUPER_ADMIN'));
    if (!includeHistory) where.archivedAt = null;
    if (ownsAssignments) {
      // GURU: hanya nilai dari assignment yang dipegang sendiri
      const myTeacherId = await resolveTeacherId(this.prisma, user.keycloakId);
      assignmentFilter.teacherId = myTeacherId;
      where.assignment = assignmentFilter;
      if (query.studentId) where.studentId = query.studentId;
    } else if (isSiswaOnly(user)) {
      // SISWA: hanya nilai sendiri (query.studentId diabaikan)
      where.studentId = await resolveSiswaId(this.prisma, user.keycloakId);
    } else if (isOrangTuaOnly(user)) {
      // ORANG_TUA: hanya nilai anak (query.studentId diabaikan)
      const childIds = await this.resolveChildStudentIds(user.keycloakId);
      where.studentId = { in: childIds };
    } else {
      // ELEVATED (SA/KS/TU): filter opsional dari query
      if (query.studentId) where.studentId = query.studentId;
      if (Object.keys(assignmentFilter).length > 0) where.assignment = assignmentFilter;
    }

    const skip = (query.page - 1) * query.limit;
    const [data, total] = await Promise.all([
      this.prisma.grade.findMany({
        where,
        skip,
        take: query.limit,
        select: { ...GRADE_SELECT, examMakeupParticipants: {
          where: {
            schedule: { session: { status: 'completed' } },
            makeupGradeSnapshot: { not: Prisma.DbNull },
            ...((ownsAssignments || includeHistory) ? {} : { studentId: { in: [] } }),
          },
          orderBy: [{ schedule: { session: { completedAt: 'desc' } } }, { sessionId: 'asc' }],
          select: { makeupGradeSnapshot: true, schedule: { select: { session: { select: { title: true, completedAt: true } } } } },
          ...(includeHistory ? {} : { take: 1 }),
        }, remedialParticipants: {
          where: includeHistory ? {} : { id: { in: [] } },
          orderBy: [{ assignedAt: 'asc' }, { id: 'asc' }],
          select: { id: true, assignedAt: true, finalizedAt: true, rawScore: true, effectiveScore: true, status: true,
            session: { select: { title: true } } },
        } },
        orderBy: [{ academicYear: 'desc' }, { createdAt: 'desc' }, { id: 'asc' }],
      }),
      this.prisma.grade.count({ where }),
    ]);

    return { data: data.map(({ examMakeupParticipants, remedialParticipants, requestId: _requestId, ...grade }) => {
      const saved = examMakeupParticipants?.[0];
      const history = saved ? parseMakeupGradeSnapshot(saved.makeupGradeSnapshot) : null;
      const detail = includeHistory ? { ...grade, gradeHistory: [
        ...(remedialParticipants ?? []).map(row => ({
          title: row.session.title, at: row.finalizedAt ?? row.assignedAt, raw: row.rawScore,
          effective: row.effectiveScore, status: row.status,
        })),
        ...(examMakeupParticipants ?? []).flatMap(row => {
          const value = parseMakeupGradeSnapshot(row.makeupGradeSnapshot);
          return value?.applied ? [{ title: row.schedule.session.title, at: row.schedule.session.completedAt,
            raw: value.applied.rawScore, effective: value.applied.finalScore, status: 'finalized' }] : [];
        }),
      ] } : grade;
      return history?.applied ? { ...detail, examImprovement: {
        original: history.originalScore, raw: history.applied.rawScore, threshold: history.kktp,
        officialAtFinalization: history.applied.finalScore,
      } } : detail;
    }), total, page: query.page, limit: query.limit };
  }

  // ── create ──────────────────────────────────────────────────────────────────

  async create(dto: CreateGradeDto, user: AuthUser) {
    // 1. Resolve userId untuk submittedBy
    const userId = await resolveUserId(this.prisma, user.keycloakId);

    // 2. Pastikan guru punya profil teacher dan assignment-nya milik dia
    const myTeacherId = await resolveTeacherId(this.prisma, user.keycloakId);
    const assignment = await this.prisma.teachingAssignment.findUnique({
      where: { id: dto.assignmentId },
      select: {
        id: true,
        teacherId: true,
        classId: true,
        academicYear: true,
        class: { select: { isActive: true } },
      },
    });
    if (!assignment) throw new NotFoundException('TeachingAssignment tidak ditemukan');
    if (assignment.teacherId !== myTeacherId) {
      throw new ForbiddenException('Guru hanya bisa input nilai untuk assignment sendiri');
    }
    const activePeriod = await this.academicPeriod.getActivePeriod(this.prisma);
    const fallbackYear = activePeriod
      ? null
      : await this.prisma.academicYear.findFirst({
          where: { isActive: true },
          select: { code: true },
        });
    if (!activePeriod && !fallbackYear) throw new ConflictException('Tidak ada tahun ajaran aktif');
    const activeYear = activePeriod
      ? { code: activePeriod.academicYear, semester: activePeriod.semester }
      : { code: fallbackYear!.code, semester: dto.semester };
    if (assignment.academicYear !== activeYear.code || !assignment.class.isActive) {
      throw new BadRequestException('Nilai hanya dapat diinput untuk penugasan tahun ajaran aktif');
    }
    if (dto.semester !== activeYear.semester) {
      throw new BadRequestException('Nilai hanya dapat diinput untuk semester aktif');
    }

    // 3. Pastikan siswa terdaftar
    const student = await this.prisma.student.findUnique({
      where: { id: dto.studentId },
      select: { id: true, classId: true, status: true, deletedAt: true },
    });
    if (!student) throw new NotFoundException('Siswa tidak ditemukan');
    if (student.deletedAt || student.status !== 'active') {
      throw new BadRequestException('Nilai hanya dapat diinput untuk siswa aktif');
    }
    if (student.classId !== assignment.classId) {
      throw new BadRequestException('Siswa tidak terdaftar pada kelas penugasan ini');
    }

    const createGrade = async (db: PrismaService | Prisma.TransactionClient) => {
      // Pertahankan kontrak klien lama yang belum mengirim identitas hasil.
      if (!dto.requestId && (dto.type === 'uts' || dto.type === 'uas')) {
        const existing = await db.grade.findFirst({
          where: {
            studentId:    dto.studentId,
            assignmentId: dto.assignmentId,
            semester:     dto.semester,
            type:         dto.type as GradeType,
            archivedAt: null,
          },
          select: { id: true },
        });
        if (existing) {
          throw new ConflictException(
            `Nilai ${dto.type.toUpperCase()} untuk siswa ini sudah ada di semester ${dto.semester}`,
          );
        }
      }
      // UH/praktik/sikap: boleh banyak, tidak ada guard dobel

      // 5. Simpan
      return db.grade.create({
        data: {
          studentId:    dto.studentId,
          assignmentId: dto.assignmentId,
          semester:     dto.semester,
          academicYear: assignment.academicYear,
          score:        dto.score,
          type:         dto.type as GradeType,
          notes:        dto.notes,
          requestId:    dto.requestId,
          submittedBy:  userId,
        },
        select: GRADE_SELECT,
      });
    };

    const { grade, created } = await this.prisma.$transaction(async (tx) => {
      await this.academicPeriod.assertWritablePeriodWithCutoverLock(tx, {
        academicYear: assignment.academicYear,
        semester: dto.semester,
      });
      if (dto.requestId) {
        await tx.$executeRaw(Prisma.sql`
          SELECT pg_advisory_xact_lock(hashtextextended(${'manual-grade:' + dto.requestId}, 0))
        `);
      }
      const existing = dto.requestId ? await tx.grade.findUnique({ where: { requestId: dto.requestId }, select: GRADE_SELECT }) : null;
      if (existing) {
        if (existing.submittedBy !== userId || existing.studentId !== dto.studentId || existing.assignmentId !== dto.assignmentId ||
          existing.type !== dto.type || existing.semester !== dto.semester || !new Prisma.Decimal(dto.score).toDecimalPlaces(2).equals(existing.score) ||
          existing.notes !== (dto.notes ?? null)) throw new ConflictException('Kode simpan sudah dipakai untuk catatan nilai lain.');
        return { grade: existing, created: false };
      }
      return { grade: await createGrade(tx), created: true };
    });

    // Emit grade.submitted — fire-and-forget
    const gradePayload: GradeSubmittedPayload = {
      gradeId:      grade.id,
      studentId:    grade.studentId,
      subject:      grade.assignment.subject,
      score:        grade.score.toString(),
      type:         grade.type,
      semester:     grade.semester,
      academicYear: grade.academicYear,
    };
    if (created) this.eventEmitter.emit(EVENTS.GRADE_SUBMITTED, gradePayload);

    return grade;
  }

  async archive(id: string, version: string, reason: string, user: AuthUser, permissions: PermissionsService) {
    return this.prisma.$transaction(async tx => {
      const grade = await tx.grade.findUnique({
        where: { id }, select: { id: true, studentId: true, academicYear: true, semester: true, updatedAt: true,
          archivedAt: true, assignment: { select: { id: true, classId: true } } },
      });
      if (!grade) throw new NotFoundException('Catatan nilai tidak ditemukan.');
      await this.academicPeriod.assertWritablePeriodWithCutoverLock(tx, grade);
      await assertFreshMutationAuthority(tx, permissions, user.keycloakId, 'academic.grade.update', ['SUPER_ADMIN', 'GURU']);
      if (!user.roles.includes('SUPER_ADMIN') && !await tx.teachingAssignment.findFirst({
        where: { id: grade.assignment.id, teacher: { ...OPERATIONAL_TEACHER_WHERE,
          user: { ...OPERATIONAL_TEACHER_WHERE.user, keycloakId: user.keycloakId } } }, select: { id: true },
      })) throw new ForbiddenException('Guru hanya dapat mengarsipkan nilai dalam penugasannya.');
      await tx.$executeRaw(Prisma.sql`
        SELECT pg_advisory_xact_lock(hashtextextended(${'report-grade:' + grade.studentId + ':' + grade.assignment.classId + ':' + grade.academicYear + ':' + grade.semester}, 0))
      `);
      const [locked, actor] = await Promise.all([
        tx.reportCard.findFirst({ where: {
          studentId: grade.studentId, classId: grade.assignment.classId, academicYear: grade.academicYear,
          semester: grade.semester, status: { in: ['checked', 'published', 'distributed'] },
        }, select: { id: true } }),
        tx.user.findUniqueOrThrow({ where: { keycloakId: user.keycloakId }, select: { id: true } }),
      ]);
      if (locked) throw new ConflictException('Rapor sudah dikunci. Gunakan alur revisi rapor.');
      const saved = await tx.grade.findUniqueOrThrow({ where: { id }, select: { archivedAt: true } });
      if (saved.archivedAt) return { id, archivedAt: saved.archivedAt };
      const archivedAt = new Date();
      const archived = await tx.grade.updateMany({
        where: { id, archivedAt: null, updatedAt: new Date(version) },
        data: { archivedAt, archivedBy: actor.id, archiveReason: reason },
      });
      if (archived.count !== 1) throw new ConflictException('Nilai berubah. Muat ulang rincian lalu periksa kembali.');
      await tx.auditLog.create({ data: { action: 'grade.archive', actorId: user.keycloakId, actorRoles: user.roles,
        resourceType: 'Grade', resourceId: id, method: 'POST', path: '/grades/:id/archive',
        statusCode: 200, outcome: 'success', metadata: { reason },
      } });
      return { id, archivedAt };
    });
  }

  // ── update ──────────────────────────────────────────────────────────────────

  async update(id: string, dto: UpdateGradeDto, user: AuthUser) {
    const grade = await this.prisma.grade.findUnique({
      where: { id },
      select: { id: true, submittedBy: true, createdAt: true, academicYear: true, semester: true, archivedAt: true },
    });
    if (!grade) throw new NotFoundException('Grade tidak ditemukan');
    if (grade.archivedAt) throw new ConflictException('Nilai ini sudah diarsipkan.');

    // SA: akses penuh, tidak ada batasan waktu
    if (!user.roles.includes('SUPER_ADMIN')) {
      // GURU: cek ownership submittedBy dan jendela 7 hari
      const userId = await resolveUserId(this.prisma, user.keycloakId);

      if (grade.submittedBy !== userId) {
        throw new ForbiddenException('Hanya guru yang menginput nilai ini yang bisa mengeditnya');
      }

      if (Date.now() - grade.createdAt.getTime() > SEVEN_DAYS_MS) {
        throw new ForbiddenException(
          'Nilai tidak bisa diedit setelah 7 hari kalender sejak diinput',
        );
      }
    }

    return this.prisma.$transaction(async (tx) => {
      await this.academicPeriod.assertWritablePeriodWithCutoverLock(tx, {
        academicYear: grade.academicYear,
        semester: grade.semester,
      });
      const current = await tx.grade.findUnique({ where: { id }, select: { archivedAt: true } });
      if (!current || current.archivedAt) throw new ConflictException('Catatan nilai sudah diarsipkan atau tidak tersedia.');
      return tx.grade.update({
        where: { id },
        data: dto,
        select: GRADE_SELECT,
      });
    });
  }
}
