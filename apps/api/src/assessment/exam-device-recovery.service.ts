import { ConflictException, ForbiddenException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { AuthUser } from '@smk/auth';
import { createHmac, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { AcademicPeriodService } from '../academic-period/academic-period.service';
import { acquireIdentityMutationLock } from '../common/helpers/identity-mutation-lock';
import { PermissionsService } from '../permissions/permissions.service';
import { PrismaService } from '../prisma/prisma.service';
import { canRecoverExamDevice } from './exam-operations.service';
import { effectiveExamClose, examDeadline, examDeviceHash } from './scheduled-exam-runtime';

const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const maxAttempts = 3;
const recoverySchema = z.object({
  id: z.string().uuid(), version: z.number().int().positive(), deviceHash: z.string().regex(/^[a-f0-9]{64}$/),
  expiresAt: z.string().datetime(), codeHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  issuer: z.string().uuid().optional(), failures: z.number().int().nonnegative(),
}).strict();
type Recovery = z.infer<typeof recoverySchema>;

@Injectable()
export class ExamDeviceRecoveryService {
  constructor(private readonly db: PrismaService, private readonly periods: AcademicPeriodService,
    private readonly permissions: PermissionsService) {}

  private async participant(tx: Prisma.TransactionClient, sessionId: string, studentId: string, issuerId?: string) {
    await tx.$executeRawUnsafe('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', 'assessment-session:' + sessionId);
    const schedule = await tx.examSchedule.findUnique({
      where: { sessionId }, select: { opensAt: true, closesAt: true, publishedAt: true, cancelledAt: true, agendaId: true, cohortGrade: true,
        session: { select: { academicYear: true, semester: true, status: true, durationMinutes: true, dueAt: true } } },
    });
    if (!schedule) throw new NotFoundException('Pengerjaan ujian tidak tersedia.');
    await this.periods.assertWritablePeriodWithSharedCutoverLock(tx, schedule.session);
    await acquireIdentityMutationLock(tx);
    if (issuerId && !await canRecoverExamDevice(tx, this.permissions, issuerId, schedule))
      throw new ForbiddenException('Mandat pemulihan perangkat tidak tersedia.');
    await tx.$queryRaw`SELECT student_id FROM academic.exam_participants
      WHERE session_id = ${sessionId}::uuid AND student_id = ${studentId}::uuid FOR UPDATE`;
    const entry = await tx.examParticipant.findFirst({ where: {
      sessionId, studentId, student: { status: 'active', deletedAt: null, user: { role: 'SISWA', isActive: true, deletedAt: null } },
    }, select: { deviceHash: true, deviceVersion: true, deviceRecovery: true, extraMinutes: true } });
    const attempt = entry && await tx.assessmentResponse.findUnique({ where: { sessionId_studentId: { sessionId, studentId } },
      select: { startedAt: true, submittedAt: true } });
    const { durationMinutes, status, dueAt } = schedule.session;
    const now = new Date();
    if (!entry?.deviceHash || !attempt?.startedAt || attempt.submittedAt || !schedule.publishedAt ||
      schedule.cancelledAt || status !== 'active' || !durationMinutes || now < schedule.opensAt)
      throw new ConflictException('Pengerjaan ini tidak dapat dipindahkan.');
    const deadline = examDeadline(effectiveExamClose(schedule.closesAt, dueAt), attempt.startedAt, durationMinutes, entry.extraMinutes);
    if (now >= deadline) throw new ConflictException('Waktu pengerjaan telah berakhir.');
    const parsed = recoverySchema.safeParse(entry.deviceRecovery);
    const recovery = parsed.success && parsed.data.version === entry.deviceVersion ? parsed.data : null;
    return { entry, schedule, deadline, now, recovery };
  }

  private async student(tx: Prisma.TransactionClient, sessionId: string, user: AuthUser) {
    const where = { user: { keycloakId: user.keycloakId, role: 'SISWA' as const, isActive: true, deletedAt: null },
      deletedAt: null, status: 'active' as const };
    const before = await tx.student.findFirst({ where, select: { id: true } });
    if (!before) throw new ForbiddenException('Akun peserta tidak tersedia.');
    const current = await this.participant(tx, sessionId, before.id);
    if (!await tx.student.findFirst({ where: { ...where, id: before.id }, select: { id: true } }))
      throw new ForbiddenException('Kewenangan peserta berubah. Masuk kembali.');
    return { ...current, studentId: before.id };
  }

  private codeHash(recovery: Recovery, code: string) {
    const secret = process.env.KEYCLOAK_CLIENT_SECRET;
    if (!secret) throw new ServiceUnavailableException('Kode pemulihan sementara belum tersedia.');
    return createHmac('sha256', secret).update('diis:exam-recovery:v1:').update(recovery.id)
      .update(recovery.deviceHash).update(code).digest('hex');
  }

  private save(tx: Prisma.TransactionClient, sessionId: string, studentId: string, pending: Recovery | null) {
    return tx.examParticipant.update({ where: { sessionId_studentId: { sessionId, studentId } },
      data: { deviceRecovery: pending ?? Prisma.DbNull }, select: { deviceVersion: true } });
  }

  private audit(tx: Prisma.TransactionClient, user: AuthUser, sessionId: string, action: string, data: Prisma.InputJsonObject) {
    return tx.auditLog.create({ data: { action, actorId: user.keycloakId, actorRoles: user.roles, resourceId: sessionId,
      resourceType: 'ExamOperations', method: 'POST', path: '/exam-schedule/recovery', statusCode: 200, outcome: 'success', metadata: data } });
  }

  async request(sessionId: string, deviceId: string, user: AuthUser) {
    return this.db.$transaction(async tx => {
      const { entry, studentId, deadline, now, recovery } = await this.student(tx, sessionId, user);
      const deviceHash = examDeviceHash(deviceId);
      if (entry.deviceHash === deviceHash) throw new ConflictException('Perangkat ini sudah terhubung. Lanjutkan ujian.');
      if (recovery && Date.parse(recovery.expiresAt) > now.getTime()) {
        if (recovery.deviceHash !== deviceHash) throw new ConflictException('Perangkat lain menunggu verifikasi. Hubungi petugas.');
        return { requested: true, expiresAt: recovery.expiresAt };
      }
      const pending: Recovery = { id: randomUUID(), version: entry.deviceVersion, deviceHash, failures: 0,
        expiresAt: new Date(Math.min(deadline.getTime(), now.getTime() + 300_000)).toISOString() };
      await this.save(tx, sessionId, studentId, pending);
      await this.audit(tx, user, sessionId, 'exam.device.recovery.request', { studentId, version: entry.deviceVersion });
      return { requested: true, expiresAt: pending.expiresAt };
    });
  }

  async issue(sessionId: string, studentId: string, reason: string, user: AuthUser) {
    return this.db.$transaction(async tx => {
      const { recovery, now, deadline } = await this.participant(tx, sessionId, studentId, user.keycloakId);
      if (!recovery || Date.parse(recovery.expiresAt) <= now.getTime())
        throw new ConflictException('Minta siswa mengajukan pemulihan dari perangkat pengganti.');
      if (recovery.failures >= maxAttempts) throw new ConflictException('Batas percobaan tercapai. Minta permintaan baru setelah kode kedaluwarsa.');
      const code = Array.from({ length: 4 }, () => alphabet[randomInt(alphabet.length)]).join('');
      const pending = { ...recovery, codeHash: this.codeHash(recovery, code), issuer: user.keycloakId,
        expiresAt: new Date(Math.min(deadline.getTime(), now.getTime() + 120_000)).toISOString() };
      await this.save(tx, sessionId, studentId, pending);
      await this.audit(tx, user, sessionId, 'exam.device.recovery.issue', { studentId, reason, version: recovery.version });
      return { code, expiresAt: pending.expiresAt };
    });
  }

  async redeem(sessionId: string, deviceId: string, code: string, user: AuthUser) {
    const result = await this.db.$transaction(async tx => {
      const { entry, studentId, recovery, now, schedule } = await this.student(tx, sessionId, user);
      if (!recovery?.codeHash || !recovery.issuer || recovery.deviceHash !== examDeviceHash(deviceId) ||
          Date.parse(recovery.expiresAt) <= now.getTime() || recovery.failures >= maxAttempts) return null;
      if (!await canRecoverExamDevice(tx, this.permissions, recovery.issuer, schedule)) {
        await this.save(tx, sessionId, studentId, null);
        return null;
      }
      if (!timingSafeEqual(Buffer.from(this.codeHash(recovery, code), 'hex'), Buffer.from(recovery.codeHash, 'hex'))) {
        await this.save(tx, sessionId, studentId, { ...recovery, failures: recovery.failures + 1 });
        return null;
      }
      const after = await tx.examParticipant.update({ where: { sessionId_studentId: { sessionId, studentId } },
        data: { deviceHash: recovery.deviceHash, deviceVersion: { increment: 1 }, deviceRecovery: Prisma.DbNull },
        select: { deviceVersion: true } });
      await this.audit(tx, user, sessionId, 'exam.device.recovery.redeem', {
        studentId, issuer: recovery.issuer, before: entry.deviceVersion, after: after.deviceVersion,
      });
      return after;
    });
    if (!result) throw new ConflictException('Kode salah, kedaluwarsa, sudah dipakai, atau perlu izin petugas baru.');
    return result;
  }

  async revoke(sessionId: string, studentId: string, reason: string, user: AuthUser) {
    return this.db.$transaction(async tx => {
      const { recovery } = await this.participant(tx, sessionId, studentId, user.keycloakId);
      if (!recovery) throw new ConflictException('Tidak ada kode pemulihan yang berlaku.');
      await this.save(tx, sessionId, studentId, null);
      await this.audit(tx, user, sessionId, 'exam.device.recovery.revoke', { studentId, reason, version: recovery.version });
      return { revoked: true };
    });
  }
}

