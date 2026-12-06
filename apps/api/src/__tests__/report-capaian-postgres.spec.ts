import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Reflector } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { Prisma, PrismaClient } from '@prisma/client';
import type { AuthUser } from '@smk/auth';
import { AcademicPeriodService } from '../academic-period/academic-period.service';
import { calculateWeightedFinalScore } from '../common/helpers/grade-final-score.helper';
import { RolesGuard } from '../auth/guards/roles.guard';
import type { NotificationService } from '../notification/notification.service';
import { PermissionGuard } from '../permissions/permissions.guard';
import { PermissionsService } from '../permissions/permissions.service';
import type { PrismaService } from '../prisma/prisma.service';
import { ReportCardsController } from '../report-cards/report-cards.controller';
import { ReportCardsService } from '../report-cards/report-cards.service';
import { reportDescriptions, reportObjectives, reportSubjectScores, SaveReportDescriptionSchema } from '../report-cards/report-descriptions';
import { REPORT_DOCUMENT_VERSION } from '../report-cards/report-readiness';

const url = process.env.CAPAIAN_POSTGRES_PROOF_URL;
if (url && !/^postgresql:\/\/postgres:diis_local_capaian@127\.0\.0\.1:\d+\/diis_capaian_lab\?schema=public$/.test(url)) {
  throw new Error('Gunakan PostgreSQL disposable khusus Capaian.');
}
const proof = url ? describe : describe.skip;
const browserProof = process.env.CAPAIAN_BROWSER_PROOF_DIR;
const year = '2026/2027';
const period = `academicYear=${encodeURIComponent(year)}&semester=1`;
const version = '2026-12-06T00:00:00.000Z';
const subject = 'Administrasi Infrastruktur Jaringan';
const api = '/report-cards/teacher-capaian';
const source = { moduleId: randomUUID(), objectiveIndex: 0, version };

describe('Kontrak deskripsi rapor', () => {
  it('membaca deskripsi lama dan menerima simpan tanpa alasan', () => {
    const legacy = { subject, text: 'Teks lama', reason: 'Rujukan lama', source, updatedAt: version, actorId: randomUUID() };
    expect(reportDescriptions({ document: { descriptions: [legacy] } })).toEqual([legacy]);
    expect(SaveReportDescriptionSchema.safeParse({ subject, text: 'Teks baru', sources: [], expectedUpdatedAt: version }).success).toBe(true);
  });
  it('membedakan TP pertama dan CP, serta menolak rujukan duplikat', () => {
    const input = { subject, text: 'Deskripsi', expectedUpdatedAt: version };
    const cp = { ...source, kind: 'cp' };
    expect(SaveReportDescriptionSchema.safeParse({ ...input, sources: [source, cp] }).success).toBe(true);
    expect(SaveReportDescriptionSchema.safeParse({ ...input, sources: [source, { ...source, kind: 'tp' }] }).success).toBe(false);
    expect(SaveReportDescriptionSchema.safeParse({ ...input, sources: [{ ...cp, objectiveIndex: 1 }] }).success).toBe(false);
    expect(reportObjectives({ tp: ['', 'TP kedua'], cp: 'CP tersedia' })).toMatchObject([
      { kind: 'tp', objectiveIndex: 1 }, { kind: 'cp', objectiveIndex: 0 },
    ]);
  });
  it('memakai rerata komponen tanpa membulatkannya lebih dulu, sama dengan Gradebook', () => {
    expect(calculateWeightedFinalScore(new Map([['uh', [0, 0, 0.02]], ['uts', [90.09]]]))).toBe(45);
  });
  it('membulatkan nilai yang sama pada setiap urutan komponen, termasuk catatan berulang', () => {
    const components: [string, number[]][] =
      [['uh', [74, 74.2]], ['praktik', [75.7]], ['sikap', [74.7]], ['uts', [75]], ['uas', [75]]];
    function permutations<T>(items: T[]): T[][] {
      return items.length < 2 ? [items] : items.flatMap((item, i) =>
        permutations(items.filter((_, index) => index !== i)).map(rest => [item, ...rest]));
    }
    for (const order of permutations(components)) expect(calculateWeightedFinalScore(new Map(order))).toBe(75);
    expect(calculateWeightedFinalScore(new Map([['uas', [75]], ['uts', []], ['uh', [0]]]))).toBe(37.5);
  });
  it('menahan label mapel ganda pada snapshot lama sambil mempertahankan lainnya', () => {
    expect([...reportSubjectScores([
      { subject: 'Mapel ganda', average: 70 }, { subject: 'Mapel sah', average: 0 },
      { subject: 'Mapel ganda', average: 80 }, { subject: 'Mapel ganda', average: 90 },
    ])]).toEqual([['Mapel sah', 0]]);
  });
});

