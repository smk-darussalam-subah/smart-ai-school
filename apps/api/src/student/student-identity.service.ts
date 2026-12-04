import { isDeepStrictEqual } from 'node:util';
import { BadRequestException, ConflictException, ForbiddenException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { AuthUser } from '@smk/auth';
import { USER_IDENTITY_MUTATION_LOCK } from '../common/helpers/identity-mutation-lock';
import { PermissionsService } from '../permissions/permissions.service';
import { lockReportPermissionSnapshot } from '../permissions/permission-mutation-coordination';
import { PrismaService } from '../prisma/prisma.service';
import { IdentityBatchHistory, type DecideIdentityBatch, type IdentityRows, type SaveIdentityBatch } from './dto/student-identity.dto';

const activeStudent = { status: 'active', deletedAt: null, user: { isActive: true, deletedAt: null } } as const;
const studentDetails = { id: true, nis: true, nisn: true, nisnRevision: true, updatedAt: true,
  user: { select: { fullName: true } } } as const;

@Injectable()
export class StudentIdentityService {
  constructor(private readonly prisma: PrismaService, private readonly permissions: PermissionsService) {}

  private async authority(db: Prisma.TransactionClient, user: AuthUser) {
    const keycloakId = user.keycloakId;
    const role = await this.permissions.getAuthoritativePrimaryRole(keycloakId, db);
    if (!await this.permissions.hasFreshPermission(keycloakId, 'student.read', db)) {
      throw new ForbiddenException('Akses identitas siswa tidak berlaku.');
    }
    if ((role === 'SUPER_ADMIN' || role === 'TATA_USAHA') &&
        await this.permissions.hasFreshPermission(keycloakId, 'student.update', db)) {
      return { role, teacherId: null, permission: 'student.update' } as const;
    }
    if (role === 'GURU' && await this.permissions.hasFreshPermission(keycloakId, 'report.wali.manage', db)) {
      const teacher = await db.teacher.findFirst({ where: {
        deletedAt: null, user: { keycloakId, isActive: true, deletedAt: null },
      }, select: { id: true } });
      if (teacher) return { role, teacherId: teacher.id, permission: 'report.wali.manage' } as const;
    }
    throw new ForbiddenException('Identitas siswa hanya dapat dikelola oleh Wali Kelas atau petugas data yang berizin.');
  }

  private async classroom(db: Prisma.TransactionClient, classId: string, teacherId: string | null) {
    const room = await db.class.findFirst({ where: { id: classId, isActive: true, ...(teacherId && { teacherId }) },
      select: { id: true, name: true } });
    if (!room) throw new ForbiddenException('Rombel berada di luar kewenangan Anda atau sudah nonaktif.');
    return room;
  }

  async classes(user: AuthUser) {
    const actor = await this.authority(this.prisma, user);
    const classes = await this.prisma.class.findMany({
      where: { isActive: true, ...(actor.teacherId && { teacherId: actor.teacherId }) },
      select: { id: true, name: true, academicYear: true },
      orderBy: [{ academicYear: 'desc' }, { name: 'asc' }, { id: 'asc' }],
    });
    return { classes };
  }

  async roster(classId: string, user: AuthUser) {
    return this.prisma.$transaction(async db => {
      const actor = await this.authority(db, user);
      const room = await this.classroom(db, classId, actor.teacherId);
      const [students, batches] = await Promise.all([
        db.student.findMany({ where: { ...activeStudent, classId }, select: studentDetails,
          orderBy: { nis: 'asc' }, take: 201 }),
        db.studentIdentityBatch.findMany({ where: {
          classId, ...(actor.teacherId ? { actorId: user.keycloakId } : { status: 'pending' }),
        }, orderBy: [{ createdAt: actor.teacherId ? 'desc' : 'asc' }, { id: 'asc' }], take: 51 }),
      ]);
      if (students.length > 200) throw new ConflictException('Editor mendukung hingga 200 siswa per rombel.');
      return {
        room,
        mode: actor.teacherId ? 'propose' as const : 'verify' as const,
        students: students.map(row => ({
          id: row.id, name: row.user.fullName, nis: row.nis, nisn: row.nisn,
          version: row.updatedAt.toISOString(), revision: row.nisnRevision,
        })),
        pendingOverflow: batches.length > 50,
        batches: batches.slice(0, 50).map(batch => ({
          id: batch.id, status: batch.status, reference: batch.reference, decisionNote: batch.decisionNote,
          total: IdentityBatchHistory.parse(batch.changes).length, createdAt: batch.createdAt.toISOString(),
          ...(actor.teacherId ? {} : { changes: IdentityBatchHistory.parse(batch.changes) }),
        })),
      };
    }, { isolationLevel: 'RepeatableRead' });
  }

  private async inspect(db: Prisma.TransactionClient, classId: string, changes: IdentityRows['changes']) {
    const studentIds = changes.map(change => change.studentId);
    const identifiers = changes.map(change => change.nisn);
    if (new Set(studentIds).size !== studentIds.length || new Set(identifiers).size !== identifiers.length) {
      throw new BadRequestException('Ada siswa atau NISN yang muncul lebih dari satu kali pada kelompok perubahan.');
    }
    const students = await db.student.findMany({ where: { ...activeStudent, classId, id: { in: studentIds } },
      select: studentDetails });
    const roster = new Map(students.map(row => [row.id, row]));
    const updates = changes.map(change => {
      const student = roster.get(change.studentId);
      if (!student || student.nis !== change.nis || student.nisnRevision !== change.revision ||
          student.updatedAt.toISOString() !== change.version) {
        throw new ConflictException('Rombel atau versi identitas berubah. Muat ulang daftar dan periksa perubahan kembali.');
      }
      if (student.nisn === change.nisn) throw new BadRequestException('Kelompok memuat NISN yang sudah sama dengan data tersimpan.');
      return { ...change, before: student.nisn, name: student.user.fullName };
    });
    const occupied = await db.student.findFirst({ where: { nisn: { in: identifiers } }, select: { id: true } });
    if (occupied) throw new ConflictException('Salah satu NISN sudah digunakan. Cocokkan dengan sumber resmi sebelum menyimpan.');
    return updates;
  }

  async preview(classId: string, dto: IdentityRows, user: AuthUser) {
    return this.prisma.$transaction(async tx => {
      const actor = await this.authority(tx, user);
      await this.classroom(tx, classId, actor.teacherId);
      return { changes: await this.inspect(tx, classId, dto.changes) };
    }, { isolationLevel: 'RepeatableRead' });
  }

  private async lockBatchFlow(tx: Prisma.TransactionClient) {
    await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext('student:nisn-batch'))`);
  }

  private async lockTargets(tx: Prisma.TransactionClient, classId: string, changes: IdentityRows['changes']) {
    // Same order as the roster move path. NO KEY UPDATE also permits foreign-key checks when reports are generated.
    const targets = Prisma.join(changes.map(change => Prisma.sql`${change.studentId}::uuid`));
    await tx.$queryRaw(Prisma.sql`SELECT id FROM student.students WHERE id IN (${targets}) ORDER BY id FOR NO KEY UPDATE`);
    await tx.$queryRaw(Prisma.sql`SELECT id FROM academic.classes WHERE id = ${classId}::uuid FOR SHARE`);
  }

  private async mutationAuthority(tx: Prisma.TransactionClient, classId: string, user: AuthUser, permission: string) {
    // Never wait for the lifecycle lock while holding roster rows. The lifecycle path can acquire them in reverse order.
    const [lock] = await tx.$queryRaw<Array<{ acquired: boolean }>>(
      Prisma.sql`SELECT pg_try_advisory_xact_lock(hashtext(${USER_IDENTITY_MUTATION_LOCK})) AS acquired`);
    if (!lock?.acquired) throw new ConflictException('Data pengguna sedang diperbarui. Periksa kembali sebelum menyimpan.');
    await lockReportPermissionSnapshot(tx, user.keycloakId, permission);
    await tx.$queryRaw(Prisma.sql`SELECT id FROM auth.permissions WHERE code = 'student.read' FOR SHARE`);
    const actor = await this.authority(tx, user);
    if (actor.permission !== permission) throw new ForbiddenException('Kewenangan identitas berubah. Muat ulang halaman.');
    await this.classroom(tx, classId, actor.teacherId);
    return actor;
  }

  private async apply(tx: Prisma.TransactionClient, changes: IdentityRows['changes']) {
    for (const row of changes) {
      await tx.student.update({ where: { id: row.studentId },
        data: { nisn: row.nisn, nisnRevision: { increment: 1 } } });
    }
  }

  private async audit(tx: Prisma.TransactionClient, user: AuthUser, role: string, batchId: string, action: string, count: number) {
    await tx.auditLog.create({ data: {
      actorId: user.keycloakId, actorRoles: [role], action: 'student.nisn.' + action,
      resourceType: 'student-identity-batch', resourceId: batchId,
      method: action === 'approved' || action === 'rejected' ? 'PATCH' : 'POST',
      path: '/students/identities', statusCode: 200, outcome: 'success', metadata: { count },
    } });
  }

  private async write<T>(run: (tx: Prisma.TransactionClient) => Promise<T>) {
    try {
      return await this.prisma.$transaction(run, { timeout: 15_000 });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && ['P2002', 'P2034'].includes(error.code)) {
        throw new ConflictException('Identitas berubah saat penyimpanan. Muat ulang dan periksa NISN kembali.');
      }
      throw error;
    }
  }

  async save(classId: string, dto: SaveIdentityBatch, user: AuthUser) {
    const initial = await this.authority(this.prisma, user);
    await this.classroom(this.prisma, classId, initial.teacherId);
    return this.write(async tx => {
      await this.lockBatchFlow(tx);
      const existing = await tx.studentIdentityBatch.findUnique({ where: { id: dto.requestId } });
      if (!existing) await this.lockTargets(tx, classId, dto.changes);
      const actor = await this.mutationAuthority(tx, classId, user, initial.permission);
      if (existing) {
        const stored = IdentityBatchHistory.parse(existing.changes).map(({ before: _before, ...change }) => change);
        if (existing.classId !== classId || existing.actorId !== user.keycloakId ||
            existing.reference !== dto.reference || !isDeepStrictEqual(stored, dto.changes)) {
          throw new ConflictException('Referensi penyimpanan sudah dipakai untuk perubahan lain.');
        }
        return { id: existing.id, status: existing.status, count: stored.length };
      }
      const changes = (await this.inspect(tx, classId, dto.changes)).map(({ name: _name, ...row }) => row);
      const applied = !actor.teacherId;
      if (applied) await this.apply(tx, changes);
      const saved = await tx.studentIdentityBatch.create({ data: {
        id: dto.requestId, classId, actorId: user.keycloakId, actorRole: actor.role, reference: dto.reference, changes,
        ...(applied ? { status: 'applied', decidedBy: user.keycloakId, decidedAt: new Date() } : {}),
      } });
      await this.audit(tx, user, actor.role, saved.id, applied ? 'direct' : 'proposed', changes.length);
      return { id: saved.id, status: saved.status, count: changes.length };
    });
  }

  async decide(classId: string, id: string, dto: DecideIdentityBatch, user: AuthUser) {
    const initial = await this.authority(this.prisma, user);
    if (initial.permission !== 'student.update') throw new ForbiddenException('Verifikasi tersedia bagi petugas data yang berizin.');
    return this.write(async tx => {
      await this.lockBatchFlow(tx);
      const batch = await tx.studentIdentityBatch.findFirst({ where: { id, classId, status: 'pending' } });
      if (!batch) throw new ConflictException('Usulan sudah ditangani atau tidak tersedia di rombel ini.');
      const changes = IdentityBatchHistory.parse(batch.changes);
      if (dto.action === 'approve') await this.lockTargets(tx, classId, changes);
      else await tx.$queryRaw(Prisma.sql`SELECT id FROM academic.classes WHERE id = ${classId}::uuid FOR SHARE`);
      const actor = await this.mutationAuthority(tx, classId, user, initial.permission);
      if (dto.action === 'approve') {
        await this.inspect(tx, classId, changes);
        await this.apply(tx, changes);
      }
      const applied = dto.action === 'approve';
      const status = applied ? 'applied' : 'rejected';
      await tx.studentIdentityBatch.update({ where: { id }, data: {
        status, decidedBy: user.keycloakId, decidedAt: new Date(), decisionNote: dto.action === 'reject' ? dto.note : null,
      } });
      await this.audit(tx, user, actor.role, id, applied ? 'approved' : 'rejected', changes.length);
      return { id, status, count: changes.length };
    });
  }
}
