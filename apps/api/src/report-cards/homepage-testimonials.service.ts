import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { AuthUser } from '@smk/auth';
import { Prisma } from '@prisma/client';
import { acquireIdentityMutationLock, assertFreshMutationAuthority } from '../common/helpers/identity-mutation-lock';
import { PermissionsService } from '../permissions/permissions.service';
import { PrismaService } from '../prisma/prisma.service';
import { readTestimonialAttribution } from './report-reflection-contract';

export const testimonialStatuses = ['pending', 'published', 'declined', 'withdrawn'] as const;
type TestimonialStatus = typeof testimonialStatuses[number];
const permission = 'school.testimonial.moderate';
const editors = ['WAKA_HUMAS'] as const;
const pageSize = 20;
const activeSource = {
  kind: 'parent',
  submittedAt: { not: null },
  author: { role: 'ORANG_TUA', isActive: true, deletedAt: null },
  report: { status: 'distributed', student: { deletedAt: null } },
} satisfies Prisma.ReportReflectionWhereInput;

@Injectable()
export class HomepageTestimonialsService {
  constructor(private readonly db: PrismaService, private readonly permissions: PermissionsService) {}

  async listPublished() {
    const rows = await this.db.homepageTestimonial.findMany({
      where: { status: 'published', rating: { gte: 4, lte: 5 }, publishedAt: { not: null }, reflection: activeSource },
      orderBy: [{ publishedAt: 'desc' }, { reflectionId: 'asc' }],
      take: 4,
      select: { quote: true, rating: true, reflection: { select: { answers: true } } },
    });
    return rows.map(({ quote, rating, reflection }) => {
      const attribution = readTestimonialAttribution(reflection.answers);
      return attribution ? { quote, rating, attribution } : { quote, rating };
    });
  }

  async listForEditorial(user: AuthUser, status: TestimonialStatus, page: number) {
    return this.db.$transaction(async tx => {
      const positions = await this.permissions.getActivePositionCodes(user.keycloakId, undefined, tx);
      if (!positions.has('WAKA_HUMAS') || !await this.permissions.hasFreshPermission(user.keycloakId, permission, tx)) {
        throw new ForbiddenException('Izin Editorial Beranda tidak berlaku');
      }
      const rows = await tx.homepageTestimonial.findMany({
        where: { status, reflection: activeSource },
        orderBy: [{ changedAt: 'desc' }, { reflectionId: 'asc' }],
        skip: (page - 1) * pageSize, take: pageSize + 1,
        select: { reflectionId: true, quote: true, rating: true, changedAt: true, reflection: { select: { answers: true } } },
      });
      const items = rows.slice(0, pageSize).map(({ reflection, ...row }) => ({
        ...row, attribution: readTestimonialAttribution(reflection.answers),
      }));
      return { items, hasMore: rows.length > pageSize };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

  async moderate(id: string, status: 'published' | 'declined', expected: 'pending' | 'published', user: AuthUser) {
    return this.db.$transaction(async tx => {
      await tx.$queryRaw`SELECT reflection_id FROM school.homepage_testimonials WHERE reflection_id = ${id}::uuid FOR UPDATE`;
      await assertFreshMutationAuthority(tx, this.permissions, user.keycloakId, permission, [], editors);
      const row = await tx.homepageTestimonial.findFirst({ where: { reflectionId: id, reflection: activeSource },
        select: { status: true } });
      if (!row) throw new NotFoundException('Testimoni tidak tersedia');
      if (row.status === status) return { status };
      if (row.status !== expected) throw new ConflictException('Status testimoni sudah berubah. Muat daftar terbaru.');
      return this.transition(tx, id, status, user);
    });
  }

  async withdraw(reportId: string, user: AuthUser) {
    return this.db.$transaction(async tx => {
      const owned = { kind: 'parent', reportId, author: { keycloakId: user.keycloakId, role: 'ORANG_TUA' as const,
        isActive: true, deletedAt: null } };
      const row = await tx.homepageTestimonial.findFirst({
        where: { reflection: owned }, select: { reflectionId: true },
      });
      if (!row) throw new NotFoundException('Persetujuan testimoni tidak ditemukan');
      const id = row.reflectionId;
      await tx.$queryRaw`SELECT reflection_id FROM school.homepage_testimonials WHERE reflection_id = ${id}::uuid FOR UPDATE`;
      await acquireIdentityMutationLock(tx);
      const current = await tx.homepageTestimonial.findFirst({ where: { reflectionId: id, reflection: owned },
        select: { status: true } });
      if (!current) throw new NotFoundException('Persetujuan testimoni tidak ditemukan');
      if (current.status === 'withdrawn') return { status: 'withdrawn' as const };
      return this.transition(tx, id, 'withdrawn', user);
    });
  }

  private async transition<T extends 'published' | 'declined' | 'withdrawn'>(
    tx: Prisma.TransactionClient, id: string, status: T, user: AuthUser,
  ) {
    const now = new Date();
    await tx.homepageTestimonial.update({
      where: { reflectionId: id }, data: { status, changedAt: now, publishedAt: status === 'published' ? now : null },
    });
    await tx.auditLog.create({ data: {
      actorId: user.keycloakId, actorRoles: user.roles, action: `school.testimonial.${status}`,
      resourceType: 'homepage_testimonial', resourceId: id, method: 'PUT',
      path: status === 'withdrawn' ? '/homepage-testimonials/mine/:reportId' : '/homepage-testimonials/editorial/:id',
      statusCode: 200, outcome: 'success',
    } });
    return { status };
  }
}