proof('Capaian melalui Nest/Fastify dan PostgreSQL disposable', () => {
  const db = new PrismaClient({ datasourceUrl: url });
  const prisma = db as PrismaService;
  const permissions = new PermissionsService(prisma);
  const service = new ReportCardsService(prisma, new EventEmitter2(), permissions,
    {} as NotificationService, new AcademicPeriodService(prisma, permissions));
  let app: NestFastifyApplication;
  let owner: AuthUser;
  let outsider: AuthUser;
  let learner: AuthUser;
  let reportId: string;
  let pupilId: string;
  let pupilUserId: string;
  let assignmentId: string;
  let gradeId: string;
  let moduleId: string;
  let gradePermission: string;
  let ownerId: string;
  let reportPermission: string;
  const call = (method: 'GET' | 'PATCH', target: string, actor: AuthUser, payload?: object) =>
    app.inject({ method, url: target, headers: { 'x-qa-actor': actor.keycloakId }, ...(payload ? { payload } : {}) });
  const actor = async (role: 'GURU' | 'SISWA', fullName: string) => {
    const row = await db.user.create({ data: { role, fullName, keycloakId: randomUUID(), email: `${randomUUID()}@example.invalid` } });
    return { id: row.id, session: { roles: [role], keycloakId: row.keycloakId, fullName, username: fullName, email: row.email } satisfies AuthUser };
  };
  const save = (value: object) => call('PATCH', `/report-cards/${reportId}/descriptions`, owner, value);
  const options = () => call('GET', `/report-cards/${reportId}/descriptions?context=capaian`, owner);

  beforeAll(async () => {
    const initial = await actor('GURU', 'Guru sintetis');
    const other = await actor('GURU', 'Guru di luar penugasan');
    const first = await actor('SISWA', 'Nadia Sintetis');
    const second = await actor('SISWA', 'Rafi Sintetis');
    owner = initial.session; outsider = other.session; learner = first.session; ownerId = initial.id;
    await db.semester.updateMany({ data: { isActive: false } });
    await db.academicYear.updateMany({ data: { isActive: false } });
    const academic = { code: year, startDate: new Date('2026-07-01'), endDate: new Date('2027-06-30'), isActive: true };
    const yr = await db.academicYear.upsert({ where: { code: year }, create: academic, update: academic });
    const term = { academicYearId: yr.id, number: 1, startDate: new Date('2026-07-01'), endDate: new Date('2026-12-31'), isActive: true };
    await db.semester.upsert({ where: { academicYearId_number: { academicYearId: yr.id, number: 1 } }, create: term, update: term });
    gradePermission = (await db.permission.findUniqueOrThrow({ where: { code: 'academic.grade.read' } })).id;
    reportPermission = (await db.permission.findUniqueOrThrow({ where: { code: 'report.read' } })).id;
    for (const account of [initial, other]) {
      await permissions.grantUserPermission(account.id, gradePermission);
      await permissions.grantUserPermission(account.id, reportPermission);
    }
    const teacher = await db.teacher.create({ data: { userId: initial.id } });
    const stranger = await db.teacher.create({ data: { userId: other.id } });
    const label = randomUUID().slice(0, 5);
    const group = await db.class.create({ data: { name: `XI TKJ 1 QA ${label}`, academicYear: year, grade: 11, majorCode: 'QA' } });
    const group2 = await db.class.create({ data: { name: `XI TKJ 2 QA ${label}`, academicYear: year, grade: 11, majorCode: 'QA' } });
    const register = (userId: string, classId: string) => db.student.create({
      data: { userId, classId, nis: randomUUID().slice(0, 16), joinedAt: new Date('2026-07-13') },
    });
    const [pupil, nextPupil] = await Promise.all([register(first.id, group.id), register(second.id, group2.id)]);
    const assignment = await db.teachingAssignment.create({ data: { teacherId: teacher.id, classId: group.id, academicYear: year, subject } });
    pupilId = pupil.id;
    pupilUserId = first.id;
    assignmentId = assignment.id;
    await db.teachingAssignment.create({ data: { teacherId: teacher.id, classId: group2.id, academicYear: year, subject } });
    const secondSubject = await db.teachingAssignment.create({ data: {
      teacherId: teacher.id, classId: group2.id, academicYear: year, subject: 'Bahasa Indonesia',
    } });
    await db.teachingAssignment.create({ data: { teacherId: stranger.id, classId: group.id, academicYear: year, subject: 'Mapel privat QA' } });
    const formativeModule = await db.lmsModule.create({ data: { teacherId: teacher.id, classId: group.id, subject,
      title: 'KBM jaringan sintetis', academicYear: year, semester: 1 } });
    const formative = await db.assessmentSession.create({ data: { type: 'formatif', title: 'Kuis alamat IP',
      teacherId: teacher.id, classId: group.id, teachingAssignmentId: assignment.id, moduleId: formativeModule.id,
      academicYear: year, semester: 1, questions: [] } });
    gradeId = (await db.grade.create({ data: { studentId: pupil.id, assignmentId: assignment.id, score: 75,
      academicYear: year, semester: 1, type: 'uh', sourceAssessmentSessionId: formative.id, submittedBy: initial.id } })).id;
    await db.grade.create({ data: { studentId: pupil.id, assignmentId: assignment.id, score: 84,
      academicYear: year, semester: 1, type: 'praktik', submittedBy: initial.id } });
    const makeupGrade = await db.grade.create({ data: { studentId: nextPupil.id, assignmentId: secondSubject.id, score: 88,
      academicYear: year, semester: 1, type: 'uas', submittedBy: initial.id } });
    const makeupModule = await db.lmsModule.create({ data: { teacherId: teacher.id, classId: group2.id, subject: secondSubject.subject,
      title: 'KBM Bahasa Indonesia sintetis', academicYear: year, semester: 1 } });
    const makeupSession = await db.assessmentSession.create({ data: { type: 'sumatif', title: 'Susulan Bahasa Indonesia',
      teacherId: teacher.id, classId: group2.id, teachingAssignmentId: secondSubject.id, moduleId: makeupModule.id,
      academicYear: year, semester: 1, questions: [] } });
    const examPackage = await db.examPackage.create({ data: { teacherId: teacher.id,
      subject: secondSubject.subject, title: 'Paket susulan sintetis', version: 1, questions: [] } });
    await db.examSchedule.create({ data: { sessionId: makeupSession.id, packageId: examPackage.id, room: 'Lab QA', roomKey: 'lab-qa',
      opensAt: new Date('2026-12-08T01:00:00Z'), latestEntryAt: new Date('2026-12-08T01:30:00Z'), closesAt: new Date('2026-12-08T02:00:00Z') } });
    await db.examParticipant.create({ data: { sessionId: makeupSession.id, studentId: nextPupil.id,
      makeupSourceGradeId: makeupGrade.id, makeupGradeSnapshot: {
        originalScore: 80, originalGradeVersion: version, kktp: 75, provenance: 'config',
        applied: { rawScore: 96, finalScore: 88, gradeVersion: makeupGrade.updatedAt.toISOString() },
      } } });
    moduleId = (await db.rpp.create({ data: { teacherId: teacher.id, classId: group.id, subject, semester: 1, academicYear: year,
      title: 'Modul jaringan sintetis', status: 'approved',
      body: { cp: 'Mengelola jaringan lokal', tp: ['Menentukan alamat IP', 'Menguji konektivitas'] } } })).id;
    reportId = (await db.reportCard.create({ data: { studentId: pupil.id, classId: group.id, academicYear: year, semester: 1,
      grades: [{ subject, average: 80 }, { subject: 'Mapel privat QA', average: 99 }],
      attendance: { document: { version: REPORT_DOCUMENT_VERSION,
        school: { name: 'SMK Sintetis DIIS', address: 'Alamat sekolah contoh', logoUrl: '/landing/logo-smk.png' },
        descriptions: [{ subject: 'Mapel privat QA', text: 'Teks privat', reason: 'Catatan lama', source: null, updatedAt: version, actorId: outsider.keycloakId }] } },
    } })).id;
    await db.reportCard.create({ data: { studentId: nextPupil.id, classId: group2.id, academicYear: year, semester: 1,
      grades: [{ subject: secondSubject.subject, average: 88 }], attendance: {},
    } });
    const fixture = [owner, outsider, learner];
    const module = await Test.createTestingModule({ controllers: [ReportCardsController],
      providers: [{ provide: ReportCardsService, useValue: service }, { provide: PermissionsService, useValue: permissions }],
    }).compile();
    app = module.createNestApplication<NestFastifyApplication>(new FastifyAdapter(), { logger: false });
    const fastify = app.getHttpAdapter().getInstance();
    fastify.addHook('preHandler', async request => {
      const qaViewer = browserProof ? request.headers['x-diis-browser-fixture'] : undefined;
      (request as typeof request & { user?: AuthUser }).user = qaViewer === 'owner' ? owner :
        qaViewer === 'learner' ? learner :
          fixture.find(session => session.keycloakId === request.headers['x-qa-actor']);
    });
    if (browserProof) {
      fastify.get('/qa-capaian', (_request, reply) => reply.type('text/html').send(
        '<!doctype html><html lang="id"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>QA lokal DIIS</title><link rel="stylesheet" href="/qa-capaian.css"><div id="root"></div><script src="/qa-capaian.js"></script></html>',
      ));
      fastify.get('/qa-capaian.js', (_request, reply) => reply.type('text/javascript').send(readFileSync(join(browserProof, 'browser.js'))));
      fastify.get('/qa-capaian.css', (_request, reply) => reply.type('text/css').send(readFileSync(join(browserProof, 'browser.css'))));
      fastify.get('/landing/logo-smk.png', (_request, reply) => reply.type('image/png').send(
        readFileSync(join(process.cwd(), '../web/public/landing/logo-smk.png'))));
    }
    const reflector = app.get(Reflector);
    app.useGlobalGuards(new RolesGuard(reflector, permissions), new PermissionGuard(reflector, permissions));
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  }, 30000);

  afterAll(async () => { await app?.close(); await db.$disconnect(); });

  it('membatasi rombel dan data siswa untuk Guru Mapel tanpa perwalian', async () => {
    const response = await call('GET', `${api}?${period}`, owner);
    expect(response.statusCode).toBe(200);
    expect(response.json().groups).toHaveLength(2);
    expect(response.json().groups[0].students[0].cells).toEqual([
      { subject, assignmentId: expect.any(String), score: 80, componentCount: 2,
        reportScore: 80, description: null },
    ]);
    expect(response.json().groups[1].students[0].cells[0].score).toBeNull();
    expect(response.json().groups[1].students[0].cells[1]).toMatchObject({ subject: 'Bahasa Indonesia', score: 88 });
    expect(response.payload).not.toContain('Mapel privat QA');
    expect((await call('GET', `${api}?${period}&classId=${randomUUID()}`, owner)).statusCode).toBe(403);
    expect((await call('GET', `${api}?${period}`, learner)).statusCode).toBe(403);
    expect((await call('GET', `${api}?academicYear=invalid&semester=8`, owner)).statusCode).toBe(400);
  });

  it('membaca rincian nilai dan sumber sesuai siswa–penugasan, dengan penolakan lintas penugasan', async () => {
    const target = `${api}/detail?${period}&assignmentId=${assignmentId}&studentId=${pupilId}`;
    const response = await call('GET', target, owner);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      score: 80,
      components: expect.arrayContaining([{ type: 'uh', score: 75, count: 1 }, { type: 'praktik', score: 84, count: 1 }]),
      records: expect.arrayContaining([expect.objectContaining({ type: 'uh', score: 75, title: 'Kuis alamat IP', makeup: false }),
        expect.objectContaining({ type: 'praktik', score: 84, title: null, makeup: false })]),
    });
    expect((await call('GET', target, outsider)).statusCode).toBe(403);
    expect((await call('GET', target, learner)).statusCode).toBe(403);
    expect((await call('GET', target.replace(pupilId, randomUUID()), owner)).statusCode).toBe(403);
  });

  it('menampilkan asal susulan hanya ketika snapshot cocok dengan versi nilai efektif', async () => {
    const recap = (await call('GET', `${api}?${period}`, owner)).json();
    const student = recap.groups[1].students[0];
    const assignment = student.cells.find((cell: { subject: string }) => cell.subject === 'Bahasa Indonesia');
    const target = `${api}/detail?${period}&assignmentId=${assignment.assignmentId}&studentId=${student.id}`;
    const response = await call('GET', target, owner);
    expect(response.json().records).toEqual([expect.objectContaining({ score: 88, makeup: true, title: 'Susulan Bahasa Indonesia' })]);
    const { id } = response.json().records[0];
    const saved = await db.grade.findUniqueOrThrow({ where: { id } });
    await db.grade.update({ where: { id }, data: { score: 89 } });
    try {
      expect((await call('GET', target, owner)).json().records)
        .toEqual([expect.objectContaining({ score: 89, makeup: false, title: null })]);
    } finally {
      await db.grade.update({ where: { id }, data: { score: saved.score, updatedAt: saved.updatedAt } });
    }
  });

  it('mengeluarkan riwayat nilai dari rombel aktif yang sudah ditinggalkan siswa', async () => {
    const recap = (await call('GET', `${api}?${period}`, owner)).json();
    const target = `${api}/detail?${period}&assignmentId=${assignmentId}&studentId=${pupilId}`;
    const snapshot = await db.reportCard.findUniqueOrThrow({ where: { id: reportId } });
    const preview = () => call('GET', `${api}/preview?reportId=${reportId}&version=${encodeURIComponent(snapshot.updatedAt.toISOString())}`, owner);
    const body = { subject, text: 'Jangan tersimpan.', expectedUpdatedAt: snapshot.updatedAt.toISOString(), sources: [] };
    const audit = { resourceId: reportId, action: 'report.description.update' };
    const before = await db.auditLog.count({ where: audit });
    await db.student.update({ where: { id: pupilId }, data: { classId: recap.groups[1].id } });
    try {
      expect((await call('GET', target, owner)).statusCode).toBe(403);
      expect((await preview()).statusCode).toBe(403);
      expect((await options()).statusCode).toBe(403);
      expect((await save(body)).statusCode).toBe(403);
      const shifted = (await call('GET', `${api}?${period}`, owner)).json();
      expect(shifted.groups[0].students).toEqual([]);
      expect(shifted.groups[1].students.find((student: { id: string }) => student.id === pupilId))
        .toMatchObject({ report: null, cells: [{ score: null }, { score: null }] });
    } finally {
      await db.student.update({ where: { id: pupilId }, data: { classId: recap.groups[0].id } });
    }
    for (const [disable, restore] of [
      [() => db.student.update({ where: { id: pupilId }, data: { status: 'inactive' } }),
        () => db.student.update({ where: { id: pupilId }, data: { status: 'active' } })],
      [() => db.user.update({ where: { id: pupilUserId }, data: { isActive: false } }),
        () => db.user.update({ where: { id: pupilUserId }, data: { isActive: true } })],
    ] as const) {
      await disable();
      try {
        expect((await preview()).statusCode).toBe(403);
        expect((await options()).statusCode).toBe(403);
        expect((await save(body)).statusCode).toBe(403);
      } finally { await restore(); }
    }
    expect((await preview()).statusCode).toBe(200);
    expect((await options()).statusCode).toBe(200);
    expect(await db.reportCard.findUniqueOrThrow({ where: { id: reportId } })).toEqual(snapshot);
    expect(await db.auditLog.count({ where: audit })).toBe(before);
  });

  it('menolak simpan yang menunggu perpindahan rombel dalam transaksi berbeda', async () => {
    const recap = (await call('GET', `${api}?${period}`, owner)).json();
    const snapshot = await db.reportCard.findUniqueOrThrow({ where: { id: reportId } });
    const audit = { resourceId: reportId, action: 'report.description.update' };
    const before = await db.auditLog.count({ where: audit });
    const startMove = async () => {
      let waiting: Promise<Awaited<ReturnType<typeof save>>> | undefined;
      await db.$transaction(async tx => {
        const [holder] = await tx.$queryRaw<{ pid: number }[]>(Prisma.sql`SELECT pg_backend_pid() AS pid`);
        await tx.$queryRaw(Prisma.sql`SELECT id FROM student.students WHERE id = ${pupilId}::uuid FOR UPDATE`);
        waiting = Promise.resolve(save({ subject, text: 'Tidak boleh lolos balapan.', expectedUpdatedAt: snapshot.updatedAt.toISOString(), sources: [] }));
        for (let attempt = 0; attempt < 100; attempt++) {
          const [state] = await db.$queryRaw<{ waiting: boolean }[]>(Prisma.sql`
            SELECT EXISTS (SELECT FROM pg_stat_activity
              WHERE ${holder!.pid}::int = ANY(pg_blocking_pids(pid)) AND query LIKE '%FOR SHARE OF s, u%') AS waiting
          `);
          if (state?.waiting) {
            await tx.student.update({ where: { id: pupilId }, data: { classId: recap.groups[1].id } });
            return;
          }
          await delay(25);
        }
        throw new Error('Simpan belum mengantre pada kunci penempatan.');
      }, { timeout: 10_000 });
      return waiting;
    };
    try {
      expect((await startMove())?.statusCode).toBe(403);
    } finally {
      await db.student.update({ where: { id: pupilId }, data: { classId: recap.groups[0].id } });
    }
    expect(await db.reportCard.findUniqueOrThrow({ where: { id: reportId } })).toEqual(snapshot);
    expect(await db.auditLog.count({ where: audit })).toBe(before);
  }, 12_000);

  it('mempertahankan pembacaan snapshot historis ketika siswa pindah', async () => {
    const recap = (await call('GET', `${api}?${period}`, owner)).json();
    const historical = await db.reportCard.create({ data: {
      studentId: pupilId, classId: recap.groups[0].id, academicYear: year, semester: 2, status: 'published', publishedAt: new Date(version),
      grades: [{ subject, average: 74.9 }], attendance: {}, updatedAt: new Date(version),
    } });
    await db.student.update({ where: { id: pupilId }, data: { classId: recap.groups[1].id } });
    try {
      const target = `${api}/preview?reportId=${historical.id}&version=${encodeURIComponent(version)}`;
      const archived = await call('GET', target, owner);
      expect(archived.statusCode).toBe(200);
      expect(archived.json()).toMatchObject({ version, status: 'published', subjects: [{ subject, score: 74.9 }] });
      expect((await call('GET', target, outsider)).statusCode).toBe(403);
      expect(await db.reportCard.findUniqueOrThrow({ where: { id: historical.id } })).toEqual(historical);
    } finally {
      await db.student.update({ where: { id: pupilId }, data: { classId: recap.groups[0].id } });
    }
  });
  it('simpan beberapa TP/CP tanpa alasan dan pratinjau tidak membocorkan mapel lain', async () => {
    const read = await options();
    expect(read.statusCode).toBe(200);
    const snapshot = read.json();
    const [data] = snapshot.subjects;
    expect(data.options).toHaveLength(3);
    const edited = await save({
      subject, text: 'Hasil belajar tergolong baik.', expectedUpdatedAt: snapshot.updatedAt,
      expectedGradeRevision: data.gradebook.revision, sources: data.options.map(({ title: _title, text: _text, ...item }: Record<string, string>) => item),
    });
    expect(edited.statusCode).toBe(200);
    const preview = await call('GET', `${api}/preview?reportId=${reportId}&version=${encodeURIComponent(edited.json().updatedAt)}`, owner);
    expect(preview.statusCode).toBe(200);
    expect(preview.json().subjects).toEqual([{ subject, score: 80, description: 'Hasil belajar tergolong baik.' }]);
    const saved = await db.reportCard.findUniqueOrThrow({ where: { id: reportId } });
    expect(reportDescriptions(saved.attendance).find(row => row.subject === subject)?.sources).toHaveLength(3);
    expect(Number((await db.grade.findUniqueOrThrow({ where: { id: gradeId } })).score)).toBe(75);
    expect((await call('GET', `${api}/preview?reportId=${reportId}&version=${encodeURIComponent(snapshot.updatedAt)}`, owner)).statusCode).toBe(409);
    expect((await save({ subject: 'Mapel privat QA', text: 'Upaya lintas mapel', expectedUpdatedAt: edited.json().updatedAt, sources: [] })).statusCode).toBe(403);
  });
  it('menolak versi sumber lama dan nilai yang telah berubah tanpa mutasi', async () => {
    const old = (await options()).json();
    const gradeRevision = old.subjects[0].gradebook.revision;
    const body = { subject, text: 'Versi kedaluwarsa', expectedUpdatedAt: old.updatedAt, expectedGradeRevision: gradeRevision, sources: [] };
    const module = await db.rpp.findUniqueOrThrow({ where: { id: moduleId } });
    await db.rpp.update({ where: { id: moduleId }, data: { title: 'Modul revisi', updatedAt: new Date(module.updatedAt.getTime() + 2000) } });
    expect((await save({ ...body, sources: [{ ...source, moduleId, version: module.updatedAt.toISOString() }] })).statusCode).toBe(409);
    await db.grade.update({ where: { id: gradeId }, data: { score: 81 } });
    expect((await save(body)).statusCode).toBe(409);
    await db.grade.update({ where: { id: gradeId }, data: { score: 75 } });
    expect((await options()).json().updatedAt).toBe(old.updatedAt);
  });
  (browserProof ? it : it.skip)('replay browser membuka, menyimpan, menampilkan kembali, dan menolak pengguna di luar kewenangan', async () => {
    await app.listen(0, '127.0.0.1');
    const { stdout } = await promisify(execFile)(process.execPath, [
      join(browserProof!, 'browser-verify.cjs'), await app.getUrl(),
    ], { timeout: 125_000 });
    expect(stdout).toContain('Kontrol Chrome lulus');
    const stored = await db.reportCard.findUniqueOrThrow({ where: { id: reportId } });
    expect(reportDescriptions(stored.attendance).find(item => item.subject === subject)?.text).toContain('tergolong baik');
  }, 135_000);
  it('memakai nilai 75 pada rekap, rincian, opsi editor, dan cuplikan di batas KKTP', async () => {
    const recap = (await call('GET', `${api}?${period}`, owner)).json();
    const group = recap.groups[1];
    const student = group.students[0];
    const { assignmentId: secondAssignment, subject: name } = student.cells.find((cell: { subject: string }) => cell.subject === 'Bahasa Indonesia');
    const { id } = student.report;
    const base = { assignmentId: secondAssignment, studentId: student.id, academicYear: year, semester: 1 };
    await db.grade.updateMany({ where: base, data: { score: 75 } });
    await db.grade.createMany({ data: ([
      ['uts', 75], ['sikap', 74.7], ['praktik', 75.7], ['uh', 74.2], ['uh', 74],
    ] as const).map(([type, score]) => ({ ...base, type, score, submittedBy: ownerId })) });
    const threshold = { subject: name, academicYear: year, semester: 1 };
    await db.kktpConfig.upsert({
      where: { subject_academicYear_semester: threshold },
      create: { ...threshold, kktp: 75 }, update: { kktp: 75 },
    });
    const grades = await service['buildGradeSnapshot'](db, student.id, group.id, year, 1);
    expect(grades).toEqual([expect.objectContaining({ subject: name, average: 75, kktp: 75 })]);
    await db.reportCard.update({ where: { id }, data: { grades: grades.map(grade => ({ ...grade })) } });
    const detail = `${api}/detail?${period}&assignmentId=${secondAssignment}&studentId=${student.id}`;
    expect((await call('GET', detail, owner)).json()).toMatchObject({ score: 75 });
    expect((await call('GET', `${api}?${period}&classId=${group.id}`, owner)).json().groups[0].students[0].cells)
      .toContainEqual(expect.objectContaining({ subject: name, score: 75, reportScore: 75 }));
    const scopedOptions = (await call('GET', `/report-cards/${id}/descriptions?context=capaian`, owner)).json();
    expect(scopedOptions.subjects).toEqual([expect.objectContaining({ subject: name, score: 75, gradebook: expect.objectContaining({ score: 75 }) })]);
    const saved = await call('PATCH', `/report-cards/${id}/descriptions`, owner, {
      subject: name, text: 'Deskripsi di batas KKTP.', expectedUpdatedAt: scopedOptions.updatedAt,
      expectedGradeRevision: scopedOptions.subjects[0].gradebook.revision, sources: [],
    });
    expect(saved.statusCode).toBe(200);
    const preview = await call('GET', `${api}/preview?reportId=${id}&version=${encodeURIComponent(saved.json().updatedAt)}`, owner);
    expect(preview.json().subjects).toEqual([{ subject: name, score: 75, description: 'Deskripsi di batas KKTP.' }]);
    if (browserProof) {
      const { stdout } = await promisify(execFile)(process.execPath, [
        join(browserProof, 'browser-verify.cjs'), await app.getUrl(), '--boundary',
      ], { timeout: 60_000 });
      expect(stdout).toContain('Kontrol KKTP lulus');
    }
  }, 65_000);
  it('menahan salinan simpan yang bersaing dan memeriksa ulang izin', async () => {
    const old = (await options()).json();
    const body = { subject, text: 'Teks terkonfirmasi.', expectedUpdatedAt: old.updatedAt,
      expectedGradeRevision: old.subjects[0].gradebook.revision, sources: [] };
    const results = await Promise.all([save(body), save(body)]);
    expect(results.map(item => item.statusCode).sort()).toEqual([200, 409]);
    const updated = (await options()).json();
    await permissions.revokeUserPermission(ownerId, reportPermission);
    const denied = await save({ ...body, expectedUpdatedAt: updated.updatedAt });
    expect(denied.statusCode).toBe(403);
    const recap = await call('GET', `${api}?${period}`, owner);
    expect(recap.json().canReadReport).toBe(false);
    expect(recap.payload).not.toContain('Teks terkonfirmasi.');
  });
});
