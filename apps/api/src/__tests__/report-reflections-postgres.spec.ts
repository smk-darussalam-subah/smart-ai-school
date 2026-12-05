import { EventEmitter2 } from '@nestjs/event-emitter';
import { PrismaClient } from '@prisma/client';
import type { AuthUser } from '@smk/auth';
import { randomUUID } from 'node:crypto';
import { AcademicPeriodService } from '../academic-period/academic-period.service';
import type { NotificationService } from '../notification/notification.service';
import { PermissionsService } from '../permissions/permissions.service';
import type { PrismaService } from '../prisma/prisma.service';
import { REFLECTION_VERSION, parentChoices, reflectionSections, studentWriting } from '../report-cards/report-reflection-contract';
import { ReportCardsService } from '../report-cards/report-cards.service';
import { ReportReflectionsService } from '../report-cards/report-reflections.service';
import { ReportSemesterService } from '../report-cards/report-semester.service';
import { buildSkillPassports } from '../report-cards/report-skill-passport';

const url = process.env.REPORT_REFLECTION_PROOF_URL;
if (url && !/^postgresql:\/\/postgres:diis_synthetic_local@127\.0\.0\.1:\d+\/diis_rapor(?:_upgrade_final|_final|_schedule)?\?schema=public$/.test(url)) {
  throw Error('Dedicated disposable database only');
}
const proof = url ? describe : describe.skip;

