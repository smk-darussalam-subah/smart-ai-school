// =============================================================================
// ReportCardsService — Hub Rapor (referensi KamilEdu Modul 12)
//
// generate(): snapshot nilai (per mapel: count/average/byType) + kehadiran
//   (count per status) untuk SEMUA siswa aktif kelas; siswa yang sudah punya
//   rapor (unique studentId+TA+semester) DILEWATI (idempoten).
// Pipeline: draft → checked → published → distributed; return: checked → draft.
//   Snapshot TIDAK dihitung ulang setelah generate (immutable by design) —
//   regenerate = hapus dulu (belum diekspos; backlog bila dibutuhkan).
// Ownership baca DI QUERY: SISWA → miliknya; ORTU → anaknya; GURU → kelas yang
//   diampunya; SA/KS/TU → semua. Distribusi memancarkan event utk notifikasi WA.
// =============================================================================

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { isDeepStrictEqual } from 'node:util';
import { Prisma } from '@prisma/client';
import { jsonObject, reportDescriptions, reportObjectives, reportSubjectScores, type SaveReportDescription } from './report-descriptions';
import { activeCapaianSemester, readTeacherCapaian, readTeacherCapaianDetail, teacherCapaianGrade, teacherCapaianGradeSelect, teacherGradeRevision } from './report-capaian';
import { AuthUser } from '@smk/auth';
import { PrismaService } from '../prisma/prisma.service';
import { PermissionsService } from '../permissions/permissions.service';
import { NotificationService } from '../notification/notification.service';
import {
  resolveGuruClassIds,
  resolveTeacherId,
} from '../common/helpers/role-helpers';
import {
  assertClassInKaprogScope,
  isKaprogScopedReader,
  kaprogClassWhere,
  resolveActiveKaprogMajorScope,
} from '../common/helpers/appointment-scope.helper';
import { averageScores, calculateWeightedFinalScore } from '../common/helpers/grade-final-score.helper';
import { normalizePhoneE164 } from '../common/helpers/phone';
import { PersistedKktpProvenance, resolveKktpThreshold } from '../academic/kktp-resolver';
import { AcademicPeriodService } from '../academic-period/academic-period.service';
import { EVENTS, ReportDistributedPayload } from '../events/events.types';
import { acquireIdentityMutationLock, assertFreshMutationAuthority, USER_IDENTITY_MUTATION_LOCK } from '../common/helpers/identity-mutation-lock';
import { APPOINTMENT_ACTIVATION_LOCK_KEY } from '../appointments/appointments.service';
import { lockReportPermissionSnapshot } from '../permissions/permission-mutation-coordination';
import { readAttendancePeriod, type AttendancePeriod } from '../attendance/attendance-period';
import { readReportJpAnnexes, reportAttendanceForRead, reportAttendanceForList } from './report-jp-annex';
import { REFLECTION_VERSION, reportReflectionGate } from './report-reflection-contract';
import { buildSkillPassports } from './report-skill-passport';
import { assertReportReleaseRoster, lockReportReleaseClass, lockReportReleaseStudent } from './report-release-roster';
import { blockingFinding, inspectReport, reportDocument, reportJpSummary, reportSchoolSelect, REPORT_DOCUMENT_VERSION, type ReportFinding } from './report-readiness';
import {
  GenerateReportsDto,
  ListReportsQueryDto,
  RecoverReportDto,
  TransitionDto,
  UpdateNotesDto,
} from './dto/report-card.dto';

const ELEVATED = ['SUPER_ADMIN', 'KEPALA_SEKOLAH', 'TATA_USAHA', 'WAKA_KURIKULUM'] as const;

const REPORT_SELECT = {
  id: true, studentId: true, classId: true, academicYear: true, semester: true,
  status: true, grades: true, attendance: true, notes: true,
  studentNameSnapshot: true, studentNisSnapshot: true,
  classNameSnapshot: true, homeroomTeacherNameSnapshot: true,
  generatedAt: true, checkedAt: true, checkedBy: true,
  checkedByName: true,
  returnedAt: true, returnedBy: true, returnedByName: true, returnReason: true,
  publishedAt: true, publishedBy: true, publishedByName: true,
  distributedAt: true, distributedBy: true, distributedByName: true,
  updatedAt: true,
  student: { select: { id: true, nis: true, user: { select: { fullName: true } } } },
  class: { select: { id: true, name: true } },
  statusEvents: {
    select: {
      id: true, action: true, fromStatus: true, toStatus: true, actorName: true,
      reason: true, incidentReference: true, createdAt: true,
    },
    orderBy: { createdAt: 'desc' as const },
    take: 20,
  },
} as const;

const READINESS_SELECT = {
  id: true, studentId: true, classId: true, academicYear: true, semester: true, status: true,
  studentNameSnapshot: true, studentNisSnapshot: true, classNameSnapshot: true, homeroomTeacherNameSnapshot: true,
  grades: true, attendance: true, notes: true, generatedAt: true, updatedAt: true,
} as const;

type ReportSnapshotDb = Prisma.TransactionClient;
class RetryReportAuthoritySnapshot extends Error {}

function cocurricularSnapshot(result: { score: Prisma.Decimal; description: string | null; source: string; updatedAt: Date } | undefined) {
  return result ? { score: Number(result.score), description: result.description, source: result.source,
    version: result.updatedAt.toISOString() } : null;
}

// Transisi sah: action → { dari, ke, stempel waktu }
const TRANSITIONS: Record<
  TransitionDto['action'],
  { from: string; to: 'draft' | 'checked' | 'published' | 'distributed' }
> = {
  check:      { from: 'draft',     to: 'checked' },
  return:     { from: 'checked',   to: 'draft' },
  publish:    { from: 'checked',   to: 'published' },
  distribute: { from: 'published', to: 'distributed' },
};

interface SubjectSnapshot {
  subject: string;
  count: number;
  average: number;
  byType: Record<string, number>;
  kktp: number;
  kktpProvenance: PersistedKktpProvenance;
}
const asGradesJson = (grades: SubjectSnapshot[]) => grades as unknown as Prisma.JsonValue;
type ReportGradeSnapshot = { rows: SubjectSnapshot[]; updatedAt: Date | null };

async function readAssignedReportSubjects(db: ReportSnapshotDb, period: { classId: string; academicYear: string }) {
  const assignments = await db.teachingAssignment.findMany({
    where: { classId: period.classId, academicYear: period.academicYear },
    select: { subject: true }, distinct: ['subject'], orderBy: { subject: 'asc' },
  });
  return assignments.map(assignment => assignment.subject);
}

interface ActiveReportPeriod {
  academicYear: string;
  semester: number;
}

export interface DistributionHandoff {
  status: 'queued' | 'pending_recovery';
  intentCount: number;
  queuedCount: number;
}

