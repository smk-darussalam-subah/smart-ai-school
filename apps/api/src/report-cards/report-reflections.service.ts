import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { AuthUser } from '@smk/auth';
import { Prisma } from '@prisma/client';
import { isDeepStrictEqual } from 'node:util';
import { acquireIdentityMutationLock } from '../common/helpers/identity-mutation-lock';
import { PermissionsService } from '../permissions/permissions.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  parentChoices, parentTopics, parentWriting, REFLECTION_VERSION, reflectionSections, studentWriting,
  supportThemes, validateReflection, type ReflectionKind, type ReflectionSave,
} from './report-reflection-contract';

const submittedSelect = {
  id: true, kind: true, instrumentVersion: true, answers: true, submittedAt: true, supportThemes: true,
  report: { select: {
    studentId: true, studentNameSnapshot: true, classNameSnapshot: true, academicYear: true, semester: true,
  } },
} as const;

type ReflectionFilter = { academicYear: string; semester: number; classId?: string; program?: string; page: number;
  day?: string; question?: number; choice?: string; search?: string; progress?: 'submitted' | 'draft' | 'not-started' };

const dayInSchool = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit' });

@Injectable()
export class ReportReflectionsService {
  constructor(private readonly db: PrismaService, private readonly permissions: PermissionsService) {}

  private async learner(db: Prisma.TransactionClient, user: AuthUser) {
    const actor = await db.user.findUnique({
      where: { keycloakId: user.keycloakId, isActive: true, deletedAt: null },
      select: { id: true, role: true },
    });
    if (!actor || (actor.role !== 'SISWA' && actor.role !== 'ORANG_TUA')) throw new ForbiddenException();
    const kind: ReflectionKind = actor.role === 'SISWA' ? 'student' : 'parent';
    const where: Prisma.ReportCardWhereInput = {
      status: 'distributed', reflectionVersion: REFLECTION_VERSION,
      student: { deletedAt: null, ...(kind === 'student' ? { userId: actor.id } : { parentId: actor.id }) },
    };
    return { id: actor.id, kind, where };
  }

  async inbox(user: AuthUser) {
    const learner = await this.learner(this.db, user);
    const reports = await this.db.reportCard.findMany({
      where: learner.where,
      orderBy: [{ academicYear: 'desc' }, { semester: 'desc' }, { studentId: 'asc' }],
      take: 50,
      select: {
        id: true, studentId: true, studentNameSnapshot: true, classNameSnapshot: true, academicYear: true, semester: true,
        reflections: {
          where: { authorId: learner.id, kind: learner.kind, instrumentVersion: REFLECTION_VERSION },
          select: { submittedAt: true, exemptedAt: true, revision: true, testimonial: { select: { status: true } } },
        },
      },
    });
    return { kind: learner.kind, reports };
  }

  async form(reportId: string, user: AuthUser) {
    const learner = await this.learner(this.db, user);
    const report = await this.db.reportCard.findFirst({
      where: { id: reportId, ...learner.where },
      select: {
        id: true, studentId: true, studentNameSnapshot: true, classNameSnapshot: true, academicYear: true, semester: true,
        reflections: {
          where: { authorId: learner.id, kind: learner.kind, instrumentVersion: REFLECTION_VERSION },
          select: { answers: true, revision: true, submittedAt: true, exemptedAt: true,
            testimonial: { select: { status: true } } },
        },
      },
    });
    if (!report) throw new NotFoundException('Refleksi tidak tersedia');
    const feedbackSent = learner.kind === 'parent' && await this.parentFeedbackSent(
      this.db, learner.id, report.id, report.academicYear, report.semester);
    const otherChildren = learner.kind === 'parent' && await this.db.reportCard.count({
      where: { ...learner.where, studentId: { not: report.studentId }, academicYear: report.academicYear, semester: report.semester },
    });
    return {
      kind: learner.kind, report,
      sections: learner.kind === 'student' ? reflectionSections : [{ label: 'Tentang perkembangan anak', questions: parentChoices }],
      writing: learner.kind === 'student' ? studentWriting : parentWriting,
      ...(learner.kind === 'parent' ? { feedbackSent, otherChildren: Boolean(otherChildren), topics: parentTopics } : {}),
    };
  }