proof('Refleksi Rapor pada PostgreSQL disposable', () => {
  const db = new PrismaClient({ datasourceUrl: url });
  const prisma = db as PrismaService;
  const permissions = new PermissionsService(prisma);
  const reflection = new ReportReflectionsService(prisma, permissions);
  const reports = new ReportCardsService(prisma, new EventEmitter2(), permissions,
    {} as NotificationService, new AcademicPeriodService(prisma, permissions));
  const semesterService = new ReportSemesterService(prisma, permissions, reports);
  let parent: AuthUser;
  let student: AuthUser;
  let homeroom: AuthUser;
  let outsider: AuthUser;
  let principal: AuthUser;
  let counselor: AuthUser;
  let counselorTeacherId: string;
  let counselorAppointment: string;
  let humas: AuthUser;
  let curriculum: AuthUser;
  let curriculumAppointment: string;
  let groupId: string;
  let teacherId: string;
  let teacherUserId: string;
  let humasAppointment: string;
  const appointments: string[] = [];
  let pupilId: string;
  let first: string;
  let second: string;
  const find = { page: 1, limit: 20 };
  const studentAnswers = Object.fromEntries([
    ...reflectionSections.flatMap(group => group.questions.map(q => [q.id, 'A'])),
    ...studentWriting.map(q => [q.id, 'Kemajuan sintetis']),
  ]);
  const parentAnswers = Object.fromEntries(parentChoices.map(question => [question.id, '1']));

  async function actor(role: 'GURU' | 'SISWA' | 'ORANG_TUA') {
    const id = randomUUID();
    const row = await db.user.create({ data: { keycloakId: randomUUID(), email: `${id}@example.invalid`, fullName: role, role } });
    return { id: row.id, auth: { keycloakId: row.keycloakId, username: row.fullName, fullName: row.fullName,
      email: row.email, roles: [role] } satisfies AuthUser };
  }

  beforeAll(async () => {
    const guardian = await actor('ORANG_TUA');
    parent = guardian.auth;
    const teacher = await actor('GURU');
    teacherUserId = teacher.id;
    homeroom = teacher.auth;
    outsider = (await actor('GURU')).auth;
    await db.academicYear.updateMany({ where: { code: { not: '2026/2027' }, isActive: true }, data: { isActive: false } });
    const year = await db.academicYear.upsert({ where: { code: '2026/2027' }, update: { isActive: true },
      create: { code: '2026/2027', startDate: new Date('2026-07-01'), endDate: new Date('2027-06-30'), isActive: true } });
    await db.semester.updateMany({ where: { isActive: true, academicYearId: { not: year.id } }, data: { isActive: false } });
    await db.semester.upsert({
      where: { academicYearId_number: { academicYearId: year.id, number: 1 } }, update: { isActive: true },
      create: { academicYearId: year.id, number: 1, startDate: new Date('2026-07-01'),
        endDate: new Date('2026-12-31'), isActive: true },
    });
    async function appointment(code: 'WAKA_HUMAS' | 'KEPALA_SEKOLAH' | 'WAKA_KURIKULUM' | 'GURU_BK') {
      const person = await actor('GURU');
      const position = await db.position.findUniqueOrThrow({ where: { code } });
      const staff = await db.staff.create({ data: { userId: person.id, employmentStatus: 'GTY' } });
      const assignment = await db.appointment.create({ data: { staffId: staff.id, positionId: position.id,
        academicYearId: year.id, status: 'ACTIVE', effectiveFrom: new Date('2026-07-01'), effectiveUntil: new Date('2027-06-30') } });
      appointments.push(assignment.id);
      return { auth: person.auth, id: assignment.id, userId: person.id };
    }
    principal = (await appointment('KEPALA_SEKOLAH')).auth;
    const planner = await appointment('WAKA_KURIKULUM');
    curriculum = planner.auth;
    curriculumAppointment = planner.id;
    const community = await appointment('WAKA_HUMAS');
    humas = community.auth;
    humasAppointment = community.id;
    const bk = await appointment('GURU_BK');
    counselor = bk.auth;
    counselorAppointment = bk.id;
    counselorTeacherId = (await db.teacher.create({ data: { userId: bk.userId } })).id;
    const wali = await db.teacher.create({ data: { userId: teacher.id } });
    teacherId = wali.id;
    const group = await db.class.create({ data: { name: 'QA ' + randomUUID().slice(0, 8),
      academicYear: '2026/2027', teacherId: wali.id, grade: 10, majorCode: 'QA' } });
    groupId = group.id;
    await db.teachingAssignment.create({ data: { teacherId: counselorTeacherId, classId: group.id,
      academicYear: year.code, subject: 'BK sintetis' } });
    for (let i = 0; i < 2; i++) {
      const pupil = await actor('SISWA');
      const row = await db.student.create({ data: { userId: pupil.id, parentId: guardian.id,
        nis: randomUUID().slice(0, 16), classId: group.id, joinedAt: new Date('2026-07-13') } });
      const report = await db.reportCard.create({ data: { studentId: row.id, classId: group.id, academicYear: '2026/2027',
        semester: 1, status: 'distributed', studentNameSnapshot: i === 0 ? 'Peserta Satu' : 'Peserta Dua',
        grades: [{ subject: 'Bahasa Indonesia', average: 85, count: 1, byType: { uas: 85 }, kktp: 75, kktpProvenance: 'config' }],
        attendance: { document: { version: 1, homeroomTeacherId: wali.id } },
        reflectionVersion: REFLECTION_VERSION } });
      if (i === 0) { student = pupil.auth; first = report.id; pupilId = row.id; }
      else second = report.id;
    }
  });
  afterAll(async () => {
    if (appointments.length) await db.appointment.updateMany({
      where: { id: { in: appointments }, status: 'ACTIVE' }, data: { status: 'ENDED' },
    });
    await db.$disconnect();
  });

  it('menahan isi rapor dan kiriman 52/53, lalu menerima satu kiriman siswa untuk membuka rapornya', async () => {
    expect((await reports.findAll(find, student)).total).toBe(0);
    await expect(reports.findOfficialSections(pupilId, '2026/2027', 1, student)).rejects.toMatchObject({ status: 403 });
    await expect(reflection.save(first, { revision: 0, submit: true, answers: { ...studentAnswers, '53': '  ' } }, student))
      .rejects.toMatchObject({ status: 400 });
    const [a, b] = await Promise.all([
      reflection.save(first, { revision: 0, submit: true, answers: studentAnswers }, student),
      reflection.save(first, { revision: 0, submit: true, answers: studentAnswers }, student),
    ]);
    expect(a).toEqual(b);
    expect(await db.reportReflection.count({ where: { reportId: first, kind: 'student' } })).toBe(1);
    expect((await reports.findAll(find, student)).total).toBe(1);
    expect((await reports.findOfficialSections(pupilId, '2026/2027', 1, student)).development.academic).toBe('Baik');
    expect((await reports.findAll(find, parent)).total).toBe(0);
    await expect(reflection.form(second, student)).rejects.toMatchObject({ status: 404 });
  });

  it('membatasi kiriman orang tua ke anak dan wali kelasnya tanpa membuka jawaban siswa', async () => {
    const withMessage = { ...parentAnswers, message: 'Terus berlatih.', shareMessage: 'yes',
      feedback: 'Perbanyak latihan praktik.', topic: 'Pembelajaran dan praktik' };
    await reflection.save(first, { revision: 0, submit: true, answers: withMessage }, parent);
    expect((await reports.findAll(find, parent)).data.map(row => row.id)).toEqual([first]);
    const submission = await db.reportReflection.findFirstOrThrow({ where: { reportId: first, kind: 'parent' } });
    expect((await reflection.detail(submission.id, 'parent', homeroom)).answers).toEqual(withMessage);
    await expect(reflection.detail(submission.id, 'parent', outsider)).rejects.toMatchObject({ status: 404 });
    await expect(reflection.detail(submission.id, 'student', homeroom)).rejects.toMatchObject({ status: 403 });
    expect(await reflection.sharedParentMessage(first, student)).toEqual({ message: withMessage.message });
    const secondAnswers = { ...parentAnswers, feedback: 'Masukan umum kedua.' };
    const once = await reflection.save(second, { revision: 0, submit: true, answers: secondAnswers }, parent);
    expect(once).toMatchObject({ feedbackPreviouslySent: true });
    expect(await reflection.save(second, { revision: 0, submit: true, answers: secondAnswers }, parent)).toEqual(once);
    expect((await db.reportReflection.findFirstOrThrow({ where: { reportId: second, kind: 'parent' } })).answers).toEqual(parentAnswers);
  });
  it('KS membaca kedua jenis refleksi, Waka Humas hanya kiriman keluarga selama mandat aktif', async () => {
    const studentSubmission = await db.reportReflection.findFirstOrThrow({ where: { reportId: first, kind: 'student' } });
    const parentSubmission = await db.reportReflection.findFirstOrThrow({ where: { reportId: first, kind: 'parent' } });
    expect((await reflection.detail(studentSubmission.id, 'student', principal)).answers).toEqual(studentAnswers);
    expect((await reflection.detail(parentSubmission.id, 'parent', principal)).answers).toMatchObject(parentAnswers);
    expect((await reflection.detail(parentSubmission.id, 'parent', humas)).answers).toMatchObject(parentAnswers);
    await expect(reflection.detail(studentSubmission.id, 'student', humas)).rejects.toMatchObject({ status: 403 });
    await db.appointment.update({ where: { id: humasAppointment }, data: { status: 'ENDED' } });
    await expect(reflection.detail(parentSubmission.id, 'parent', humas)).rejects.toMatchObject({ status: 404 });
  });

  it('membatasi penugasan BK menurut tahun dan membatasi Wali berdasarkan snapshot penanggung jawab', async () => {
    const scope = { academicYear: '2026/2027', semester: 1, page: 1, classId: groupId };
    const own = await db.reportReflection.findFirstOrThrow({ where: { reportId: first, kind: 'student' } });
    expect((await reflection.detail(own.id, 'student', counselor)).id).toBe(own.id);
    const archive = await db.reportCard.create({ data: { studentId: pupilId, classId: groupId, academicYear: '2025/2026',
      semester: 1, status: 'distributed', grades: [], reflectionVersion: REFLECTION_VERSION } });
    const old = await db.reportReflection.create({ data: { reportId: archive.id, authorId: own.authorId,
      instrumentVersion: REFLECTION_VERSION, kind: 'student', answers: studentAnswers, submittedAt: new Date() } });
    const historical = { ...scope, academicYear: '2025/2026' };
    expect((await reflection.analytics(historical, counselor)).classes).toEqual([]);
    expect((await reflection.list('student', historical, counselor)).total).toBe(0);
    await expect(reflection.detail(old.id, 'student', counselor)).rejects.toMatchObject({ status: 404 });
    await expect(reflection.saveThemes(old.id, ['study'], counselor)).rejects.toMatchObject({ status: 404 });
    const guardian = await db.reportReflection.findFirstOrThrow({ where: { reportId: first, kind: 'parent' } });
    expect((await reflection.detail(guardian.id, 'parent', homeroom)).id).toBe(guardian.id);
    const replacement = await db.user.findUniqueOrThrow({ where: { keycloakId: outsider.keycloakId } });
    const newTeacher = await db.teacher.create({ data: { userId: replacement.id } });
    await db.class.update({ where: { id: groupId }, data: { teacherId: newTeacher.id } });
    await expect(reflection.detail(guardian.id, 'parent', homeroom)).rejects.toMatchObject({ status: 404 });
    await expect(reflection.detail(guardian.id, 'parent', outsider)).rejects.toMatchObject({ status: 404 });
    await db.class.update({ where: { id: groupId }, data: { teacherId } });
    expect((await reflection.list('student', { ...scope, search: 'Satu' }, counselor)).total).toBe(1);
    expect((await reflection.list('student', { ...scope, progress: 'not-started' }, counselor)).total).toBe(1);
    await db.appointment.update({ where: { id: counselorAppointment }, data: { status: 'ENDED' } });
    await expect(reflection.detail(own.id, 'student', counselor)).rejects.toMatchObject({ status: 403 });
  });

  it('mencabut akses keluarga saat relasi siswa berubah', async () => {
    await db.student.update({ where: { id: pupilId }, data: { parentId: null } });
    await expect(reflection.form(first, parent)).rejects.toMatchObject({ status: 404 });
    await expect(reports.findOfficialSections(pupilId, '2026/2027', 1, parent)).rejects.toMatchObject({ status: 403 });
    expect(await reflection.sharedParentMessage(first, student)).toEqual({ message: null });
    expect((await reports.findAll(find, parent)).data.map(row => row.id)).toEqual([second]);
  });

  it('menegakkan jadwal, versi, mandat dan distribusi persis satu kali pada worker', async () => {
    const period = { academicYear: '2026/2027', semester: 1 };
    const assignment = await db.teachingAssignment.create({ data: {
      teacherId, classId: groupId, subject: 'Matematika QA', academicYear: period.academicYear,
    } });
    await db.major.upsert({ where: { code: 'TJKT' }, update: { isActive: true },
      create: { code: 'TJKT', isActive: true, name: 'Teknik Jaringan QA' } });
    await db.class.update({ where: { id: groupId }, data: { majorCode: 'TJKT' } });
    const module = await db.lmsModule.create({ data: {
      ...period, teacherId, classId: groupId, subject: 'Matematika QA', title: 'Modul teori QA',
    } });
    const exam = await db.assessmentSession.create({ data: {
      ...period, teacherId, classId: groupId, moduleId: module.id, teachingAssignmentId: assignment.id, title: 'Uji teori QA',
      type: 'sumatif', status: 'completed', gradeTarget: 'uas', questions: [],
    } });
    const competencies = [{ key: 'network', label: 'Instalasi jaringan', items: [
      { key: 'work', label: 'Rubrik kerja', component: 'work' as const },
      { key: 'practice', label: 'Rubrik praktik', component: 'practice' as const },
      { key: 'theory', label: 'Uji teori QA', component: 'theory' as const, sessionId: exam.id },
    ] }];
    const skill = { ...period, classId: groupId, revision: 0, competencies };
    await expect(semesterService.saveSkillPlan({ ...skill, profile: 'AKL' }, curriculum)).rejects.toMatchObject({ status: 400 });
    const firstPlan = await semesterService.saveSkillPlan({ ...skill, profile: 'TKJ' }, curriculum);
    const ids: string[] = [];
    for (const score of [85, 90, 95]) {
      const person = await actor('SISWA');
      const pupil = await db.student.create({ data: { userId: person.id, classId: groupId,
        nis: randomUUID().slice(0, 16), joinedAt: new Date('2026-07-13') } });
      ids.push(pupil.id);
      await db.grade.create({ data: { ...period, studentId: pupil.id, assignmentId: assignment.id,
        type: 'uas', score, submittedBy: teacherUserId, sourceAssessmentSessionId: exam.id } });
      await semesterService.recordObservation({ ...period, classId: groupId, studentId: pupil.id,
        planRevision: firstPlan.revision, evidenceKey: 'work', score: 17, maximum: 20, source: 'Rubrik kerja QA' }, curriculum);
      await semesterService.recordObservation({ ...period, classId: groupId, studentId: pupil.id,
        planRevision: firstPlan.revision, evidenceKey: 'practice', score: 18, maximum: 20, source: 'Rubrik praktik QA' }, curriculum);
    }
    if (!await db.schoolProfile.findFirst()) {
      await db.schoolProfile.create({ data: { name: 'Sekolah sintetis', address: 'Alamat QA', email: 'qa@example.invalid' } });
    }
    await reports.generate({ ...period, classId: groupId });
    const drafts = await db.reportCard.findMany({
      where: { studentId: { in: ids } }, orderBy: { studentId: 'asc' },
    });
    expect(drafts).toHaveLength(3);
    const publishAt = new Date(Date.now() - 2_000);
    const initialPolicy = await db.reportSemesterPolicy.findUnique({ where: { academicYear_semester: period } });
    const policy = await semesterService.save({ ...period, publishAt, requireReflection: true,
      revision: initialPolicy?.revision ?? 0, reviewDueAt: null, signingPlace: 'Subah' }, curriculum);
    const late = await actor('SISWA');
    const missingDraft = await db.student.create({ data: { userId: late.id, classId: groupId,
      nis: randomUUID().slice(0, 16), joinedAt: new Date('2026-07-13') } });
    const [firstDraft] = drafts;
    for (const report of drafts) {
      await reports.transition(report.id, { action: 'check', acknowledgeWarnings: true,
        expectedUpdatedAt: report.updatedAt }, curriculum);
      const checked = await db.reportCard.findUniqueOrThrow({ where: { id: report.id } });
      if (report.id === firstDraft?.id) {
        await expect(semesterService.approve(checked.id, checked.updatedAt, principal)).rejects.toMatchObject({ status: 409 });
        expect(await db.reportPublication.findUnique({ where: { reportId: checked.id } })).toBeNull();
        await db.student.update({ where: { id: missingDraft.id }, data: { status: 'inactive' } });
      }
      await semesterService.approve(checked.id, checked.updatedAt, principal);
    }
    const [valid, stale, revoked] = drafts;
    if (!valid || !stale || !revoked) throw Error('Tidak cukup draf sintetis');
    await semesterService.runDue(new Date(publishAt.getTime() - 1));
    expect(await db.reportCard.findUnique({ where: { id: valid.id } })).toMatchObject({ status: 'checked' });
    await db.reportCard.update({ where: { id: stale.id }, data: { notes: 'Versi draf berubah setelah persetujuan' } });
    // Tahan satu pekerjaan hingga setelah cabut mandat, tanpa mengubah versi rapornya.
    await db.reportPublication.update({ where: { reportId: revoked.id }, data: { releaseAt: new Date(Date.now() + 60_000) } });
    let releaseStudent!: () => void;
    let studentLocked!: () => void;
    const release = new Promise<void>(resolve => { releaseStudent = resolve; });
    const locked = new Promise<void>(resolve => { studentLocked = resolve; });
    const held = db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM student.students WHERE id = ${valid.studentId}::uuid FOR UPDATE`;
      studentLocked();
      await release;
    });
    try {
      await locked;
      await semesterService.runDue();
      expect(await db.reportCard.findUnique({ where: { id: valid.id } })).toMatchObject({ status: 'checked' });
      expect(await db.reportPublication.findUnique({ where: { reportId: valid.id } })).toMatchObject({
        blockedAt: null, completedAt: null,
      });
    } finally {
      releaseStudent();
      await held;
    }
    await semesterService.runDue();
    expect(await db.reportCard.findUnique({ where: { id: valid.id } })).toMatchObject({ status: 'published' });
    expect(await db.reportPublication.findUnique({ where: { reportId: stale.id } })).toMatchObject({
      policyRevision: policy.revision, blockedAt: expect.any(Date), completedAt: null,
    });
    await semesterService.runDue();
    await semesterService.runDue();
    expect(await db.reportCard.findUnique({ where: { id: valid.id } })).toMatchObject({
      status: 'distributed', reflectionVersion: REFLECTION_VERSION,
    });
    const version = await reports.findOfficialSections(valid.studentId, period.academicYear, period.semester, principal);
    const effective = await db.grade.findUniqueOrThrow({ where: { sourceAssessmentSessionId_studentId: {
      sourceAssessmentSessionId: exam.id, studentId: valid.studentId,
    } } });
    expect(version.skillPassport).toMatchObject({ profile: 'TKJ', competencies: [{
      score: 62 + Number(effective.score) * 0.3,
      components: [{ score: 85 }, { score: 90 }, { score: Number(effective.score) }],
    }] });
    const events = await db.reportCardStatusEvent.findMany({
      where: { reportCardId: valid.id, action: { in: ['publish', 'distribute'] } }, select: { action: true },
    });
    expect(events.map(event => event.action).sort()).toEqual(['distribute', 'publish']);
    const scope = { ...period, classId: groupId };
    const currentPassport = async () => (await db.$transaction(tx =>
      buildSkillPassports(tx, scope, [valid.studentId]))).get(valid.studentId);
    const kept = await semesterService.saveSkillPlan({ ...skill, revision: firstPlan.revision, profile: 'TKJ' }, curriculum);
    expect((await currentPassport())?.competencies).toMatchObject([{ score: 62 + Number(effective.score) * 0.3 }]);
    const changed = await semesterService.saveSkillPlan({ ...skill, revision: kept.revision, profile: 'TKJ',
      competencies: [{ ...competencies[0]!, key: 'routing', label: 'Konfigurasi routing' }] }, curriculum);
    expect((await currentPassport())?.competencies).toMatchObject([{ key: 'routing', score: null,
      components: [{ score: null }, { score: null }, { score: Number(effective.score) }] }]);
    const replacement = { ...scope, studentId: valid.studentId, evidenceKey: 'work', score: 19, maximum: 20, source: 'Rubrik routing QA' };
    await expect(semesterService.recordObservation({ ...replacement, planRevision: kept.revision }, curriculum))
      .rejects.toMatchObject({ status: 409 });
    const restored = await semesterService.saveSkillPlan({ ...skill, revision: changed.revision, profile: 'TKJ' }, curriculum);
    expect((await currentPassport())?.competencies).toMatchObject([{ score: null }]);
    await semesterService.recordObservation({ ...replacement, planRevision: restored.revision }, curriculum);
    await semesterService.recordObservation({ ...replacement, planRevision: restored.revision,
      evidenceKey: 'practice', score: 18 }, curriculum);
    expect((await currentPassport())?.competencies).toMatchObject([{ score: 64 + Number(effective.score) * 0.3 }]);
    expect((await reports.findOfficialSections(valid.studentId, period.academicYear, period.semester, principal)).skillPassport)
      .toEqual(version.skillPassport);
    await db.appointment.update({ where: { id: curriculumAppointment }, data: { status: 'ENDED' } });
    await db.reportPublication.update({ where: { reportId: revoked.id }, data: { releaseAt: publishAt } });
    await semesterService.runDue();
    expect(await db.reportCard.findUnique({ where: { id: revoked.id } })).toMatchObject({ status: 'checked' });
    expect(await db.reportPublication.findUnique({ where: { reportId: revoked.id } })).toMatchObject({
      blockedAt: expect.any(Date), completedAt: null,
    });
  });
});