@Injectable()
export class ReportCardsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly eventEmitter: EventEmitter2,
    private readonly permissions: PermissionsService,
    private readonly notifications: NotificationService,
    private readonly academicPeriod: AcademicPeriodService,
  ) {}

  private async isElevated(user: AuthUser): Promise<boolean> {
    if (user.roles.some((r) => (ELEVATED as readonly string[]).includes(r))) return true;
    if (!user.roles.includes('GURU')) return false;
    const positions = await this.permissions.getActivePositionCodes(user.keycloakId);
    return positions.has('WAKA_KURIKULUM') || positions.has('KEPALA_SEKOLAH');
  }

  /** Klausa ownership baca per role — selalu DI QUERY. */
  private async ownershipWhere(user: AuthUser, elevated: boolean): Promise<Prisma.ReportCardWhereInput> {
    if (isKaprogScopedReader(user)) {
      return { class: kaprogClassWhere(await resolveActiveKaprogMajorScope(this.prisma, user)) };
    }
    if (elevated) return {};

    if (user.roles.includes('GURU')) {
      const classIds = await resolveGuruClassIds(this.prisma, user.keycloakId);
      return { classId: { in: classIds } };
    }
    if (user.roles.includes('SISWA')) {
      return { student: { deletedAt: null,
        user: { keycloakId: user.keycloakId, role: 'SISWA', isActive: true, deletedAt: null } } };
    }
    if (user.roles.includes('ORANG_TUA')) {
      return { student: { deletedAt: null,
        parent: { keycloakId: user.keycloakId, role: 'ORANG_TUA', isActive: true, deletedAt: null } }, status: 'distributed' };
    }
    throw new ForbiddenException('Akses ditolak');
  }

  private async optionalTeacherId(user: AuthUser) {
    const teacher = await this.prisma.teacher.findFirst({
      where: { deletedAt: null, user: { keycloakId: user.keycloakId, isActive: true, deletedAt: null } },
      select: { id: true },
    });
    return teacher?.id ?? null;
  }

  private async draftManagerClassIds(user: AuthUser, elevated: boolean): Promise<Set<string>> {
    if (user.roles.includes('SUPER_ADMIN')) return new Set();
    if (!user.roles.includes('GURU')) return new Set();
    const teacherId = elevated ? await this.optionalTeacherId(user) : await resolveTeacherId(this.prisma, user.keycloakId);
    if (!teacherId) return new Set();
    const classes = await this.prisma.class.findMany({
      where: { teacherId, isActive: true },
      select: { id: true },
    });
    return new Set(classes.map((item) => item.id));
  }

  async listReadableClasses(user: AuthUser) {
    const elevated = await this.isElevated(user);
    let where: Prisma.ClassWhereInput = { isActive: true };
    let teacherId: string | null = null;

    if (isKaprogScopedReader(user)) {
      where = {
        ...where,
        ...kaprogClassWhere(await resolveActiveKaprogMajorScope(this.prisma, user)),
      };
    } else if (!elevated) {
      if (!user.roles.includes('GURU')) throw new ForbiddenException('Akses ditolak');
      const classIds = await resolveGuruClassIds(this.prisma, user.keycloakId);
      teacherId = await resolveTeacherId(this.prisma, user.keycloakId);
      where = { ...where, id: { in: classIds } };
    }
    if (teacherId === null && user.roles.includes('GURU') && !user.roles.includes('SUPER_ADMIN')) {
      teacherId = await this.optionalTeacherId(user);
    }

    const classes = await this.prisma.class.findMany({
      where,
      select: { id: true, name: true, teacherId: true },
      orderBy: { name: 'asc' },
    });
    return {
      data: classes.map((item) => ({
        id: item.id,
        name: item.name,
        canManageDraft: teacherId !== null && item.teacherId === teacherId,
      })),
    };
  }

  async findAll(query: ListReportsQueryDto, user: AuthUser) {
    const elevated = await this.isElevated(user);
    const ownership = await this.ownershipWhere(user, elevated);
    await this.assertReadableClassFilter(query.classId, user, elevated);
    const filters: Prisma.ReportCardWhereInput[] = [];
    if (Object.keys(ownership).length > 0) filters.push(ownership);
    if (query.classId) filters.push({ classId: query.classId });
    if (query.studentId) filters.push({ studentId: query.studentId });
    if (query.academicYear) filters.push({ academicYear: query.academicYear });
    if (query.semester) filters.push({ semester: query.semester });
    if (query.search) {
      filters.push({
        OR: [
          { student: { user: { fullName: { contains: query.search, mode: 'insensitive' } } } },
          { student: { nis: { contains: query.search, mode: 'insensitive' } } },
          { class: { name: { contains: query.search, mode: 'insensitive' } } },
        ],
      });
    }
    const family = user.roles.includes('SISWA') || user.roles.includes('ORANG_TUA');
    if (
      !elevated &&
      (user.roles.includes('SISWA') || user.roles.includes('ORANG_TUA'))
    ) {
      filters.push({ status: 'distributed' },
        reportReflectionGate(user.keycloakId, user.roles.includes('SISWA') ? 'student' : 'parent'));
    } else if (query.status) {
      filters.push({ status: query.status });
    }
    const where: Prisma.ReportCardWhereInput =
      filters.length > 0 ? { AND: filters } : {};

    const skip = (query.page - 1) * query.limit;
    const [data, total, manageableClassIds] = await Promise.all([
      this.prisma.reportCard.findMany({
        where,
        orderBy: [{ class: { name: 'asc' } }, { student: { nis: 'asc' } }],
        skip,
        take: query.limit,
        select: { ...REPORT_SELECT, ...(family ? {} : { publication: { select: {
          approvedAt: true, releaseAt: true, completedAt: true, blockedReason: true,
        } } }) },
      }),
      this.prisma.reportCard.count({ where }),
      this.draftManagerClassIds(user, elevated),
    ]);
    return {
      data: data.map((item) => ({
        ...item,
        ...(family ? { statusEvents: [], returnReason: null } : {}),
        attendance: reportAttendanceForList(item.attendance, item, reportJpSummary(item.attendance, item)),
        canManageDraft: manageableClassIds.has(item.classId),
      })),
      total,
      page: query.page,
      limit: query.limit,
    };
  }

  async exportRoster(scope: GenerateReportsDto, user: AuthUser) {
    return this.prisma.$transaction(async tx => {
      await this.assertTransitionAuthority('distribute', user, tx);
      const group = await tx.class.findFirst({
        where: { id: scope.classId, academicYear: scope.academicYear },
        select: { name: true, students: { where: { deletedAt: null, status: 'active',
          user: { isActive: true, deletedAt: null } }, orderBy: [{ nis: 'asc' }, { id: 'asc' }],
          select: { id: true }, take: 1001 } },
      });
      if (!group) throw new NotFoundException('Rombel tidak tersedia untuk periode ini');
      if (group.students.length === 0 || group.students.length > 1000) {
        throw new ConflictException('Jumlah peserta tidak sesuai untuk ekspor rombel');
      }
      const reports = await tx.reportCard.findMany({
        where: { ...scope, status: 'distributed', studentId: { in: group.students.map(student => student.id) } },
        select: { id: true, studentId: true, updatedAt: true },
      });
      const byStudent = new Map(reports.map(report => [report.studentId, report]));
      const pending = group.students.filter(student => !byStudent.has(student.id));
      if (pending.length) throw new ConflictException(`${pending.length} rapor rombel belum dibagikan`);
      return { className: group.name, reports: group.students.map(student => byStudent.get(student.id)!) };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

  private async assertReadinessAuthority(user: AuthUser, classId: string, db: ReportSnapshotDb) {
    const role = await this.permissions.getAuthoritativePrimaryRole(user.keycloakId, db);
    if (!role || !await this.permissions.hasFreshPermission(user.keycloakId, 'report.read', db)) {
      throw new ForbiddenException('Akses pemeriksaan rapor tidak tersedia.');
    }
    const positions = await this.permissions.getActivePositionCodes(user.keycloakId, undefined, db);
    if ((positions.has('WAKA_KURIKULUM') && await this.permissions.hasFreshPermission(user.keycloakId, 'report.review', db)) ||
        ((role === 'SUPER_ADMIN' || positions.has('KEPALA_SEKOLAH')) && await this.permissions.hasFreshPermission(user.keycloakId, 'report.publish', db))) {
      return;
    }
    if (role === 'GURU' && await this.permissions.hasFreshPermission(user.keycloakId, 'report.wali.manage', db)) {
      const assigned = await db.class.findFirst({
        where: { id: classId, isActive: true, teacher: { deletedAt: null, user: { keycloakId: user.keycloakId, isActive: true, deletedAt: null } } },
        select: { id: true },
      });
      if (assigned) return;
    }
    throw new ForbiddenException('Pemeriksaan hanya tersedia untuk rombel dalam kewenangan Anda.');
  }

  async readiness(dto: GenerateReportsDto, user: AuthUser) {
    const result = await this.reportSnapshotTransaction(async db => {
      await this.assertReadinessAuthority(user, dto.classId, db);
      const period = await this.resolveActiveReportPeriod(db);
      if (period.academicYear !== dto.academicYear || period.semester !== dto.semester) {
        throw new BadRequestException('Pemeriksaan kelas tersedia untuk periode aktif.');
      }
      const classroom = await db.class.findFirst({
        where: { id: dto.classId, academicYear: dto.academicYear, isActive: true },
        select: {
          name: true,
          teacher: { select: { user: { select: { fullName: true } } } },
          students: {
            where: { status: 'active', deletedAt: null, user: { isActive: true, deletedAt: null } },
            select: { id: true, nis: true, nisn: true, nisnRevision: true, joinedAt: true, user: { select: { fullName: true } } },
            orderBy: { nis: 'asc' },
            take: 1001,
          },
        },
      });
      if (!classroom) throw new NotFoundException('Rombel aktif untuk periode tersebut tidak ditemukan.');
      if (classroom.students.length > 1000) throw new ConflictException('Daftar siswa terlalu besar untuk satu pemeriksaan rapor.');
      const ids = classroom.students.map(student => student.id);
      const reports = await db.reportCard.findMany({
        where: { academicYear: dto.academicYear, semester: dto.semester, studentId: { in: ids } },
        select: READINESS_SELECT,
      });
      const byStudent = new Map(reports.map(report => [report.studentId, report]));
      const targets = classroom.students.filter(student => {
        const report = byStudent.get(student.id);
        return report?.classId === dto.classId && report.status !== 'distributed';
      });
      const now = new Date();
      const [grades, annexes, assignedSubjects] = targets.length ? await Promise.all([
        this.buildGradeSnapshots(db, targets.map(student => student.id), dto.classId, dto.academicYear, dto.semester),
        readReportJpAnnexes(db, await readAttendancePeriod(db, dto), dto.classId,
          targets.map(student => ({ id: student.id, joinedAt: student.joinedAt, eligible: true })), now),
        readAssignedReportSubjects(db, dto),
      ]) : [new Map<string, ReportGradeSnapshot>(), new Map<string, Prisma.JsonValue>(), []];
      return {
        className: classroom.name,
        checkedAt: now.toISOString(),
        students: classroom.students.map(student => {
          const report = byStudent.get(student.id);
          const inClass = report?.classId === dto.classId ? report : null;
          let findings: ReportFinding[] = [];
          if (!report) {
            findings = [blockingFinding('DRAFT_MISSING', 'Draf rapor belum disiapkan', 'Belum ada rapor untuk siswa pada semester ini.', 'Wali Kelas', 'Siapkan draf rapor kelas.')];
          } else if (!inClass) {
            findings = [blockingFinding('ROSTER_CHANGED', 'Rapor masih terkait rombel lain', 'Rombel rapor berbeda dengan rombel aktif siswa.', 'Wali Kelas dan Tata Usaha', 'Rekonsiliasi mutasi rombel sebelum menerbitkan.')];
          } else if (report.status !== 'distributed') {
            const snapshot = grades.get(student.id);
            findings = inspectReport(report, {
              grades: asGradesJson(snapshot?.rows ?? []),
              jp: annexes.get(student.id) as Prisma.JsonValue | undefined,
              now,
              assignedSubjects,
              identity: { name: student.user.fullName, nis: student.nis, nisn: student.nisn, nisnRevision: student.nisnRevision, className: classroom.name,
                homeroom: classroom.teacher?.user.fullName ?? null },
            });
            if (snapshot?.updatedAt && snapshot.updatedAt > report.generatedAt &&
                !findings.some(finding => finding.code === 'GRADES_CHANGED')) {
              findings.push(blockingFinding('GRADES_CHANGED', 'Nilai sumber diperbarui', 'Data Gradebook diperbarui setelah draf disiapkan.', 'Wali Kelas', 'Perbarui draf, lalu ulangi pemeriksaan.'));
            }
          }
          return { studentId: student.id, studentName: student.user.fullName,
            status: inClass?.status ?? 'missing', reportId: inClass?.id ?? null, findings };
        }),
      };
    });
    await this.assertReadinessAuthority(user, dto.classId, this.prisma);
    return result;
  }

  /** Generate rapor massal satu kelas — idempoten (yang sudah ada dilewati). */
  async generate(dto: GenerateReportsDto, user?: AuthUser) {
    if (user) await this.assertDraftManager(dto.classId, user);
    return this.reportSnapshotTransaction(async (tx) => {
      const generatedAt = new Date();
      const lockKey = `${dto.classId}:${dto.academicYear}:${dto.semester}`;
      const [lock] = await tx.$queryRaw<Array<{ acquired: boolean }>>(
        Prisma.sql`SELECT pg_try_advisory_xact_lock(hashtext('report-card-generate'), hashtext(${lockKey})) AS acquired`,
      );
      if (!lock?.acquired) {
        await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext('report-card-generate'), hashtext(${lockKey}))`);
        // Waiting may have aged a RepeatableRead snapshot, including permission
        // inserts. Restart the entire attempt; never authorize against that snapshot.
        throw new RetryReportAuthoritySnapshot();
      }
      await this.lockFreshReportDomain(tx, APPOINTMENT_ACTIVATION_LOCK_KEY);
      const activePeriod = await this.resolveActiveReportPeriod(tx);
      if (dto.academicYear !== activePeriod.academicYear || dto.semester !== activePeriod.semester) {
        throw new BadRequestException(
          `Draft rapor hanya dapat disiapkan untuk periode aktif ${activePeriod.academicYear} semester ${activePeriod.semester}`,
        );
      }
      await this.academicPeriod.assertWritablePeriodWithCutoverLock(tx, {
        academicYear: dto.academicYear,
        semester: dto.semester,
      });
      // Same class row as ClassesService.update; a changed row under RR forces
      // a complete retry. Hold it through commit so a winning generate and a
      // later homeroom revocation have a single, deterministic order.
      const classLock = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`SELECT id FROM academic.classes WHERE id = ${dto.classId}::uuid FOR UPDATE SKIP LOCKED`);
      if (!classLock.length) {
        const rows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`SELECT id FROM academic.classes WHERE id = ${dto.classId}::uuid FOR UPDATE`);
        if (!rows.length) throw new NotFoundException('Kelas tidak ditemukan');
        throw new RetryReportAuthoritySnapshot();
      }
      if (user) {
        // Account activation can hold the lifecycle lock before reserving a
        // class seat. Never wait for that lock while this class row is held.
        await this.lockFreshReportDomain(tx, USER_IDENTITY_MUTATION_LOCK, false);
        await lockReportPermissionSnapshot(tx, user.keycloakId, 'report.wali.manage');
        await assertFreshMutationAuthority(tx, this.permissions, user.keycloakId, 'report.wali.manage', ['GURU']);
        const teacher = await tx.teacher.findFirst({
          where: { deletedAt: null, user: { keycloakId: user.keycloakId, role: 'GURU', isActive: true, deletedAt: null } },
          select: { id: true },
        });
        const mandate = teacher && await tx.class.findFirst({
          where: { id: dto.classId, teacherId: teacher.id, isActive: true }, select: { id: true },
        });
        if (!mandate) throw new ForbiddenException('Mandat wali kelas tidak lagi berlaku. Muat ulang halaman.');
      }
      const attendancePeriod = await readAttendancePeriod(tx, dto);
      const kelas = await tx.class.findUnique({
        where: { id: dto.classId },
        select: {
          id: true,
          name: true,
          academicYear: true,
          isActive: true,
          teacher: { select: { id: true, user: { select: { fullName: true } } } },
          students: {
            where: { status: 'active', deletedAt: null },
            select: { id: true, nis: true, nisn: true, nisnRevision: true, joinedAt: true, user: { select: { fullName: true, isActive: true, deletedAt: true } },
              parent: { select: { fullName: true, isActive: true, deletedAt: true } } },
            take: 1001,
          },
        },
      });
      if (!kelas) throw new NotFoundException('Kelas tidak ditemukan');
      if (!kelas.isActive) throw new BadRequestException('Kelas tidak aktif');
      if (kelas.academicYear !== dto.academicYear) {
        throw new BadRequestException('Tahun ajaran rapor harus sama dengan tahun ajaran kelas');
      }
      if (kelas.students.length === 0) {
        throw new BadRequestException('Kelas tidak memiliki siswa aktif');
      }
      if (kelas.students.length > 1000) throw new ConflictException('Daftar siswa terlalu besar untuk satu proses rapor.');

      const school = await tx.schoolProfile.findFirst({ select: reportSchoolSelect });
      const existing = await tx.reportCard.findMany({
        where: {
          academicYear: dto.academicYear,
          semester: dto.semester,
          studentId: { in: kelas.students.map((student) => student.id) },
        },
        select: { id: true, studentId: true, classId: true, status: true, updatedAt: true, attendance: true },
      });
      const existingByStudent = new Map(existing.map((item) => [item.studentId, item]));
      const cocurricular = await tx.reportCocurricularResult.findMany({
        where: { classId: dto.classId, academicYear: dto.academicYear, semester: dto.semester },
        select: { studentId: true, score: true, description: true, source: true, updatedAt: true },
      });
      const cocurricularByStudent = new Map(cocurricular.map(result => [result.studentId, result]));
      const passports = await buildSkillPassports(tx, { classId: dto.classId, academicYear: dto.academicYear, semester: dto.semester },
        kelas.students.map(student => student.id));
      const jpAnnexes = await readReportJpAnnexes(tx, attendancePeriod, dto.classId,
        kelas.students.filter(s => !existingByStudent.has(s.id) || existingByStudent.get(s.id)!.status === 'draft')
          .map(s => ({ id: s.id, joinedAt: s.joinedAt, eligible: s.user.isActive && !s.user.deletedAt })),
      );

      let generated = 0;
      let refreshed = 0;
      let skipped = 0;
      for (const student of kelas.students) {
        const current = existingByStudent.get(student.id);
        if (current && current.status !== 'draft') {
          skipped++;
          continue;
        }
        const [grades, attendance] = await Promise.all([
          this.buildGradeSnapshot(tx, student.id, dto.classId, dto.academicYear, dto.semester),
          this.buildAttendanceSnapshot(tx, student.id, dto.classId, dto.academicYear, dto.semester, attendancePeriod),
        ]);
        const data = {
          studentId: student.id,
          classId: dto.classId,
          academicYear: dto.academicYear,
          semester: dto.semester,
          grades: grades as unknown as Prisma.InputJsonValue,
          attendance: { ...attendance, jp: jpAnnexes.get(student.id)!,
            document: { version: REPORT_DOCUMENT_VERSION, school,
              homeroomTeacherId: kelas.teacher?.id ?? null,
              cocurricular: cocurricularSnapshot(cocurricularByStudent.get(student.id)),
              skillPassport: passports.get(student.id) ?? null,
              nisn: student.nisn ?? null, nisnRevision: student.nisnRevision ?? 0,
              parentName: student.parent?.isActive && !student.parent.deletedAt ? student.parent.fullName : null,
              descriptions: current && current.classId === dto.classId
                ? reportDescriptions(current.attendance).filter(entry => grades.some(grade => grade.subject === entry.subject))
                : [] },
          } as unknown as Prisma.InputJsonValue,
          generatedAt,
          studentNameSnapshot: student.user.fullName,
          studentNisSnapshot: student.nis,
          classNameSnapshot: kelas.name,
          homeroomTeacherNameSnapshot: kelas.teacher?.user.fullName ?? null,
          ...(current ? { updatedAt: new Date(Math.max(Date.now(), current.updatedAt.getTime() + 1)) } : {}),
        };
        if (current) {
          const changed = await tx.reportCard.updateMany({
            where: { id: current.id, status: 'draft', updatedAt: current.updatedAt },
            data,
          });
          if (changed.count === 1) refreshed++;
          else skipped++;
        } else {
          await tx.reportCard.create({ data });
          generated++;
        }
      }

      return { generated, refreshed, skipped, totalStudents: kelas.students.length };
    });
  }

  /** One consistent snapshot; retry only fully rolled-back PostgreSQL conflicts. */
  private async lockFreshReportDomain(tx: Prisma.TransactionClient, key: string, wait = true): Promise<void> {
    const [lock] = await tx.$queryRaw<Array<{ acquired: boolean }>>(
      Prisma.sql`SELECT pg_try_advisory_xact_lock(hashtext(${key})) AS acquired`,
    );
    if (!lock?.acquired) {
      if (!wait) throw new RetryReportAuthoritySnapshot();
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${key}))`);
      throw new RetryReportAuthoritySnapshot();
    }
  }

  private async reportSnapshotTransaction<T>(run: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await this.prisma.$transaction(run, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 20000 });
      } catch (error) {
        if (error instanceof RetryReportAuthoritySnapshot) {
          if (attempt === 2) throw new ConflictException('Kewenangan rapor sedang berubah. Coba siapkan draft kembali.');
          continue;
        }
        if (!(error instanceof Prisma.PrismaClientKnownRequestError)) throw error;
        const target = error.meta?.target;
        const reportCollision = error.code === 'P2002' && error.meta?.modelName === 'ReportCard' && Array.isArray(target) && target.length === 3 && ['student_id', 'academic_year', 'semester'].every(column => target.includes(column));
        const rawSerialization = error.code === 'P2010' && ['40001', '40P01'].includes(String(error.meta?.code));
        if (error.code !== 'P2034' && !rawSerialization && !reportCollision) throw error;
        if (attempt === 2) throw new ConflictException('Data rapor sedang berubah. Coba siapkan draft kembali.');
      }
    }
    throw new ConflictException('Snapshot rapor belum dapat disiapkan.');
  }

  private async buildGradeSnapshot(
    db: ReportSnapshotDb,
    studentId: string,
    classId: string,
    academicYear: string,
    semester: number,
  ): Promise<SubjectSnapshot[]> {
    return (await this.buildGradeSnapshots(db, [studentId], classId, academicYear, semester)).get(studentId)?.rows ?? [];
  }

  private async buildGradeSnapshots(
    db: ReportSnapshotDb, studentIds: string[], classId: string, academicYear: string, semester: number,
  ) {
    const grades = await db.grade.findMany({
      where: { archivedAt: null, studentId: studentIds.length === 1 ? studentIds[0] : { in: studentIds }, academicYear, semester, assignment: { classId } },
      select: { studentId: true, score: true, type: true, updatedAt: true, assignment: { select: { subject: true } } },
    });
    type SubjectGroup = { count: number; byType: Map<string, number[]> };
    const byStudent = new Map<string, Map<string, SubjectGroup>>();
    const lastUpdates = new Map<string, Date>();
    for (const g of grades) {
      const subject = g.assignment.subject;
      const studentId = g.studentId;
      const lastUpdate = lastUpdates.get(studentId);
      if (!lastUpdate || g.updatedAt > lastUpdate) lastUpdates.set(studentId, g.updatedAt);
      const bySubject = byStudent.get(studentId) ?? new Map<string, SubjectGroup>();
      byStudent.set(studentId, bySubject);
      const entry =
        bySubject.get(subject) ??
        { count: 0, byType: new Map<string, number[]>() };
      const score = Number(g.score);
      entry.count++;
      const typeArr = entry.byType.get(g.type) ?? [];
      typeArr.push(score);
      entry.byType.set(g.type, typeArr);
      bySubject.set(subject, entry);
    }

    const thresholds = new Map<string, Awaited<ReturnType<typeof resolveKktpThreshold>>>();
    const snapshots = new Map<string, ReportGradeSnapshot>();
    for (const [studentId, subjects] of byStudent) {
      const rows: SubjectSnapshot[] = [];
      for (const [subject, entry] of [...subjects].sort(([a], [b]) => a.localeCompare(b))) {
        const kktp = thresholds.get(subject) ?? await resolveKktpThreshold(db, { subject, academicYear, semester });
        if (kktp.value === null || kktp.provenance === 'unconfigured') {
          throw new BadRequestException(`KKTP untuk ${subject} belum terkonfigurasi`);
        }
        thresholds.set(subject, kktp);
        rows.push({
        subject,
        count: entry.count,
        average: calculateWeightedFinalScore(entry.byType),
        byType: Object.fromEntries([...entry.byType.entries()].map(([type, scores]) => [type, averageScores(scores)])),
        kktp: kktp.value,
        kktpProvenance: kktp.provenance,
        });
      }
      snapshots.set(studentId, { rows, updatedAt: lastUpdates.get(studentId) ?? null });
    }
    return snapshots;
  }

  private async buildAttendanceSnapshot(
    db: ReportSnapshotDb,
    studentId: string,
    classId: string,
    academicYear: string,
    semester: number,
    resolvedPeriod?: AttendancePeriod,
  ): Promise<Record<string, number>> {
    const period = resolvedPeriod ?? await readAttendancePeriod(db, { academicYear, semester });
    const grouped = await db.attendance.groupBy({
      by: ['status'],
      where: { studentId, classId, date: { gte: period.startDate, lte: period.endDate } },
      _count: { _all: true },
    });
    const result: Record<string, number> = { hadir: 0, izin: 0, sakit: 0, alpha: 0 };
    for (const g of grouped) result[g.status] = g._count._all;
    return result;
  }

  /** Transisi status sesuai pipeline; aksi tidak sah → 409 dengan pesan jelas. */
  private async lockReportSnapshot(
    db: Prisma.TransactionClient | PrismaService,
    input: { studentId: string; classId: string; academicYear: string; semester: number },
  ): Promise<void> {
    const raw = db as { $executeRaw?: unknown };
    if (typeof raw.$executeRaw !== 'function') return;
    await db.$executeRaw(Prisma.sql`
      SELECT pg_advisory_xact_lock(hashtextextended(${`report-grade:${input.studentId}:${input.classId}:${input.academicYear}:${input.semester}`}, 0))
    `);
  }

  async transition(id: string, dto: TransitionDto, user: AuthUser, scheduled = false) {
    await this.assertTransitionAuthority(dto.action, user);
    const actor = await this.prisma.user.findUnique({
      where: { keycloakId: user.keycloakId },
      select: { fullName: true },
    });
    const actorName = actor?.fullName ?? user.username;
    const existing = await this.prisma.reportCard.findUnique({
      where: { id },
      select: {
        id: true,
        status: true,
        studentId: true,
        classId: true,
        academicYear: true,
        semester: true,
        generatedAt: true,
      },
    });
    if (!existing) throw new NotFoundException('Rapor tidak ditemukan');

    const t = TRANSITIONS[dto.action];
    if (existing.status !== t.from) {
      throw new ConflictException(
        `Aksi '${dto.action}' butuh status '${t.from}' (sekarang '${existing.status}')`,
      );
    }
    const updateData: Prisma.ReportCardUpdateManyMutationInput = {
        status: t.to,
        ...(dto.action === 'check' ? {
          checkedAt: new Date(),
          checkedBy: user.keycloakId,
          checkedByName: actorName,
          returnedAt: null,
          returnedBy: null,
          returnedByName: null,
          returnReason: null,
        } : {}),
        ...(dto.action === 'return' ? {
          checkedAt: null,
          checkedBy: null,
          checkedByName: null,
          returnedAt: new Date(),
          returnedBy: user.keycloakId,
          returnedByName: actorName,
          returnReason: dto.reason,
        } : {}),
        ...(dto.action === 'publish' ? {
          publishedAt: new Date(),
          publishedBy: user.keycloakId,
          publishedByName: actorName,
        } : {}),
        ...(dto.action === 'distribute' ? {
          distributedAt: new Date(),
          distributedBy: user.keycloakId,
          distributedByName: actorName,
        } : {}),
    };
    const txResult = await this.prisma.$transaction(async (tx) => {
      await this.academicPeriod.assertWritablePeriodWithCutoverLock(tx, {
        academicYear: existing.academicYear,
        semester: existing.semester,
      });
      const releasesReport = dto.action === 'publish' || dto.action === 'distribute';
      if (releasesReport) await lockReportReleaseClass(tx, existing.classId);
      await this.lockReportSnapshot(tx, existing);
      await this.assertTransitionAuthority(dto.action, user, tx);
      const current = await tx.reportCard.findUnique({
        where: { id },
        select: READINESS_SELECT,
      });
      if (!current) throw new NotFoundException('Rapor tidak ditemukan');
      if (current.status !== t.from) {
        throw new ConflictException(
          `Aksi '${dto.action}' butuh status '${t.from}' (sekarang '${current.status}')`,
        );
      }
      if (dto.expectedUpdatedAt && current.updatedAt.getTime() !== dto.expectedUpdatedAt.getTime()) {
        throw new ConflictException('Versi rapor berubah. Buka ulang rincian dan periksa data terbaru.');
      }
      if (releasesReport) {
        if (current.classId !== existing.classId) throw new ConflictException('Rombel rapor berubah. Periksa kembali versi rapor.');
        await assertReportReleaseRoster(tx, current);
        const period = { academicYear: current.academicYear, semester: current.semester };
        await tx.$queryRaw`SELECT semester FROM academic.report_semester_policies
          WHERE academic_year = ${period.academicYear} AND semester = ${period.semester} FOR SHARE`;
        const policy = await tx.reportSemesterPolicy.findUnique({ where: { academicYear_semester: period } });
        if (policy?.publishAt || scheduled) {
          const approval = await tx.reportPublication.findUnique({ where: { reportId: id } });
          if (!scheduled || !policy?.publishAt || !approval || approval.blockedAt || approval.completedAt ||
              approval.policyRevision !== policy.revision || approval.releaseAt > new Date() ||
              approval.expectedVersion.getTime() !== current.updatedAt.getTime()) {
            throw new ConflictException('Jadwal atau versi persetujuan rapor tidak berlaku.');
          }
          const planner = await tx.user.findFirst({
            where: { id: policy.updatedBy, isActive: true, deletedAt: null }, select: { keycloakId: true },
          });
          if (!planner || !(await this.permissions.getActivePositionCodes(planner.keycloakId, undefined, tx)).has('WAKA_KURIKULUM') ||
              !await this.permissions.hasFreshPermission(planner.keycloakId, 'report.review', tx)) {
            throw new ForbiddenException('Mandat penyusun jadwal sudah tidak berlaku.');
          }
        }
        if (dto.action === 'publish' && policy?.signingPlace) {
          const attendance = jsonObject(current.attendance);
          const document = jsonObject(attendance?.document);
          if (attendance && document) updateData.attendance = {
            ...attendance, document: { ...document, signingPlace: policy.signingPlace },
          } as Prisma.InputJsonValue;
        }
        if (dto.action === 'distribute') {
          updateData.reflectionVersion = policy?.reflectionVersion === REFLECTION_VERSION ? REFLECTION_VERSION : null;
        }
      }
      const isNewDistribution = dto.action === 'distribute' && reportDocument(current.attendance) !== null;
      if (dto.action === 'check' || dto.action === 'publish' || isNewDistribution) {
        this.assertKktpSnapshotReady(current.grades);
        const staleGrade = await tx.grade.findFirst({
          where: {
            studentId: current.studentId,
            academicYear: current.academicYear,
            semester: current.semester,
            updatedAt: { gt: current.generatedAt },
            assignment: { classId: current.classId },
          },
          select: { id: true },
        });
        if (staleGrade) {
          throw new ConflictException('Rapor tertinggal dari nilai terbaru. Kembalikan ke draf bila perlu, lalu perbarui dan periksa kembali.');
        }
        if (releasesReport) await lockReportReleaseStudent(tx, current.studentId);
        else await tx.$queryRaw(Prisma.sql`SELECT id FROM student.students WHERE id = ${current.studentId}::uuid FOR SHARE`);
        const student = await tx.student.findFirst({
          where: { id: current.studentId, status: 'active', deletedAt: null, classId: current.classId,
            user: { isActive: true, deletedAt: null } },
          select: { id: true, nis: true, nisn: true, nisnRevision: true, joinedAt: true, user: { select: { fullName: true } },
            class: { select: { name: true, isActive: true, teacher: { select: { id: true, user: { select: { fullName: true } } } } } } },
        });
        if (!student?.class?.isActive) {
          throw new ConflictException('Identitas atau penempatan rombel berubah. Rekonsiliasi data lalu perbarui draf.');
        }
        const homeroomId = jsonObject(jsonObject(current.attendance)?.document)?.homeroomTeacherId;
        if (typeof homeroomId === 'string' && homeroomId !== student.class.teacher?.id) {
          throw new ConflictException('Penugasan Wali Kelas berubah. Perbarui draf lalu ulangi pemeriksaan.');
        }
        const now = new Date();
        const source = await tx.reportCocurricularResult.findUnique({
          where: { studentId_classId_academicYear_semester: {
            studentId: current.studentId, classId: current.classId,
            academicYear: current.academicYear, semester: current.semester,
          } },
        });
        const frozen = jsonObject(jsonObject(current.attendance)?.document)?.cocurricular;
        const live = cocurricularSnapshot(source ?? undefined);
        const snap = jsonObject(frozen);
        if ((live !== null || frozen != null) && (!live || !snap || snap.version !== live.version ||
            snap.score !== live.score || snap.description !== live.description || snap.source !== live.source)) {
          throw new ConflictException('Penilaian Kokurikuler berubah. Perbarui draf dan periksa rapor kembali.');
        }
        const frozenPassport = jsonObject(jsonObject(current.attendance)?.document)?.skillPassport;
        const livePassport = (await buildSkillPassports(tx, {
          classId: current.classId, academicYear: current.academicYear, semester: current.semester,
        }, [current.studentId])).get(current.studentId);
        if (!isDeepStrictEqual(frozenPassport ?? null, livePassport ?? null)) {
          throw new ConflictException('Bukti Paspor Keahlian berubah. Perbarui draf dan periksa rapor kembali.');
        }
        const [grades, annexes, assignedSubjects] = await Promise.all([
          this.buildGradeSnapshot(tx, current.studentId, current.classId, current.academicYear, current.semester),
          readReportJpAnnexes(tx, await readAttendancePeriod(tx, current), current.classId,
            [{ id: student.id, joinedAt: student.joinedAt, eligible: true }], now),
          readAssignedReportSubjects(tx, current),
        ]);
        const findings = inspectReport(current, {
          grades: asGradesJson(grades), jp: annexes.get(student.id) as Prisma.JsonValue, now, assignedSubjects,
          identity: { name: student.user.fullName, nis: student.nis, nisn: student.nisn, nisnRevision: student.nisnRevision, className: student.class.name,
            homeroom: student.class.teacher?.user.fullName ?? null },
        });
        const blockers = findings.filter(finding => finding.severity === 'block');
        if (blockers.length) {
          throw new ConflictException(blockers.map(finding => `${finding.title}. ${finding.action}`).join(' '));
        }
        if (dto.action === 'check' && findings.some(finding => finding.severity === 'warning') && !dto.acknowledgeWarnings) {
          throw new ConflictException('Tinjau catatan pemeriksaan sebelum menandai rapor diperiksa.');
        }
      }
      await this.assertTransitionAuthority(dto.action, user, tx);
      const changed = await tx.reportCard.updateMany({
        where: { id, status: current.status, updatedAt: current.updatedAt },
        data: updateData,
      });
      if (changed.count !== 1) {
        throw new ConflictException('Status rapor berubah. Muat ulang data sebelum mengambil keputusan.');
      }
      await tx.reportCardStatusEvent.create({
        data: {
          reportCardId: id,
          action: dto.action,
          fromStatus: current.status,
          toStatus: t.to,
          actorId: user.keycloakId,
          actorName,
          reason: dto.action === 'check' && dto.acknowledgeWarnings ? 'Catatan pemeriksaan telah ditinjau.' : dto.reason ?? null,
        },
      });
      const result = await tx.reportCard.findUnique({ where: { id }, select: REPORT_SELECT });
      if (!result) throw new NotFoundException('Rapor tidak ditemukan setelah transisi');
      if (scheduled) {
        await tx.reportPublication.update({
          where: { reportId: id },
          data: { expectedVersion: result.updatedAt, ...(dto.action === 'distribute' ? { completedAt: new Date() } : {}) },
        });
      }
      const notificationLogIds = dto.action === 'distribute'
        ? await this.createReportDistributionIntents(tx, {
            reportCardId: current.id,
            studentId: current.studentId,
            academicYear: current.academicYear,
            semester: current.semester,
          })
        : [];
      return { report: result, notificationLogIds };
    });
    const updated = txResult.report;

    if (dto.action === 'distribute') {
      const intentCount = txResult.notificationLogIds.length;
      let handoff: DistributionHandoff = {
        status: intentCount === 0 ? 'queued' : 'pending_recovery',
        intentCount,
        queuedCount: 0,
      };
      try {
        const queued = await this.notifications.enqueueCommittedPendingLogs(txResult.notificationLogIds);
        const queuedCount = Math.max(0, Math.min(queued.queuedCount, intentCount));
        handoff = {
          status: queued.queuedCount === intentCount ? 'queued' : 'pending_recovery',
          intentCount,
          queuedCount,
        };
      } catch {
        handoff.status = 'pending_recovery';
      }
      this.eventEmitter.emit(EVENTS.REPORT_DISTRIBUTED, {
        reportCardId: updated.id,
        studentId: existing.studentId,
        academicYear: existing.academicYear,
        semester: existing.semester,
      } satisfies ReportDistributedPayload);
      return { ...updated, notificationHandoff: handoff };
    }
    return updated;
  }

  private async assertTransitionAuthority(action: TransitionDto['action'], user: AuthUser, db?: ReportSnapshotDb): Promise<void> {
    const requiredPermission = action === 'check' || action === 'return'
      ? 'report.review'
      : action === 'publish'
        ? 'report.publish'
        : 'report.distribute';
    const allowedPermission = db
      ? await this.permissions.hasFreshPermission(user.keycloakId, requiredPermission, db)
      : await this.permissions.hasPermission(user.keycloakId, user.roles, requiredPermission);
    if (!allowedPermission) {
      throw new ForbiddenException(`Permission '${requiredPermission}' diperlukan untuk aksi ini`);
    }

    const primary = db ? await this.permissions.getAuthoritativePrimaryRole(user.keycloakId, db) : undefined;
    if (db && !primary) throw new ForbiddenException('Akun tidak lagi aktif.');
    const isSuperAdmin = db ? primary === 'SUPER_ADMIN' : user.roles.includes('SUPER_ADMIN');
    if (isSuperAdmin) {
      if (action === 'publish' || action === 'distribute') return;
      throw new ForbiddenException('Pemeriksaan dan pengembalian rapor hanya untuk Waka Kurikulum');
    }

    const activePositions = await this.permissions.getActivePositionCodes(user.keycloakId, undefined, db);
    const isCurriculumDeputy = activePositions.has('WAKA_KURIKULUM');
    const isPrincipal = activePositions.has('KEPALA_SEKOLAH');
    const isAdministration = db ? primary === 'TATA_USAHA' : user.roles.includes('TATA_USAHA');
    const allowed = action === 'check' || action === 'return'
      ? isCurriculumDeputy
      : action === 'publish'
        ? isPrincipal
        : isPrincipal || isAdministration;
    if (!allowed) {
      throw new ForbiddenException(`Aktor tidak berwenang menjalankan aksi '${action}' pada rapor`);
    }
  }

  /** Administrative recovery is isolated from the pedagogical workflow. */
  async recover(id: string, dto: RecoverReportDto, user: AuthUser) {
    if (!user.roles.includes('SUPER_ADMIN')) {
      throw new ForbiddenException('Pemulihan rapor hanya untuk Super Admin');
    }
    const actor = await this.prisma.user.findUnique({
      where: { keycloakId: user.keycloakId },
      select: { fullName: true },
    });
    const actorName = actor?.fullName ?? user.username;
    const existing = await this.prisma.reportCard.findUnique({
      where: { id },
      select: { id: true, status: true, academicYear: true, semester: true },
    });
    if (!existing) throw new NotFoundException('Rapor tidak ditemukan');
    if (existing.status === 'draft') {
      throw new ConflictException('Rapor sudah berstatus draft dan tidak memerlukan pemulihan');
    }

    return this.prisma.$transaction(async (tx) => {
      await this.academicPeriod.assertWritablePeriodWithCutoverLock(tx, {
        academicYear: existing.academicYear,
        semester: existing.semester,
      });
      const changed = await tx.reportCard.updateMany({
        where: { id, status: existing.status },
        data: {
          status: 'draft',
          checkedAt: null,
          checkedBy: null,
          checkedByName: null,
          returnedAt: null,
          returnedBy: null,
          returnedByName: null,
          returnReason: null,
          publishedAt: null,
          publishedBy: null,
          publishedByName: null,
          distributedAt: null,
          distributedBy: null,
          distributedByName: null,
        },
      });
      if (changed.count !== 1) {
        throw new ConflictException('Status rapor berubah. Muat ulang sebelum melakukan pemulihan.');
      }
      await tx.reportCardStatusEvent.create({
        data: {
          reportCardId: id,
          action: 'recover',
          fromStatus: existing.status,
          toStatus: 'draft',
          actorId: user.keycloakId,
          actorName,
          reason: dto.reason,
          incidentReference: dto.incidentReference,
        },
      });
      const recovered = await tx.reportCard.findUnique({ where: { id }, select: REPORT_SELECT });
      if (!recovered) throw new NotFoundException('Rapor tidak ditemukan setelah pemulihan');
      return recovered;
    });
  }

  private async capaianTeacher(db: Prisma.TransactionClient, user: AuthUser) {
    const teacher = await db.teacher.findFirst({
      where: { deletedAt: null, user: { keycloakId: user.keycloakId, role: 'GURU', isActive: true, deletedAt: null } },
      select: { id: true },
    });
    if (!teacher) throw new ForbiddenException('Profil Guru Mapel tidak tersedia.');
    return teacher.id;
  }

  private async reportDescriptionScope(db: Prisma.TransactionClient, id: string, user: AuthUser) {
    const report = await db.reportCard.findUnique({ where: { id }, select: {
      id: true, status: true, updatedAt: true, academicYear: true, semester: true, classId: true, studentId: true,
      grades: true, attendance: true, studentNameSnapshot: true, classNameSnapshot: true,
      class: { select: { name: true, isActive: true } },
      student: { select: { classId: true, status: true, deletedAt: true,
        user: { select: { fullName: true, isActive: true, deletedAt: true } } } },
    } });
    if (!report || report.student.deletedAt) throw new NotFoundException('Rapor tidak ditemukan');
    const [teacherId, current] = await Promise.all([this.capaianTeacher(db, user), activeCapaianSemester(db, report)]);
    if (current && (!report.class.isActive || report.student.classId !== report.classId ||
      report.student.status !== 'active' || !report.student.user.isActive || report.student.user.deletedAt)) {
      throw new ForbiddenException('Rapor berada di luar penempatan aktif siswa.');
    }
    const scores = reportSubjectScores(report.grades);
    const assignments = await db.teachingAssignment.findMany({
      where: { teacherId, classId: report.classId, academicYear: report.academicYear },
      select: { id: true, subject: true },
      orderBy: { subject: 'asc' },
    });
    return { report, teacherId, current, eligible: assignments.filter(assignment => scores.has(assignment.subject)), scores };
  }

  private descriptionModuleScope(report: { classId: string; academicYear: string; semester: number }, teacherId: string) {
    return { classId: report.classId, academicYear: report.academicYear, semester: report.semester,
      teacherId, status: 'approved' as const, archivedAt: null };
  }

  async teacherCapaian(scope: { academicYear: string; semester: number; classId?: string }, user: AuthUser) {
    return this.prisma.$transaction(async tx => {
      const [teacherId, canReadReport] = await Promise.all([
        this.capaianTeacher(tx, user),
        this.permissions.hasFreshPermission(user.keycloakId, 'report.read', tx),
      ]);
      return { canReadReport, groups: await readTeacherCapaian(tx, teacherId, scope, canReadReport) };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

  async teacherCapaianDetail(scope: { academicYear: string; semester: number; assignmentId: string; studentId: string }, user: AuthUser) {
    return this.prisma.$transaction(async tx => {
      const teacherId = await this.capaianTeacher(tx, user);
      return readTeacherCapaianDetail(tx, teacherId, scope);
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

  async teacherCapaianPreview(id: string, version: string, user: AuthUser) {
    return this.prisma.$transaction(async tx => {
      const { report, eligible, scores } = await this.reportDescriptionScope(tx, id, user);
      if (!eligible.length) throw new ForbiddenException('Tidak ada penugasan Guru Mapel pada rapor ini.');
      if (report.updatedAt.toISOString() !== version) throw new ConflictException('Versi rapor berubah. Buka kembali pratinjau.');
      const descriptions = new Map(reportDescriptions(report.attendance).map(entry => [entry.subject, entry.text]));
      return {
        version,
        studentName: report.studentNameSnapshot ?? report.student.user.fullName,
        className: report.classNameSnapshot ?? report.class.name,
        academicYear: report.academicYear,
        semester: report.semester,
        status: report.status,
        school: reportDocument(report.attendance)?.school ?? null,
        subjects: eligible.map(({ subject }) => ({ subject, score: scores.get(subject)!, description: descriptions.get(subject) ?? null })),
      };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

  async descriptionOptions(id: string, user: AuthUser, withGradebook = false) {
    return this.prisma.$transaction(async tx => this.readDescriptionOptions(tx, id, user, withGradebook),
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

  private async readDescriptionOptions(tx: Prisma.TransactionClient, id: string, user: AuthUser, withGradebook: boolean) {
    const { report, teacherId, current, eligible, scores } = await this.reportDescriptionScope(tx, id, user);
    if (!eligible.length) throw new ForbiddenException('Tidak ada penugasan Guru Mapel pada rapor ini.');
    if (report.status !== 'draft' || !current) {
      throw new ConflictException('Deskripsi hanya dapat diubah pada draf rapor rombel aktif.');
    }
    if (withGradebook && !await this.permissions.hasFreshPermission(user.keycloakId, 'academic.grade.read', tx)) {
      throw new ForbiddenException('Akses nilai Guru Mapel tidak tersedia.');
    }
    const [modules, grades] = await Promise.all([tx.rpp.findMany({
      where: { ...this.descriptionModuleScope(report, teacherId), subject: { in: eligible.map(item => item.subject) } },
      select: { id: true, title: true, subject: true, body: true, updatedAt: true },
      orderBy: [{ title: 'asc' }, { id: 'asc' }],
    }), withGradebook ? tx.grade.findMany({
      where: { archivedAt: null, studentId: report.studentId, academicYear: report.academicYear, semester: report.semester,
        assignmentId: { in: eligible.map(item => item.id) } },
      select: teacherCapaianGradeSelect,
    }) : []]);
    const entries = reportDescriptions(report.attendance);
    return {
      updatedAt: report.updatedAt.toISOString(),
      subjects: eligible.map(({ id: assignmentId, subject }) => {
        const records = grades.filter(grade => grade.assignmentId === assignmentId);
        return {
          subject, score: scores.get(subject)!,
          saved: entries.find(entry => entry.subject === subject) ?? null,
          gradebook: withGradebook ? { ...teacherCapaianGrade(records), revision: teacherGradeRevision(records) } : null,
          options: modules.filter(module => module.subject === subject).flatMap(module =>
            reportObjectives(module.body).map(objective => ({
              ...objective, title: module.title, moduleId: module.id, version: module.updatedAt.toISOString(),
            }))),
        };
      }),
    };
  }

  async saveDescription(id: string, dto: SaveReportDescription, user: AuthUser) {
    return this.prisma.$transaction(async tx => {
      const initial = await tx.reportCard.findUnique({
        where: { id }, select: { academicYear: true, semester: true },
      });
      if (!initial) throw new NotFoundException('Rapor tidak ditemukan');
      await this.academicPeriod.assertWritablePeriodWithCutoverLock(tx, initial);
      await acquireIdentityMutationLock(tx);
      await lockReportPermissionSnapshot(tx, user.keycloakId, 'report.read');
      await assertFreshMutationAuthority(tx, this.permissions, user.keycloakId, 'report.read', ['GURU']);
      const { report, teacherId, current, eligible, scores } = await this.reportDescriptionScope(tx, id, user);
      const assignment = eligible.find(item => item.subject === dto.subject);
      if (!assignment) throw new ForbiddenException('Mapel ini berada di luar penugasan Anda.');
      if (!current || report.status !== 'draft' || report.updatedAt.toISOString() !== dto.expectedUpdatedAt) {
        throw new ConflictException('Draf rapor berubah atau periode tidak aktif. Muat ulang sebelum menyimpan deskripsi.');
      }
      // A concurrent student update takes the student row first, before locking its destination class.
      const placement = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        SELECT s.id FROM student.students s
        JOIN auth.users u ON u.id = s.user_id
        WHERE s.id = ${report.studentId}::uuid AND s.class_id = ${report.classId}::uuid
          AND s.status = 'active' AND s.deleted_at IS NULL AND u.is_active AND u.deleted_at IS NULL
        FOR SHARE OF s, u
      `);
      if (!placement.length) throw new ForbiddenException('Rapor berada di luar penempatan aktif siswa.');
      const mandate = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        SELECT a.id FROM academic.teaching_assignments a
        JOIN academic.classes c ON c.id = a.class_id
        JOIN teacher.teachers t ON t.id = a.teacher_id
        WHERE a.id = ${assignment.id}::uuid AND a.teacher_id = ${teacherId}::uuid AND t.deleted_at IS NULL
          AND c.is_active = true AND a.class_id = ${report.classId}::uuid
          AND a.academic_year = ${report.academicYear} AND a.subject = ${dto.subject}
        FOR SHARE OF a, c, t
      `);
      if (!mandate.length) throw new ForbiddenException('Penugasan Guru Mapel telah berubah.');
      if (dto.expectedGradeRevision) {
        await lockReportPermissionSnapshot(tx, user.keycloakId, 'academic.grade.read');
        await assertFreshMutationAuthority(tx, this.permissions, user.keycloakId, 'academic.grade.read', ['GURU']);
        const grades = await tx.grade.findMany({
          where: { archivedAt: null, studentId: report.studentId, academicYear: report.academicYear, semester: report.semester, assignmentId: assignment.id },
          select: teacherCapaianGradeSelect,
        });
        if (teacherGradeRevision(grades) !== dto.expectedGradeRevision ||
            teacherCapaianGrade(grades).score !== scores.get(dto.subject)) {
          throw new ConflictException('Nilai Gradebook berubah atau berbeda dari draf. Periksa kembali sebelum menyimpan.');
        }
      }
      const sources = dto.sources ?? (dto.source ? [dto.source] : []);
      if (sources.length) {
        const moduleIds = [...new Set(sources.map(source => source.moduleId))].sort();
        await tx.$queryRaw(Prisma.sql`SELECT id FROM academic.rpp WHERE id IN (${Prisma.join(moduleIds.map(moduleId => Prisma.sql`${moduleId}::uuid`))}) ORDER BY id FOR SHARE`);
        const modules = await tx.rpp.findMany({
          where: { ...this.descriptionModuleScope(report, teacherId), id: { in: moduleIds }, subject: dto.subject },
          select: { id: true, body: true, updatedAt: true },
        });
        const versionByModule = new Map(modules.map(module => [module.id, {
          version: module.updatedAt.toISOString(), objectives: reportObjectives(module.body),
        }]));
        if (sources.some(source => {
          const module = versionByModule.get(source.moduleId);
          return !module || module.version !== source.version || !module.objectives.some(objective =>
            objective.kind === (source.kind ?? 'tp') && objective.objectiveIndex === source.objectiveIndex);
        })) {
          throw new ConflictException('Saran Modul Ajar berubah. Pilih kembali sumber yang sah atau tulis deskripsi sendiri.');
        }
      }
      const nextUpdatedAt = new Date(Math.max(Date.now(), report.updatedAt.getTime() + 1));
      const attendance = jsonObject(report.attendance);
      const descriptions = reportDescriptions(report.attendance).filter(entry => entry.subject !== dto.subject);
      descriptions.push({ subject: dto.subject, text: dto.text, ...(dto.reason ? { reason: dto.reason } : {}),
        ...(dto.sources ? { sources } : { source: dto.source ?? null }),
        actorId: user.keycloakId, updatedAt: nextUpdatedAt.toISOString() });
      const changed = await tx.reportCard.updateMany({
        where: { id, status: 'draft', updatedAt: report.updatedAt },
        data: { updatedAt: nextUpdatedAt, attendance: {
          ...attendance, document: { ...jsonObject(attendance.document), descriptions },
        } },
      });
      if (changed.count !== 1) throw new ConflictException('Draf rapor berubah. Muat ulang sebelum menyimpan deskripsi.');
      await tx.auditLog.create({ data: {
        actorId: user.keycloakId, actorRoles: ['GURU'], action: 'report.description.update',
        resourceType: 'report-card', resourceId: id, method: 'PATCH', path: '/report-cards/:id/descriptions',
        statusCode: 200, outcome: 'success', metadata: { subject: dto.subject, sources },
      } });
      return { updatedAt: nextUpdatedAt.toISOString() };
    });
  }

  /** Catatan wali kelas — hanya saat draft (sebelum diperiksa). */
  async updateNotes(id: string, dto: UpdateNotesDto, user?: AuthUser) {
    if (user) this.assertRoutineReportOperator(user);
    const existing = await this.prisma.reportCard.findUnique({
      where: { id },
      select: { id: true, status: true, classId: true, academicYear: true, semester: true },
    });
    if (!existing) throw new NotFoundException('Rapor tidak ditemukan');
    if (user) await this.assertDraftManager(existing.classId, user);
    if (existing.status !== 'draft') {
      throw new ConflictException('Catatan hanya bisa diubah saat status draft');
    }
    const nextUpdatedAt = new Date(Math.max(Date.now(), dto.expectedUpdatedAt.getTime() + 1));
    const changed = await this.prisma.$transaction(async (tx) => {
      await this.academicPeriod.assertWritablePeriodWithCutoverLock(tx, {
        academicYear: existing.academicYear,
        semester: existing.semester,
      });
      return tx.reportCard.updateMany({
        where: { id, status: 'draft', updatedAt: dto.expectedUpdatedAt },
        data: { notes: dto.notes, updatedAt: nextUpdatedAt },
      });
    });
    if (changed.count !== 1) {
      throw new ConflictException('Rapor telah berubah. Muat ulang sebelum menyimpan catatan.');
    }
    const updated = await this.prisma.reportCard.findUnique({ where: { id }, select: REPORT_SELECT });
    if (!updated) throw new NotFoundException('Rapor tidak ditemukan setelah catatan diperbarui');
    return updated;
  }

  private async assertDraftManager(classId: string, user: AuthUser): Promise<void> {
    this.assertRoutineReportOperator(user);
    const teacherId = await resolveTeacherId(this.prisma, user.keycloakId);
    const waliClass = await this.prisma.class.findFirst({
      where: { id: classId, teacherId, isActive: true },
      select: { id: true },
    });
    if (!waliClass) {
      throw new ForbiddenException('Hanya wali kelas yang dapat menyiapkan draft rapor kelas ini');
    }
  }

  private async assertReadableClassFilter(classId: string | undefined, user: AuthUser, elevated: boolean): Promise<void> {
    if (!classId || elevated) return;
    if (isKaprogScopedReader(user)) {
      await assertClassInKaprogScope(
        this.prisma,
        classId,
        await resolveActiveKaprogMajorScope(this.prisma, user),
      );
      return;
    }
    if (user.roles.includes('GURU')) {
      const classIds = await resolveGuruClassIds(this.prisma, user.keycloakId);
      if (!classIds.includes(classId)) {
        throw new ForbiddenException('Kelas berada di luar scope guru aktif');
      }
    }
  }

  private async resolveActiveReportPeriod(db: Pick<Prisma.TransactionClient, 'academicYear'>): Promise<ActiveReportPeriod> {
    const years = await db.academicYear.findMany({
      where: { isActive: true },
      select: {
        id: true,
        code: true,
        semesters: {
          where: { isActive: true },
          select: { number: true },
          take: 2,
        },
      },
      take: 2,
    });
    const activeYear = years[0];
    const activeSemester = activeYear?.semesters[0];
    if (years.length !== 1 || !activeYear || activeYear.semesters.length !== 1 || !activeSemester) {
      throw new BadRequestException('Konfigurasi tahun ajaran dan semester aktif harus tepat satu');
    }
    return {
      academicYear: activeYear.code,
      semester: activeSemester.number,
    };
  }

  private assertKktpSnapshotReady(grades: Prisma.JsonValue): void {
    if (!Array.isArray(grades)) {
      throw new ConflictException('Snapshot nilai rapor tidak valid. Wali kelas harus refresh draft.');
    }
    for (const grade of grades) {
      if (
        !grade ||
        typeof grade !== 'object' ||
        Array.isArray(grade) ||
        !Number.isFinite((grade as { kktp?: unknown }).kktp) ||
        !['module', 'config', 'system_default'].includes(String((grade as { kktpProvenance?: unknown }).kktpProvenance))
      ) {
        throw new ConflictException('Snapshot KKTP belum lengkap. Wali kelas harus refresh draft sebelum diperiksa.');
      }
    }
  }

  private async createReportDistributionIntents(
    tx: Prisma.TransactionClient,
    input: { reportCardId: string; studentId: string; academicYear: string; semester: number },
  ): Promise<string[]> {
    const student = await tx.student.findUnique({
      where: { id: input.studentId },
      select: {
        userId: true,
        parentId: true,
        parent: { select: { phone: true } },
      },
    });
    if (!student) return [];
    const subject = 'Rapor semester tersedia';
    const body = `Rapor semester ${input.semester} tahun ajaran ${input.academicYear} telah dibagikan di DIIS.`;
    const data: Prisma.NotificationLogCreateManyInput[] = [];
    if (student.userId) {
      data.push({
        recipient: student.userId,
        channel: 'push',
        subject,
        body,
        status: 'pending',
        refType: 'report-card',
        refId: input.reportCardId,
      });
    }
    if (student.parentId) {
      data.push({
        recipient: student.parentId,
        channel: 'push',
        subject,
        body,
        status: 'pending',
        refType: 'report-card',
        refId: input.reportCardId,
      });
    }
    const parentPhone = this.normalizeOptionalWhatsappRecipient(student.parent?.phone);
    if (parentPhone) {
      data.push({
        recipient: parentPhone,
        channel: 'whatsapp',
        subject,
        body,
        status: 'pending',
        refType: 'report-card',
        refId: input.reportCardId,
      });
    }
    const unique = new Map<string, Prisma.NotificationLogCreateManyInput>();
    for (const row of data) unique.set(`${row.channel}:${row.recipient}`, row);
    const rows = [...unique.values()];
    if (rows.length === 0) return [];
    await tx.notificationLog.createMany({ data: rows, skipDuplicates: true });
    const pending = await tx.notificationLog.findMany({
      where: {
        refType: 'report-card',
        refId: input.reportCardId,
        status: 'pending',
        OR: rows.map((row) => ({
          channel: row.channel,
          recipient: row.recipient,
        })),
      },
      select: { id: true },
    });
    return pending.map((row) => row.id);
  }

  private normalizeOptionalWhatsappRecipient(phone: string | null | undefined): string | null {
    if (!phone?.trim()) return null;
    try {
      return normalizePhoneE164(phone);
    } catch {
      return null;
    }
  }

  private assertRoutineReportOperator(user: AuthUser): void {
    if (user.roles.includes('SUPER_ADMIN')) {
      throw new ForbiddenException('Super Admin hanya dapat memakai jalur pemulihan administratif rapor');
    }
    if (!user.roles.includes('GURU')) throw new ForbiddenException('Akses ditolak');
  }

  // ── Rapor Section Endpoints (P23) ──────────────────────────────────────

  /** Section B — Muatan Lokal grades for a student */
  private async findOfficialSectionSnapshot(
    studentId: string,
    year: string,
    semester: number,
    user: AuthUser,
  ) {
    const ownership = await this.ownershipWhere(user, await this.isElevated(user));
    const family = user.roles.includes('SISWA') || user.roles.includes('ORANG_TUA');
    const report = await this.prisma.reportCard.findFirst({
      where: {
        AND: [
          ownership,
          ...(family ? [reportReflectionGate(user.keycloakId, user.roles.includes('SISWA') ? 'student' : 'parent')] : []),
          {
            studentId,
            academicYear: year,
            semester,
            ...(family ? { status: 'distributed' as const } : {}),
          },
        ],
      },
      select: {
        id: true,
        status: true,
        grades: true,
        studentId: true,
        classId: true,
        updatedAt: true,
        attendance: true,
        studentNameSnapshot: true,
        studentNisSnapshot: true,
        classNameSnapshot: true,
        homeroomTeacherNameSnapshot: true,
        notes: true,
        publishedAt: true,
        publishedByName: true,
      },
    });
    if (!report) {
      throw new ForbiddenException(
        family ? 'Rapor belum dibagikan untuk periode ini' : 'Rapor tidak tersedia dalam lingkup akses Anda',
      );
    }
    return report;
  }

  private officialSectionsFromSnapshot(
    report: Awaited<ReturnType<ReportCardsService['findOfficialSectionSnapshot']>>,
    year: string,
    semester: number,
  ) {
    const grades = Array.isArray(report.grades)
      ? (report.grades as unknown as SubjectSnapshot[]).filter((item) =>
          typeof item?.subject === 'string' && Number.isFinite(item.average))
      : [];
    const readableAttendance = reportAttendanceForRead(report.attendance, { studentId: report.studentId, classId: report.classId, academicYear: year, semester });
    const attendanceValue = readableAttendance && typeof readableAttendance === 'object' && !Array.isArray(readableAttendance)
      ? readableAttendance as Record<string, unknown>
      : {};
    const attendance = {
      hadir: Number(attendanceValue.hadir ?? 0),
      izin: Number(attendanceValue.izin ?? 0),
      sakit: Number(attendanceValue.sakit ?? 0),
      alpha: Number(attendanceValue.alpha ?? 0),
    };
    const total = attendance.hadir + attendance.izin + attendance.sakit + attendance.alpha;
    const descriptions = new Map(reportDescriptions(report.attendance).map(entry => [entry.subject, entry.text]));
    const scores = grades.map((grade) => grade.average);
    const average = scores.length > 0
      ? scores.reduce((sum, score) => sum + score, 0) / scores.length
      : null;
    const tenths = average === null ? null : Math.round((average + Number.EPSILON * 100) * 10);
    const academicLevel = tenths === null ? '—'
      : tenths >= 900 ? 'Sangat Baik' : tenths >= 800 ? 'Baik' : tenths >= 700 ? 'Cukup' : 'Perlu Penguatan';
    const description = tenths === null
      ? 'Belum ada data nilai pada snapshot rapor ini.'
      : `Rata-rata nilai akhir ${(tenths / 10).toFixed(1).replace('.', ',')}. Predikat ${academicLevel}.`;

    return {
      reportCardId: report.id,
      snapshotStatus: report.status,
      snapshotUpdatedAt: report.updatedAt,
      identity: {
        studentName: report.studentNameSnapshot ?? '-',
        nis: report.studentNisSnapshot ?? '-',
        classId: report.classId,
      },
      document: reportDocument(report.attendance),
      skillPassport: jsonObject(jsonObject(report.attendance)?.document)?.skillPassport ?? null,
      subjects: grades.map(({ subject, average, kktp }) => ({
        subject, score: average, kktp: Number.isFinite(kktp) ? kktp : null,
        description: descriptions.get(subject) ?? null,
      })),
      notes: report.notes,
      muatanLokal: {
        subjects: grades
          .filter((grade) => grade.subject.toLowerCase().includes('muatan lokal'))
          .map((grade) => ({
            name: grade.subject,
            na: grade.average,
            kktp: Number.isFinite(grade.kktp) ? grade.kktp : null,
            kktpProvenance: grade.kktpProvenance ?? null,
            predikat: Number.isFinite(grade.kktp)
              ? grade.average >= grade.kktp ? 'Tuntas' : 'Belum Tuntas'
              : 'Snapshot KKTP tidak tersedia',
          })),
      },
      attendance: { ...attendance, total, ...(attendanceValue.jp !== undefined ? { jp: attendanceValue.jp } : {}) },
      development: { description, spiritual: '-', social: '-', academic: academicLevel },
      approval: {
        homeroomTeacher: report.homeroomTeacherNameSnapshot ?? '-',
        principal: report.publishedByName ?? '-',
        approvedAt: report.publishedAt,
        schoolYear: year,
        semester,
        className: report.classNameSnapshot ?? '-',
      },
    };
  }

  async findOfficialSections(studentId: string, year: string, semester: number, user: AuthUser) {
    const report = await this.findOfficialSectionSnapshot(studentId, year, semester, user);
    const sections = this.officialSectionsFromSnapshot(report, year, semester);
    if (sections.document && (sections.document.parentName || sections.document.nisn) && user.roles.includes('GURU') &&
        !await this.isElevated(user) && !(await this.draftManagerClassIds(user, false)).has(report.classId)) {
      sections.document.parentName = null;
      sections.document.nisn = null;
    }
    return sections;
  }

  async findMuatanLokal(studentId: string, year: string, semester: number, user: AuthUser) {
    return (await this.findOfficialSections(studentId, year, semester, user)).muatanLokal;
  }

  /** Section D — Ketidakhadiran summary for a student */
  async findAttendanceSummary(studentId: string, year: string, semester: number, user: AuthUser) {
    return (await this.findOfficialSections(studentId, year, semester, user)).attendance;
  }

  /** Section F — Deskripsi Perkembangan (auto-generated from grade trends) */
  async findDevelopmentDescription(studentId: string, year: string, semester: number, user: AuthUser) {
    return (await this.findOfficialSections(studentId, year, semester, user)).development;
  }

  /** Section G — Pengesahan (homeroom teacher + principal info) */
  async findApproval(studentId: string, year: string, semester: number, user: AuthUser) {
    return (await this.findOfficialSections(studentId, year, semester, user)).approval;
  }
}
