import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException,
  OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import type { AuthUser } from '@smk/auth';
import type { Prisma } from '@prisma/client';
import { acquireIdentityMutationLock } from '../common/helpers/identity-mutation-lock';
import { PermissionsService } from '../permissions/permissions.service';
import { PrismaService } from '../prisma/prisma.service';
import { REFLECTION_VERSION } from './report-reflection-contract';
import { ReportCardsService } from './report-cards.service';
import { assertReportReleaseRoster, lockReportReleaseClass } from './report-release-roster';
import { readRubricRevisions, reviseRubrics, skillCompetencies, skillProfile, type SkillDefinitions,
  skillWeights } from './report-skill-passport';

type Period = { academicYear: string; semester: number };
export type SemesterChange = Period & {
  revision: number; reviewDueAt: Date | null; publishAt: Date | null;
  signingPlace: string | null; requireReflection: boolean;
};
export type CocurricularChange = Period & {
  classId: string; studentId: string; score: number; description: string | null; source: string;
};
type SkillPeriod = Period & { classId: string };
export type SkillPlanChange = SkillPeriod & {
  revision: number; profile: keyof typeof skillWeights; competencies: SkillDefinitions;
};
export type SkillObservationChange = SkillPeriod & {
  studentId: string; evidenceKey: string; planRevision: number; score: number; maximum: number; source: string;
};