  private async parentFeedbackSent(db: Prisma.TransactionClient, authorId: string, reportId: string, academicYear: string, semester: number) {
    return (await db.reportReflection.count({ where: { authorId, kind: 'parent', submittedAt: { not: null },
      reportId: { not: reportId }, report: { academicYear, semester },
      answers: { path: ['feedback'], string_contains: '' },
    } })) > 0;
  }

  async save(reportId: string, dto: ReflectionSave, user: AuthUser) {
    return this.db.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'rapor:reflection:' + user.keycloakId}))`;
      await acquireIdentityMutationLock(tx);
      const learner = await this.learner(tx, user);
      const report = await tx.reportCard.findFirst({ where: { id: reportId, ...learner.where },
        select: { id: true, academicYear: true, semester: true, classNameSnapshot: true } });
      if (!report) throw new NotFoundException('Refleksi tidak tersedia');
      const identity = { reportId, authorId: learner.id, kind: learner.kind, instrumentVersion: REFLECTION_VERSION };
      const where = { reportId_authorId_kind_instrumentVersion: identity };
      const current = await tx.reportReflection.findUnique({
        where, include: { testimonial: { select: { status: true } } },
      });
      const result = validateReflection(learner.kind, dto.answers);
      if (result.invalid.length || (dto.submit && result.missing.length)) {
        throw new BadRequestException({ message: 'Periksa kembali jawaban refleksi', invalid: result.invalid, missing: result.missing });
      }
      const feedbackPreviouslySent = dto.submit && learner.kind === 'parent' && Boolean(result.payload.feedback) &&
        await this.parentFeedbackSent(tx, learner.id, report.id, report.academicYear, report.semester);
      if (feedbackPreviouslySent) {
        delete result.payload.feedback;
        delete result.payload.topic;
        delete result.payload.homepageConsent;
        delete result.payload.homepageNickname;
        delete result.payload.homepageClass;
      }
      if (current?.submittedAt) {
        if (dto.submit && isDeepStrictEqual(current.answers, result.payload)) {
          return { revision: current.revision, submittedAt: current.submittedAt,
            feedbackPreviouslySent, testimonialStatus: current.testimonial?.status ?? null };
        }
        throw new ConflictException('Refleksi sudah dikirim');
      }
      if (dto.revision !== (current?.revision ?? 0)) {
        if (current && !dto.submit && isDeepStrictEqual(current.answers, result.payload)) {
          return { revision: current.revision, submittedAt: current.submittedAt };
        }
        throw new ConflictException('Draf berubah di perangkat lain. Muat ulang sebelum menyimpan.');
      }
      const { homepageConsent, homepageNickname, homepageClass } = result.payload;
      if (homepageConsent === 'named') {
        const reportClass = report.classNameSnapshot?.trim();
        if (!reportClass || homepageClass !== reportClass) {
          throw new ConflictException('Kelas pada rapor berubah. Muat ulang refleksi sebelum menyimpan.');
        }
        if (dto.submit && !homepageNickname) throw new BadRequestException('Isi panggilan siswa untuk atribusi testimoni');
      }
      const submittedAt = dto.submit ? new Date() : null;
      const saved = await tx.reportReflection.upsert({
        where,
        create: { ...identity, answers: result.payload, submittedAt },
        update: { answers: result.payload, submittedAt, revision: { increment: 1 } },
        select: { id: true, revision: true, submittedAt: true },
      });
      const quote = result.payload.feedback;
      const testimonialStatus = quote && submittedAt && homepageConsent
        ? (await tx.homepageTestimonial.create({ data: {
            reflectionId: saved.id, quote, rating: Number(result.payload.rating),
            consentedAt: submittedAt, changedAt: submittedAt,
          }, select: { status: true } })).status
        : null;
      return { revision: saved.revision, submittedAt: saved.submittedAt, feedbackPreviouslySent, testimonialStatus };
    });
  }

  async sharedParentMessage(reportId: string, user: AuthUser) {
    const learner = await this.learner(this.db, user);
    if (learner.kind !== 'student') throw new ForbiddenException();
    const row = await this.db.reportCard.findFirst({ where: {
      id: reportId, ...learner.where,
      reflections: { some: { kind: 'student', authorId: learner.id, instrumentVersion: REFLECTION_VERSION,
        OR: [{ submittedAt: { not: null } }, { exemptedAt: { not: null } }] } },
    }, select: {
      student: { select: { parentId: true } },
      reflections: { where: { kind: 'parent', instrumentVersion: REFLECTION_VERSION,
        submittedAt: { not: null }, answers: { path: ['shareMessage'], equals: 'yes' },
        author: { isActive: true, deletedAt: null } }, select: { authorId: true, answers: true } },
    } });
    if (!row) throw new NotFoundException();
    const match = row.reflections.find(item => item.authorId === row.student.parentId);
    const answers = match?.answers as Record<string, unknown> | undefined;
    return { message: typeof answers?.message === 'string' ? answers.message : null };
  }

  private async staffScope(db: Prisma.TransactionClient, user: AuthUser, kind: ReflectionKind) {
    const role = await this.permissions.getAuthoritativePrimaryRole(user.keycloakId, db);
    const permission = kind === 'student' ? 'report.reflection.student.read' : 'report.reflection.parent.read';
    if (!role || !await this.permissions.hasFreshPermission(user.keycloakId, permission, db)) {
      throw new ForbiddenException('Izin melihat refleksi tidak berlaku');
    }
    const positions = await this.permissions.getActivePositionCodes(user.keycloakId, undefined, db);
    if (positions.has('KEPALA_SEKOLAH')) return {};
    if (kind === 'parent' && positions.has('WAKA_HUMAS')) return {};
    if (role === 'GURU') {
      const scopes: Prisma.ReportCardWhereInput[] = [];
      if (positions.has('GURU_BK')) scopes.push(await this.bkScope(db, user.keycloakId));
      if (kind === 'parent') {
        const teacher = await db.teacher.findFirst({
          where: { deletedAt: null, user: { keycloakId: user.keycloakId, isActive: true, deletedAt: null } },
          select: { id: true },
        });
        scopes.push(teacher ? {
          class: { teacherId: teacher.id, isActive: true },
          attendance: { path: ['document', 'homeroomTeacherId'], equals: teacher.id },
        } : { id: { in: [] } });
      }
      if (scopes.length) return { OR: scopes };
    }
    throw new ForbiddenException('Penugasan refleksi tidak tersedia');
  }

  private async bkScope(db: Prisma.TransactionClient, keycloakId: string): Promise<Prisma.ReportCardWhereInput> {
    const assignments = await db.teachingAssignment.findMany({
      where: { teacher: { deletedAt: null, user: { keycloakId, isActive: true, deletedAt: null } } },
      select: { academicYear: true, classId: true }, distinct: ['academicYear', 'classId'],
    });
    const byYear = new Map<string, string[]>();
    for (const { academicYear, classId } of assignments) {
      const ids = byYear.get(academicYear) ?? [];
      ids.push(classId);
      byYear.set(academicYear, ids);
    }
    return { OR: [...byYear].map(([academicYear, ids]) => ({
      academicYear, classId: { in: ids }, class: { academicYear },
    })) };
  }

  private async filteredScope(tx: Prisma.TransactionClient, user: AuthUser, kind: ReflectionKind, query: ReflectionFilter) {
    const scope = await this.staffScope(tx, user, kind);
    return { AND: [scope, {
      status: 'distributed', reflectionVersion: REFLECTION_VERSION, academicYear: query.academicYear,
      semester: query.semester, classId: query.classId,
      class: query.program ? { majorCode: query.program } : undefined,
    }] } satisfies Prisma.ReportCardWhereInput;
  }

  async analytics(query: ReflectionFilter, user: AuthUser) {
    return this.db.$transaction(async tx => {
      const where = await this.filteredScope(tx, user, 'student', query);
      const reports = await tx.reportCard.findMany({
        where, take: 2001, orderBy: { id: 'asc' },
        select: { classId: true, class: { select: { name: true, majorCode: true } },
          reflections: { where: { kind: 'student', instrumentVersion: REFLECTION_VERSION },
            select: { submittedAt: true, answers: true, exemptedAt: true, authorId: true, supportThemes: true } },
          student: { select: { userId: true } } },
      });
      if (reports.length > 2000) throw new BadRequestException('Pilih program atau rombel untuk melihat analisis');
      const classes = new Map<string, { id: string; name: string; program: string; total: number;
        submitted: number; draft: number; exempted: number }>();
      const days = new Map<string, number>();
      const themes = new Map(Object.keys(supportThemes).map(theme => [theme, 0]));
      let thematicTotal = 0;
      const questions = new Map(reflectionSections.flatMap(section => section.questions.map(question => [
        question.id, { ...question, counts: Object.fromEntries(question.choices.map(choice => [choice.value, 0])) },
      ] as const)));
      for (const report of reports) {
        const row = classes.get(report.classId) ?? { id: report.classId, name: report.class.name,
          program: report.class.majorCode, total: 0, submitted: 0, draft: 0, exempted: 0 };
        row.total++;
        classes.set(row.id, row);
        const reflection = report.reflections.find(item => item.authorId === report.student.userId);
        if (!reflection) continue;
        if (!reflection.submittedAt) {
          if (reflection.exemptedAt) row.exempted++;
          else if (reflection.answers && typeof reflection.answers === 'object' && Object.keys(reflection.answers).length) row.draft++;
          continue;
        }
        row.submitted++;
        thematicTotal++;
        for (const theme of new Set(reflection.supportThemes)) {
          const count = themes.get(theme);
          if (count !== undefined) themes.set(theme, count + 1);
        }
        const day = dayInSchool.format(reflection.submittedAt);
        days.set(day, (days.get(day) ?? 0) + 1);
        const answers = reflection.answers as Record<string, string>;
        for (const [id, item] of questions) {
          const selected = answers[id];
          if (selected && Object.prototype.hasOwnProperty.call(item.counts, selected)) item.counts[selected]++;
        }
      }
      const trend = [...days].sort(([a], [b]) => a.localeCompare(b)).map(([day, count]) => ({ day, count }));
      const first = trend[0]?.day;
      const last = trend.at(-1)?.day;
      if (first && last) {
        const from = Date.parse(first + 'T00:00:00Z');
        const to = Date.parse(last + 'T00:00:00Z');
        if ((to - from) / 86_400_000 <= 366) {
          trend.length = 0;
          for (let cursor = from; cursor <= to; cursor += 86_400_000) {
            const day = new Date(cursor).toISOString().slice(0, 10);
            trend.push({ day, count: days.get(day) ?? 0 });
          }
        }
      }
      return {
        version: REFLECTION_VERSION,
        thematicTotal,
        themes: Object.entries(supportThemes).map(([id, label]) => ({ id, label, count: themes.get(id) ?? 0 })),
        classes: [...classes.values()].sort((a, b) => a.name.localeCompare(b.name, 'id')),
        trend,
        sections: reflectionSections.map(({ label, questions: items }) => ({
          label, items: items.map(q => questions.get(q.id)!),
        })),
      };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

  async list(kind: ReflectionKind, query: ReflectionFilter, user: AuthUser) {
    return this.db.$transaction(async tx => {
      const reports = await this.filteredScope(tx, user, kind, query);
      const report: Prisma.ReportCardWhereInput = {
        AND: [reports, ...(query.search ? [{ studentNameSnapshot: { contains: query.search, mode: 'insensitive' as const } }] : [])],
      };
      if (kind === 'student' && query.progress && query.progress !== 'submitted') {
        const instrument = { kind, instrumentVersion: REFLECTION_VERSION };
        const started = { ...instrument, submittedAt: null, exemptedAt: null, NOT: { answers: { equals: {} } } };
        const where: Prisma.ReportCardWhereInput = { AND: [report, { reflections: {
          none: { ...instrument, OR: [{ submittedAt: { not: null } }, { exemptedAt: { not: null } }] },
          ...(query.progress === 'draft' ? { some: started } : {}),
        } }, ...(query.progress === 'not-started' ? [{ reflections: { none: started } }] : [])] };
        const [students, total] = await Promise.all([
          tx.reportCard.findMany({ where, select: { id: true, studentNameSnapshot: true, classNameSnapshot: true, academicYear: true },
            orderBy: [{ studentNameSnapshot: 'asc' }, { id: 'asc' }], skip: (query.page - 1) * 25, take: 25 }),
          tx.reportCard.count({ where }),
        ]);
        return { total, records: students.map(({ id, ...student }) => ({ id, submittedAt: null, report: student })) };
      }
      const start = query.day ? new Date(query.day + 'T00:00:00+07:00') : null;
      const where: Prisma.ReportReflectionWhereInput = {
        kind, instrumentVersion: REFLECTION_VERSION, report,
        submittedAt: start ? { gte: start, lt: new Date(start.getTime() + 86_400_000) } : { not: null },
        ...(query.question && query.choice ? { answers: { path: [String(query.question)], equals: query.choice } } : {}),
      };
      const [records, total] = await Promise.all([
        tx.reportReflection.findMany({
          where, select: {
            id: true, submittedAt: true, report: { select: {
              studentNameSnapshot: true, classNameSnapshot: true, academicYear: true,
            } },
          },
          orderBy: [{ submittedAt: 'desc' }, { id: 'asc' }], skip: (query.page - 1) * 25, take: 25,
        }),
        tx.reportReflection.count({ where }),
      ]);
      return { records, total };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

  async detail(id: string, kind: ReflectionKind, user: AuthUser) {
    return this.db.$transaction(async tx => {
      const scope = await this.staffScope(tx, user, kind);
      const result = await tx.reportReflection.findFirst({
        where: { id, kind, submittedAt: { not: null }, report: { AND: [scope, { status: 'distributed' }] } }, select: submittedSelect,
      });
      if (!result) throw new NotFoundException('Kiriman refleksi tidak tersedia');
      const isCounselor = kind === 'student' &&
        (await this.permissions.getActivePositionCodes(user.keycloakId, undefined, tx)).has('GURU_BK');
      const canReviewThemes = isCounselor && !!await tx.reportCard.count({
        where: { reflections: { some: { id: result.id } }, ...await this.bkScope(tx, user.keycloakId) },
      });
      await tx.auditLog.create({
        data: { actorId: user.keycloakId, actorRoles: user.roles, action: 'report.reflection.read',
          resourceId: result.id, resourceType: 'report_reflection', method: 'GET',
          path: '/report-reflections/submissions/:id', statusCode: 200, outcome: 'success',
          metadata: { kind, studentId: result.report.studentId, academicYear: result.report.academicYear, semester: result.report.semester } },
      });
      return { ...result, sections: kind === 'student' ? reflectionSections : [{ label: 'Perkembangan anak', questions: parentChoices }],
        writing: kind === 'student' ? studentWriting : parentWriting,
        themes: kind === 'student' ? supportThemes : null,
        canReviewThemes };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

  async saveThemes(id: string, themes: string[], user: AuthUser) {
    return this.db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM academic.report_reflections WHERE id = ${id}::uuid FOR UPDATE`;
      await acquireIdentityMutationLock(tx);
      const positions = await this.permissions.getActivePositionCodes(user.keycloakId, undefined, tx);
      if (!positions.has('GURU_BK') || !await this.permissions.hasFreshPermission(user.keycloakId, 'report.reflection.student.read', tx)) {
        throw new ForbiddenException('Tema ditinjau oleh BK yang ditugaskan');
      }
      const scope = await this.bkScope(tx, user.keycloakId);
      const where: Prisma.ReportReflectionWhereInput = {
        id, kind: 'student', submittedAt: { not: null }, report: { AND: [scope, { status: 'distributed' }] },
      };
      const current = await tx.reportReflection.findFirst({ where, select: { supportThemes: true } });
      if (!current) throw new NotFoundException('Kiriman refleksi tidak tersedia');
      const ordered = [...themes].sort();
      if (isDeepStrictEqual([...current.supportThemes].sort(), ordered)) return { themes: ordered };
      await tx.reportReflection.updateMany({ where, data: { supportThemes: ordered } });
      await tx.auditLog.create({
        data: { actorId: user.keycloakId, actorRoles: user.roles, action: 'report.reflection.themes',
          resourceId: id, resourceType: 'report_reflection', method: 'PUT',
          path: '/report-reflections/submissions/student/:id/themes', statusCode: 200, outcome: 'success',
          metadata: { count: ordered.length } },
      });
      return { themes: ordered };
    });
  }

  async exempt(reportId: string, kind: ReflectionKind, reason: string, user: AuthUser) {
    return this.db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM academic.report_cards WHERE id = ${reportId}::uuid FOR SHARE`;
      await acquireIdentityMutationLock(tx);
      if (!await this.permissions.hasFreshPermission(user.keycloakId, 'report.review', tx) ||
          !(await this.permissions.getActivePositionCodes(user.keycloakId, undefined, tx)).has('WAKA_KURIKULUM')) {
        throw new ForbiddenException('Pengecualian memerlukan mandat Waka Kurikulum');
      }
      const report = await tx.reportCard.findFirst({
        where: { id: reportId, status: 'distributed', reflectionVersion: REFLECTION_VERSION },
        select: { student: { select: { userId: true, parentId: true } } },
      });
      const id = kind === 'student' ? report?.student.userId : report?.student.parentId;
      if (!id) throw new NotFoundException('Akun pendampingan belum tersedia');
      const actor = await tx.user.findFirst({ where: { id, deletedAt: null, isActive: true,
        role: kind === 'student' ? 'SISWA' : 'ORANG_TUA' }, select: { id: true } });
      if (!actor) throw new NotFoundException('Akun pendampingan tidak aktif');
      const identity = { reportId, authorId: actor.id, kind, instrumentVersion: REFLECTION_VERSION };
      const where = { reportId_authorId_kind_instrumentVersion: identity };
      const current = await tx.reportReflection.findUnique({ where });
      if (current?.submittedAt || current?.exemptedAt) return { granted: Boolean(current.exemptedAt) };
      const exemptedAt = new Date();
      await tx.reportReflection.upsert({ where, create: { ...identity, answers: {}, exemptedAt },
        update: { exemptedAt, revision: { increment: 1 } } });
      await tx.auditLog.create({
        data: { actorId: user.keycloakId, actorRoles: user.roles, action: 'report.reflection.exempt',
          resourceId: reportId, resourceType: 'report', method: 'PUT', path: '/report-reflections/exemption/:reportId',
          statusCode: 200, outcome: 'success', metadata: { kind, reason } },
      });
      return { granted: true };
    });
  }
}