@Injectable()
export class ReportSemesterService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(ReportSemesterService.name);
  private timer?: ReturnType<typeof setInterval>;
  private running = false;

  constructor(private readonly db: PrismaService, private readonly rights: PermissionsService,
    private readonly reports: ReportCardsService) {}

  onApplicationBootstrap() {
    this.timer = setInterval(() => {
      void this.runDue().catch(() => this.logger.warn('Pemeriksaan jadwal rapor sementara tidak tersedia'));
    }, 30_000).unref();
  }

  onApplicationShutdown() {
    if (this.timer) clearInterval(this.timer);
  }

  private async actor(tx: Prisma.TransactionClient, user: AuthUser,
    permission: 'report.review' | 'report.publish', position: 'WAKA_KURIKULUM' | 'KEPALA_SEKOLAH') {
    const actor = await this.rights.findFreshActorWithPermission(user.keycloakId, permission, tx);
    const positions = actor && await this.rights.getActivePositionCodes(user.keycloakId, undefined, tx);
    if (!actor || !positions || !positions.has(position)) throw new ForbiddenException('Penugasan rapor tidak berlaku');
    return actor;
  }

  async read(period: Period, user: AuthUser) {
    const positions = await this.rights.getActivePositionCodes(user.keycloakId);
    if (positions.has('WAKA_KURIKULUM')) {
      await this.actor(this.db, user, 'report.review', 'WAKA_KURIKULUM');
    } else {
      await this.actor(this.db, user, 'report.publish', 'KEPALA_SEKOLAH');
    }
    return this.db.reportSemesterPolicy.findUnique({ where: { academicYear_semester: period } });
  }

  async save(dto: SemesterChange, user: AuthUser) {
    const { academicYear, semester, revision, requireReflection, ...values } = dto;
    if (dto.publishAt && dto.reviewDueAt && dto.publishAt < dto.reviewDueAt) {
      throw new BadRequestException('Waktu terbit harus sesudah atau sama dengan target telaah');
    }
    return this.db.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'rapor:semester:' + academicYear + ':' + semester}))`;
      await acquireIdentityMutationLock(tx);
      const actor = await this.actor(tx, user, 'report.review', 'WAKA_KURIKULUM');
      const where = { academicYear_semester: { academicYear, semester } };
      const current = await tx.reportSemesterPolicy.findUnique({ where });
      if ((current?.revision ?? 0) !== revision) throw new ConflictException('Pengaturan semester telah berubah');
      const data = { ...values, reflectionVersion: requireReflection ? REFLECTION_VERSION : null, updatedBy: actor.id };
      return tx.reportSemesterPolicy.upsert({
        where, create: { academicYear, semester, ...data },
        update: { ...data, revision: { increment: 1 } },
      });
    });
  }

  async approve(reportId: string, expectedVersion: Date, user: AuthUser) {
    return this.db.$transaction(async tx => {
      await acquireIdentityMutationLock(tx);
      const initial = await tx.reportCard.findUnique({ where: { id: reportId }, select: { classId: true } });
      if (!initial) throw new NotFoundException('Rapor tidak ditemukan');
      await lockReportReleaseClass(tx, initial.classId);
      await tx.$queryRaw`SELECT id FROM academic.report_cards WHERE id = ${reportId}::uuid FOR UPDATE`;
      const actor = await this.actor(tx, user, 'report.publish', 'KEPALA_SEKOLAH');
      if (!await this.rights.hasFreshPermission(user.keycloakId, 'report.distribute', tx)) throw new ForbiddenException();
      const report = await tx.reportCard.findUnique({ where: { id: reportId } });
      if (!report || report.classId !== initial.classId || !['checked', 'published'].includes(report.status) ||
          report.updatedAt.getTime() !== expectedVersion.getTime()) {
        throw new ConflictException('Pilih kembali versi rapor yang sudah diperiksa');
      }
      const policy = await tx.reportSemesterPolicy.findUnique({
        where: { academicYear_semester: { academicYear: report.academicYear, semester: report.semester } },
      });
      if (!policy?.publishAt) throw new ConflictException('Jadwal terbit belum ditetapkan');
      await assertReportReleaseRoster(tx, report);
      const approval = { approvedBy: actor.id, policyRevision: policy.revision, expectedVersion, releaseAt: policy.publishAt };
      const current = await tx.reportPublication.findUnique({ where: { reportId } });
      if (current && !current.completedAt && !current.blockedAt && current.approvedBy === actor.id &&
          current.policyRevision === approval.policyRevision && current.expectedVersion.getTime() === expectedVersion.getTime()) {
        return current;
      }
      return tx.reportPublication.upsert({
        where: { reportId }, create: { reportId, ...approval },
        update: { ...approval, approvedAt: new Date(), completedAt: null, blockedAt: null, blockedReason: null },
      });
    });
  }

  async saveCocurricular(dto: CocurricularChange, user: AuthUser) {
    return this.db.$transaction(async tx => {
      await acquireIdentityMutationLock(tx);
      const actor = await this.actor(tx, user, 'report.review', 'WAKA_KURIKULUM');
      const { studentId, classId, academicYear, semester, ...fields } = dto;
      const student = await tx.student.findFirst({
        where: { id: studentId, classId, deletedAt: null, status: 'active',
          class: { academicYear, isActive: true }, user: { isActive: true, deletedAt: null } },
        select: { id: true },
      });
      if (!student) throw new NotFoundException('Siswa tidak tercatat pada rombel dan periode ini');
      const identity = { studentId, classId, academicYear, semester };
      return tx.reportCocurricularResult.upsert({
        where: { studentId_classId_academicYear_semester: identity },
        create: { ...identity, ...fields, updatedBy: actor.id }, update: { ...fields, updatedBy: actor.id },
      });
    });
  }

  async saveSkillPlan(dto: SkillPlanChange, user: AuthUser) {
    return this.db.$transaction(async tx => {
      const { classId, academicYear, semester, revision, profile, competencies } = dto;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'rapor:skill:' + classId + ':' + semester}))`;
      await acquireIdentityMutationLock(tx);
      const actor = await this.actor(tx, user, 'report.review', 'WAKA_KURIKULUM');
      const period = { classId, academicYear, semester };
      const group = await tx.class.findFirst({ where: { id: classId, academicYear, isActive: true }, select: { majorCode: true } });
      if (!group) throw new NotFoundException('Rombel tidak aktif pada periode ini');
      const major = await tx.major.findFirst({ where: { code: group.majorCode, isActive: true }, select: { code: true } });
      if (!major) throw new ConflictException('Jurusan rombel belum terhubung ke katalog sekolah');
      if (skillProfile(major.code) !== profile) throw new BadRequestException('Profil bobot harus sesuai jurusan rombel');
      const sessions = [...new Set(competencies.flatMap(row => row.items.flatMap(item => item.sessionId ? [item.sessionId] : [])))];
      if (sessions.length !== await tx.assessmentSession.count({
        where: { id: { in: sessions }, academicYear, semester, teachingAssignment: { classId },
          status: { not: 'cancelled' }, purpose: 'regular', schoolProgram: false,
          OR: [{ examSchedule: null }, { examSchedule: { makeupOfSessionId: null } }] },
      })) throw new BadRequestException('Pilih ujian asal dari rombel dan semester ini');
      const where = { classId_academicYear_semester: period };
      const existing = await tx.reportSkillPlan.findUnique({ where });
      if ((existing?.revision ?? 0) !== revision) throw new ConflictException('Pemetaan Paspor telah berubah');
      const rubricRevisions = reviseRubrics(competencies, revision + 1, profile, existing);
      const data = { profile, competencies, rubricRevisions, updatedBy: actor.id };
      return tx.reportSkillPlan.upsert({ where, create: { ...period, ...data },
        update: { ...data, revision: { increment: 1 } } });
    });
  }

  async skillPlan(period: SkillPeriod, user: AuthUser) {
    await this.actor(this.db, user, 'report.review', 'WAKA_KURIKULUM');
    const group = await this.db.class.findFirst({ where: { id: period.classId, academicYear: period.academicYear, isActive: true },
      select: { name: true, majorCode: true } });
    if (!group) throw new NotFoundException('Rombel tidak aktif pada periode ini');
    const [plan, sessions] = await Promise.all([
      this.db.reportSkillPlan.findUnique({ where: { classId_academicYear_semester: period } }),
      this.db.assessmentSession.findMany({
        where: { academicYear: period.academicYear, semester: period.semester,
          teachingAssignment: { classId: period.classId }, status: { not: 'cancelled' }, purpose: 'regular', schoolProgram: false,
          OR: [{ examSchedule: null }, { examSchedule: { makeupOfSessionId: null } }] },
        select: { id: true, title: true, teachingAssignment: { select: { subject: true } } },
        take: 201, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      }),
    ]);
    const parsed = plan && skillCompetencies.safeParse(plan.competencies);
    return { group, profile: skillProfile(group.majorCode), plan: plan && parsed?.success ? {
      profile: plan.profile, revision: plan.revision, competencies: parsed.data,
    } : null, sessions: sessions.slice(0, 200), hasMoreSessions: sessions.length > 200 };
  }

  async recordObservation(dto: SkillObservationChange, user: AuthUser) {
    return this.db.$transaction(async tx => {
      const { classId, academicYear, semester, studentId, evidenceKey, planRevision, ...fields } = dto;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'rapor:skill:' + classId + ':' + semester}))`;
      await acquireIdentityMutationLock(tx);
      const actor = await this.actor(tx, user, 'report.review', 'WAKA_KURIKULUM');
      const period = { classId, academicYear, semester };
      const [plan, student] = await Promise.all([
        tx.reportSkillPlan.findUnique({ where: { classId_academicYear_semester: period } }),
        tx.student.findFirst({ where: { id: studentId, classId, status: 'active', deletedAt: null }, select: { id: true } }),
      ]);
      if (plan?.revision !== planRevision) throw new ConflictException('Pemetaan Paspor berubah. Muat ulang rubrik.');
      const parsed = skillCompetencies.safeParse(plan.competencies);
      if (!student || !parsed.success || !parsed.data.some(competency =>
        competency.items.some(item => item.key === evidenceKey && !item.sessionId))) {
        throw new BadRequestException('Pemetaan observasi atau peserta tidak tersedia');
      }
      const rubricRevision = readRubricRevisions(plan.rubricRevisions).get(evidenceKey) ?? plan.revision;
      if (fields.score > fields.maximum) throw new BadRequestException('Nilai melampaui skala rubrik');
      const identity = { ...period, studentId, evidenceKey };
      const data = { ...fields, rubricRevision, updatedBy: actor.id };
      return tx.reportSkillObservation.upsert({ where: { studentId_classId_academicYear_semester_evidenceKey: identity },
        create: { ...identity, ...data }, update: data });
    });
  }

  async runDue(now = new Date()) {
    if (this.running) return;
    this.running = true;
    try {
      const due = await this.db.reportPublication.findMany({
        where: { releaseAt: { lte: now }, completedAt: null, blockedAt: null },
        orderBy: [{ releaseAt: 'asc' }, { reportId: 'asc' }], take: 20,
        include: { report: { select: { status: true, updatedAt: true } } },
      });
      for (const job of due) {
        const actor = await this.db.user.findFirst({
          where: { id: job.approvedBy, isActive: true, deletedAt: null },
          select: { keycloakId: true, fullName: true, email: true },
        });
        try {
          if (!actor) throw new ForbiddenException('Pengesah tidak lagi aktif');
          if (job.report.status !== 'checked' && job.report.status !== 'published') {
            throw new ConflictException('Status rapor berubah. Periksa draf dan sahkan kembali jadwal terbit.');
          }
          const user: AuthUser = { keycloakId: actor.keycloakId, username: actor.fullName, fullName: actor.fullName,
            email: actor.email, roles: ['KEPALA_SEKOLAH'] };
          await this.reports.transition(job.reportId, {
            action: job.report.status === 'checked' ? 'publish' : 'distribute',
            expectedUpdatedAt: job.expectedVersion,
          }, user, true);
        } catch (error) {
          if (!(error instanceof ConflictException || error instanceof ForbiddenException || error instanceof BadRequestException)) {
            this.logger.warn('Penerbitan terjadwal akan dicoba kembali');
            continue;
          }
          await this.db.reportPublication.updateMany({
            where: { reportId: job.reportId, approvedAt: job.approvedAt,
              expectedVersion: job.expectedVersion, blockedAt: null, completedAt: null },
            data: { blockedAt: new Date(), blockedReason: error.message.slice(0, 250) },
          });
        }
      }
    } finally {
      this.running = false;
    }
  }
}
