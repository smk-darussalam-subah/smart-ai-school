
import { createHash, randomUUID } from 'node:crypto';
import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { PrismaClient, type UserRole } from '@prisma/client';
import type { AuthUser } from '@smk/auth';
import { AcademicPeriodService } from '../academic-period/academic-period.service';
import { AssessmentService } from '../assessment/assessment.service';
import { ExamScheduleService } from '../assessment/exam-schedule.service';
import { ExamScheduleController } from '../assessment/exam-schedule.controller';
import { PermissionsService } from '../permissions/permissions.service';
import { GradeService } from '../grade/grade.service';
import type { PrismaService } from '../prisma/prisma.service';

const testUrl = process.env.EXAM_FOLLOW_UP_TEST_DATABASE_URL;
const postgres = testUrl ? describe : describe.skip;

postgres('Tindak lanjut ujian lintas mapel pada PostgreSQL', () => {
  let db: PrismaClient;
  let api: NestFastifyApplication;
  const actors = new Map<string, AuthUser>();
  const initialReusePolicy = process.env.EXAM_FOLLOW_UP_REUSE_SOURCE_PACKAGE;
  const time = (minutes: number) => new Date(Date.now() + minutes * 60_000);

  beforeAll(async () => {
    const uri = new URL(testUrl!);
    if (!['127.0.0.1','localhost'].includes(uri.hostname) || !['/followup','/followup_browser'].includes(uri.pathname))
      throw new Error('Tes memerlukan database followup disposable pada loopback.');
    db = new PrismaClient({ datasources: { db: { url: uri.toString() } } });
  });
  afterAll(async () => {
    if (initialReusePolicy === undefined) delete process.env.EXAM_FOLLOW_UP_REUSE_SOURCE_PACKAGE;
    else process.env.EXAM_FOLLOW_UP_REUSE_SOURCE_PACKAGE = initialReusePolicy;
    await api?.close();
    await db?.$disconnect();
  });

  async function user(role: UserRole, name: string) {
    const keycloakId = randomUUID();
    const result = await db.user.create({data: { keycloakId, role, fullName: name, email: keycloakId + '@example.invalid' } });
    actors.set(keycloakId, { keycloakId, username: name, roles: [role] } as AuthUser);
    return result;
  }

  it('menahan benturan draf, mempertahankan satu hasil resmi, dan melanjutkan soal tersisa', async () => {
    const prisma = db as unknown as PrismaService;
    const permissions = new PermissionsService(prisma);
    const period = new AcademicPeriodService(prisma, permissions);
    const exams = new ExamScheduleService(prisma, period, permissions);
    const grading = new AssessmentService(prisma, new EventEmitter2(), period, undefined, permissions);
    (grading as unknown as { runAssessmentOutboxWorker: () => void }).runAssessmentOutboxWorker = () => undefined;
    const module = await Test.createTestingModule({ controllers: [ExamScheduleController],
      providers: [{ provide: ExamScheduleService, useValue: exams }] }).compile();
    api = module.createNestApplication<NestFastifyApplication>(new FastifyAdapter(), { logger: false });
    api.useGlobalGuards({ canActivate(context: ExecutionContext) {
      const req = context.switchToHttp().getRequest<{ headers: Record<string,string>; user: AuthUser }>();
      const actor = actors.get(req.headers['x-disposable-actor'] ?? '');
      if (!actor) throw new UnauthorizedException();
      req.user = actor;
      return true;
    } });
    await api.init();
    const http = api.getHttpAdapter().getInstance();

    const suffix = randomUUID().slice(0, 7);
    const [planner, guruA, guruB, studentUser, otherUser, makeUpUser, secondMakeUpUser, roomGuard, parallelGuard] = await Promise.all([
      user('SUPER_ADMIN','QA Panitia'), user('GURU','QA Guru KIK'), user('GURU','QA Guru Matematika'),
      user('SISWA','QA Rafi'), user('SISWA','QA Nara'), user('SISWA','QA Putri'), user('SISWA','QA Bayu'),
      user('TATA_USAHA','QA Pengawas Lab'), user('TATA_USAHA','QA Pengawas Lain'),
    ]);
    const req = async (actor: typeof planner, method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) =>
      http.inject({ method, url:'/exam-schedule' + (url.startsWith('?') ? url : '/' + url), headers: {'x-disposable-actor': actor.keycloakId},
        ...(payload ? { payload } : {}) });
    const code = async (name: string, role: UserRole) => {
      const permission = await db.permission.upsert({ where: { code: name }, create: {
        code: name, module:'academic', description:'Kontrol sintetis',
      }, update: {} });
      await db.rolePermission.upsert({ where: { role_permissionId: { role, permissionId: permission.id } },
        create: { role, permissionId: permission.id }, update: {} });
    };
    await code('lms.own.manage','GURU');
    await code('academic.schedule.edit','SUPER_ADMIN');
    await code('lms.progress.manage','SISWA');
    const studyYear = '2026/2027';
    await db.academicYear.updateMany({ where: { code: { not: studyYear }, isActive: true }, data: { isActive: false } });
    const calendar = await db.academicYear.upsert({ where: { code: studyYear },
      create: { code: studyYear, startDate:new Date('2026-07-01'),endDate:new Date('2027-06-30'),isActive:true }, update: { isActive:true } });
    await db.semester.upsert({ where: { academicYearId_number: { academicYearId: calendar.id, number: 1 } }, create: {
      academicYearId: calendar.id, number: 1, startDate: new Date('2026-07-01'), endDate: new Date('2026-12-31'), isActive: true,
    }, update: { isActive: true } });
    const roomClass = await db.class.create({data:{ name:'QA XII '+suffix, grade:12, majorCode:'TJKT', academicYear:studyYear, isActive:true }});
    const secondClass = await db.class.create({data:{ name:'QA XI '+suffix, grade:11, majorCode:'TJKT', academicYear:studyYear, isActive:true }});
    const addStudent = (account: typeof studentUser, index:number, classId:string) =>
      db.student.create({data:{userId:account.id,nis:'QA-'+suffix+'-'+index,classId,joinedAt:time(-1440)}});
    const [student, other, makeUp, secondMakeUp] = await Promise.all([
      addStudent(studentUser,0,roomClass.id),addStudent(otherUser,1,roomClass.id),addStudent(makeUpUser,2,secondClass.id),
      addStudent(secondMakeUpUser,3,secondClass.id),
    ]);
    for (const account of [guruA,guruB,roomGuard,parallelGuard]) await db.staff.create({data:{userId:account.id,employmentStatus:'GTY'}});
    const seed = async (account: typeof guruA, subject: string, classId: string) => {
      const teacher = await db.teacher.upsert({where:{userId:account.id},create:{userId:account.id},update:{}});
      const assignment = await db.teachingAssignment.create({data:{teacherId:teacher.id,classId,subject,academicYear:studyYear}});
      const lesson = await db.lmsModule.create({data:{classId,teacherId:teacher.id,subject,title:'Modul sintetis',
        academicYear:studyYear,semester:1,status:'published',kktp:75}});
      const questions = [90,10].map((points,index)=>({id:randomUUID(), subject, type:'true_false' as const, body:'Pernyataan '+(index+1),
        difficulty:'easy' as const, tags:[], answer:true, points}));
      const pkg = await db.examPackage.create({data:{teacherId:teacher.id,subject,title:subject+' QA '+(classId===roomClass.id?'XII':'XI')+' '+suffix,version:1,questions}});
      const session = await db.assessmentSession.create({data:{teacherId:teacher.id,classId,moduleId:lesson.id,
        teachingAssignmentId:assignment.id,academicYear:studyYear,semester:1,type:'sumatif',status:'completed',durationMinutes:10,
        gradeTarget:'uas',title:subject+' UAS '+suffix,questions,dueAt:time(-60),completedAt:time(-45)}});
      await db.examSchedule.create({data:{sessionId:session.id,packageId:pkg.id,
        room:'Ruang Asal',roomKey:'ruang asal',opensAt:time(-120),latestEntryAt:time(-90),closesAt:time(-60),publishedAt:time(-180)}});
      return {session,questions,pkg,assignment};
    };
    const a = await seed(guruA,'QA KIK',roomClass.id);
    const b = await seed(guruB,'QA Matematika',roomClass.id);
    const c = await seed(guruB,'QA Matematika',secondClass.id);
    for (const [source, id, attendance] of [[a,student.id,'hadir'],[a,other.id,'hadir'],[b,student.id,'izin'],[c,makeUp.id,'izin'],[c,secondMakeUp.id,'izin']] as const)
      await db.examParticipant.create({data:{sessionId:source.session.id,studentId:id,attendanceStatus:attendance}});
    await db.assessmentResponse.create({data:{sessionId:a.session.id,studentId:student.id,startedAt:time(-119),submittedAt:time(-112)}});
    await db.grade.create({data:{studentId:student.id,assignmentId:a.assignment.id,sourceAssessmentSessionId:a.session.id,submittedBy:guruA.id,
      academicYear:studyYear,semester:1,score:70,type:'uas'}});
    const lockedQuestion = a.questions[0]!.id;
    const otherQuestion = a.questions[1]!.id;
    const initial = { [lockedQuestion]: { type:'true_false' as const, value:true } };
    const originalAttempt = await db.assessmentResponse.create({data:{sessionId:a.session.id,studentId:other.id,
      startedAt:time(-119),answers:initial,answeredCount:1,lastSavedAt:time(-117),clientRevision:1}});
    const originalIncident = await db.examIncident.create({data:{sessionId:a.session.id,studentId:other.id,kind:'device',reason:'Gangguan sintetis',
      createdBy:guruA.keycloakId}});
    const signed = async (account:typeof guruA, origin:typeof a, id:string, choice:'absence'|'improvement'|'continuation') => {
      const url = origin.session.id + '/teacher-follow-ups';
      const evidence = await req(account,'GET',url);
      expect(evidence.statusCode).toBe(200);
      const row = evidence.json<Array<{ studentId:string;version:string;choices:string[] }>>().find(item=>item.studentId===id)!;
      expect(row.choices).toContain(choice);
      const saved = await req(account,'PUT',url+'/'+id,{choice,version:row.version,...(choice==='continuation'?{}:{packageId:origin.pkg.id})});
      if (saved.statusCode!==200) throw new Error(saved.body);
      return {sessionId:origin.session.id,studentId:id,version:row.version};
    };
    const forbidden = await req(guruB,'GET',a.session.id+'/teacher-follow-ups');
    expect(forbidden.statusCode).toBe(404);
    const incidentPath = a.session.id + '/teacher-follow-ups';
    const incidentBefore = (await req(guruA, 'GET', incidentPath)).json().find((row: { studentId: string }) => row.studentId === other.id);
    await db.$transaction([
      db.examIncident.update({where:{id:originalIncident.id},data:{resolvedAt:time(-29)}}),
      db.examIncident.create({data:{sessionId:a.session.id,studentId:other.id,kind:'network',
        reason:'Bukti gangguan pengganti',createdBy:guruA.keycloakId}}),
    ]);
    const incidentNow = (await req(guruA, 'GET', incidentPath)).json().find((row: { studentId: string }) => row.studentId === other.id);
    expect(incidentNow).toMatchObject({ incidentCount:1, savedCount:1, remainingCount:1 });
    expect(incidentNow.version).not.toBe(incidentBefore.version);
    expect((await req(guruA,'PUT',incidentPath+'/'+other.id,{choice:'continuation',version:incidentBefore.version})).statusCode).toBe(409);
    expect(await db.examFollowUp.count({where:{sessionId:a.session.id}})).toBe(0);
    const missed = b.questions[0]!;
    await db.examParticipant.create({data:{sessionId:b.session.id,studentId:other.id,attendanceStatus:'hadir'}});
    await db.assessmentResponse.create({data:{sessionId:b.session.id,studentId:other.id,
      startedAt:time(-119),submittedAt:time(-100),answers:{[missed.id]:{type:'true_false',value:false}},
      itemScores:[{questionId:missed.id,type:'true_false',status:'auto',points:0,maxPoints:90,scorePct:0}]}});
    await db.grade.create({data:{studentId:other.id,assignmentId:b.assignment.id,sourceAssessmentSessionId:b.session.id,
      submittedBy:guruB.id,academicYear:studyYear,semester:1,score:65,type:'uas'}});
    const objective = 'Memeriksa langkah perhitungan menggunakan data yang tersedia';
    const provenance = await db.aiGeneration.create({data:{teacherId:b.session.teacherId,type:'questions',
      sourceType:'module',sourceId:b.session.moduleId,contextSnapshot:{tpOptions:[{ref:'TP 1',text:objective}]},
      prompt:'Fixture lokal',output:'Fixture lokal',model:'fixture'}});
    const foreignContext = await db.aiGeneration.create({data:{teacherId:b.session.teacherId,type:'questions',
      sourceType:'module',sourceId:c.session.moduleId,contextSnapshot:{tpOptions:[{ref:'TP 1',text:'Tujuan berbeda'}]},
      prompt:'Fixture lokal',output:'Fixture lokal',model:'fixture'}});
    const identity = {teacherId:b.session.teacherId,subject:missed.subject,type:'true_false' as const,
      difficulty:'easy' as const,answer:'true',tags:[],tpRefs:['TP 1'],
      source:'AI_ASSISTED' as const,cognitiveLevel:'C2' as const,aiGenerationId:provenance.id};
    await db.question.create({data:{...identity,id:missed.id,aiItemKey:'asal',body:'Soal asal untuk diagnosis'}});
    const equivalent = await db.question.create({data:{...identity,aiItemKey:'setara',body:'Latihan setara dari Bank Soal'}});
    await db.question.create({data:{...identity,aiGenerationId:foreignContext.id,aiItemKey:'beda',body:'TP lain dengan kode yang sama',
      updatedAt:time(1)}});
    const suggestionRoute = b.session.id + '/teacher-follow-ups/' + other.id + '/remedial-suggestions';
    const recommendation = await req(guruB,'GET',suggestionRoute);
    expect(recommendation.statusCode).toBe(200);
    expect(recommendation.json()).toMatchObject({correct:0,wrong:1,partial:0,blank:1,
      rows:[{id:equivalent.id,outcome:'salah',equivalent:true,competency:objective}]});
    expect((await req(guruA,'GET',suggestionRoute)).statusCode).toBe(404);
    const cPath = c.session.id + '/teacher-follow-ups';
    const rosterC = (await req(guruB,'GET',cPath)).json<Array<{studentId:string;version:string}>>();
    const toApprove = { choice:'absence', packageId:c.pkg.id, participants:rosterC.map(({studentId,version})=>({studentId,version})) };
    delete process.env.EXAM_FOLLOW_UP_REUSE_SOURCE_PACKAGE;
    const pkgPath = c.session.id + '/teacher-follow-up-packages';
    expect((await req(guruB,'GET',pkgPath)).json().sourcePackageId).toBeNull();
    expect((await req(guruB,'POST',cPath+'/approve-group',toApprove)).statusCode).toBe(409);
    expect(await db.examFollowUp.count({where:{sessionId:c.session.id}})).toBe(0);
    process.env.EXAM_FOLLOW_UP_REUSE_SOURCE_PACKAGE = 'true';
    expect((await req(guruB,'GET',pkgPath)).json().sourcePackageId).toBe(c.pkg.id);
    expect((await req(guruB,'POST',cPath+'/approve-group',toApprove)).statusCode).toBe(201);
    expect((await req(guruB,'POST',cPath+'/approve-group',toApprove)).json()).toEqual({approved:2});
    const [correction, absent, recovery] = await Promise.all([
      signed(guruA,a,student.id,'improvement'),signed(guruB,b,student.id,'absence'),signed(guruA,a,other.id,'continuation'),
    ]);
    const teacherA = await req(guruA,'GET','teacher-follow-up-groups');
    const teacherB = await req(guruB,'GET','teacher-follow-up-groups');
    expect(teacherA.statusCode).toBe(200);
    expect(teacherB.statusCode).toBe(200);
    expect(teacherA.json().rows.map((row: { sessionId: string }) => row.sessionId).sort()).toEqual([a.session.id,a.session.id]);
    expect(teacherB.json().rows.map((row: { sessionId: string }) => row.sessionId).sort()).toEqual([b.session.id,c.session.id,c.session.id].sort());
    const byRombel = await req(guruB, 'GET', 'teacher-follow-up-groups?className=' + encodeURIComponent(secondClass.name) + '&choice=absence');
    expect(byRombel.statusCode).toBe(200);
    expect(byRombel.json().rows.map((row: { sessionId: string }) => row.sessionId)).toEqual([c.session.id, c.session.id]);
    const foreignRombel = await req(guruA, 'GET', 'teacher-follow-up-groups?className=' + encodeURIComponent(secondClass.name));
    expect(foreignRombel.statusCode).toBe(200);
    expect(foreignRombel.json().rows).toEqual([]);
    expect((await req(guruB, 'GET', 'teacher-follow-up-groups?choice=remedial')).statusCode).toBe(400);
    expect((await req(guruB, 'GET', pkgPath)).json().sourcePackage).toEqual({ title: c.pkg.title, version: c.pkg.version });
    expect((await req(otherUser,'GET','teacher-follow-up-groups')).statusCode).toBe(403);
    const group = encodeURIComponent([c.session.id,c.pkg.id,'absence'].join('/'));
    const queue = await req(planner,'GET','follow-ups?group='+group);
    expect(queue.statusCode).toBe(200);
    expect(queue.json().rows.map((row: { studentId: string }) => row.studentId).sort()).toEqual([makeUp.id,secondMakeUp.id].sort());
    const otherClass = toApprove.participants.map(row=>({...row,sessionId:c.session.id}));
    const agenda = await db.examAgenda.create({data:{title:'QA Campuran '+suffix,academicYear:studyYear,semester:1,opensAt:time(1),closesAt:time(135)}});
    await db.examCohortProctor.createMany({data:[{agendaId:agenda.id,grade:11,userId:guruB.id},{agendaId:agenda.id,grade:12,userId:guruA.id}]});
    const slot = async (room:string, open:number, close:number) => db.examRoomSlot.create({
      data:{agendaId:agenda.id,room:room+' '+suffix,roomKey:room.toLowerCase()+' '+suffix,opensAt:time(open),closesAt:time(close),capacity:20,supervisorId:room==='Lab QA'?roomGuard.id:parallelGuard.id}
    });
    const [first,next,parallelRoom] = await Promise.all([slot('Lab QA',10,40),slot('Lab QA',55,85),slot('Lab Paralel QA',15,45)]);
    const propose = async (otherSlot: string) => {
      const plan = {placements:[
        {...correction,slotId:first.id},{...absent,slotId:otherSlot},
        ...otherClass.map(row=>({...row,slotId:first.id})),{...recovery,slotId:first.id},
      ]};
      const result = await req(planner,'POST','follow-ups/mixed/preview',plan);
      if(result.statusCode!==201) throw new Error(result.body);
      return {plan,...result.json<{version:string;conflicts: Array<{studentId:string}>}>()};
    };
    expect((await propose(first.id)).conflicts.map(row=>row.studentId)).toEqual([student.id,student.id]);
    expect((await propose(parallelRoom.id)).conflicts).toHaveLength(2);
    expect(await db.examSchedule.count({where:{agendaId:agenda.id}})).toBe(0);
    if (process.env.EXAM_FOLLOW_UP_BROWSER_CHECK) {
      const { checkMixedInChrome } = await import(process.env.EXAM_FOLLOW_UP_BROWSER_CHECK) as {
        checkMixedInChrome: (fixture: {
          request: (path: string, method: 'GET' | 'POST' | 'PUT', payload?: object) => Promise<{ statusCode: number; body: string }>;
          teacherRequest: (path: string) => Promise<{ statusCode: number; body: string }>;
          teacherOrigins: { id: string; title: string; className: string }[];
          firstSlot: string; secondSlot: string; firstClass: string; secondClass: string; opensAt: string;
        }) => Promise<void>;
      };
      await checkMixedInChrome({ request: (path,method,payload)=>req(planner,method,path,payload),
        teacherRequest: path => req(guruB,'GET',path),
        teacherOrigins: [{ id: b.session.id, title: b.session.title, className: roomClass.name },
          { id: c.session.id, title: c.session.title, className: secondClass.name }],
        firstSlot:first.id, secondSlot:next.id, firstClass:roomClass.name, secondClass:secondClass.name,
        opensAt:first.opensAt.toISOString() });
    }
    const good = await propose(next.id);
    expect((await req(planner,'POST','follow-ups/mixed/preview',{...good.plan,
      entryLimit:{slotId:first.id,latestEntryAt:time(0).toISOString()}})).statusCode).toBe(400);
    const customPlan = {...good.plan,entryLimit:{slotId:first.id,latestEntryAt:time(20).toISOString()}};
    const withEntry = await req(planner,'POST','follow-ups/mixed/preview',customPlan);
    expect(withEntry.statusCode).toBe(201);
    expect(withEntry.json().version).not.toBe(good.version);
    expect(withEntry.json().continuation).toEqual([
      {sessionId:a.session.id,studentId:other.id,savedCount:1,remainingCount:1},
    ]);
    expect(withEntry.json().rooms.find((room: {id:string})=>room.id===first.id)?.latestEntryAt).toBe(customPlan.entryLimit.latestEntryAt);
    expect(good.conflicts).toEqual([]);
    expect((await req(guruA,'POST','follow-ups/mixed/preview',good.plan)).statusCode).toBe(403);
    expect((await req(planner,'POST','follow-ups/mixed',{plan:good.plan,version:'a'.repeat(64),requestId:randomUUID()})).statusCode).toBe(409);
    expect(await db.examSchedule.count({where:{agendaId:agenda.id}})).toBe(0);
    const save = {plan:good.plan,version:good.version,requestId:randomUUID()};
    const otherSave = {...save,requestId:randomUUID()};
    const writes = await Promise.all([req(planner,'POST','follow-ups/mixed',save),req(planner,'POST','follow-ups/mixed',otherSave)]);
    const ok = writes.find(write=>write.statusCode===201);
    if (!ok) throw Error(writes.map(write=>write.body).join('\n'));
    expect(writes.map(write=>write.statusCode).sort()).toEqual([201,409]);
    const ids = ok.json<{sessionIds:string[]}>().sessionIds;
    expect(ids).toHaveLength(4);
    const retry = await req(planner,'POST','follow-ups/mixed',writes[0]===ok ? save : otherSave);
    expect(retry.statusCode).toBe(201);
    expect(retry.json()).toEqual({sessionIds:ids});
    type Output = {studentId:string;roomSlotId:string|null};
    expect(await db.examParticipant.findMany({where:{sessionId:{in:ids}},
      select:{studentId:true,roomSlotId:true}}) as Output[]).toEqual(expect.arrayContaining([
      {studentId:student.id,roomSlotId:first.id},{studentId:student.id,roomSlotId:next.id},
      {studentId:other.id,roomSlotId:first.id},{studentId:makeUp.id,roomSlotId:first.id},{studentId:secondMakeUp.id,roomSlotId:first.id},
    ]));
    expect(await db.examParticipantPrintIdentity.count({where:{sessionId:{in:ids}}})).toBe(5);
    expect(await db.examSchedule.count({where:{sessionId:{in:ids},makeupOfSessionId:c.session.id}})).toBe(1);

    const captureAfterSave = process.env.EXAM_FOLLOW_UP_BROWSER_CHECK
      ? (await import(process.env.EXAM_FOLLOW_UP_BROWSER_CHECK.replace('check-browser.cjs', 'after-saved.cjs')) as {
        captureAfterSave: (input: { request: (path: string) => Promise<{statusCode:number;body:string}>;
          day: string; session?: string; mode: 'planner' | 'student' }) => Promise<void>;
      }).captureAfterSave : null;
    const wibDay = (at: Date) => new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Jakarta'}).format(at);
    await captureAfterSave?.({ mode:'planner', day:wibDay(first.opensAt), request:path=>req(planner,'GET',path) });
    const child = await db.examParticipant.findFirstOrThrow({where:{sessionId:{in:ids},studentId:other.id},select:{sessionId:true}});
    const draftDetail = await req(planner,'GET',child.sessionId+'/details');
    expect(draftDetail.statusCode).toBe(200);
    expect(draftDetail.json().roster).toEqual([{ id: other.id, fullName: otherUser.fullName }]);
    expect((await req(planner,'POST',child.sessionId+'/publish',{version:'a'.repeat(64)})).statusCode).toBe(409);
    expect((await db.examSchedule.findUniqueOrThrow({where:{sessionId:child.sessionId}})).publishedAt).toBeNull();
    const published = await req(planner,'POST',child.sessionId+'/publish',{version:draftDetail.json().version});
    if (published.statusCode!==201) throw Error(published.body);
    await db.examSchedule.update({where:{sessionId:child.sessionId},data:{opensAt:time(-1),latestEntryAt:time(6),closesAt:time(8)}});
    const otherActor = actors.get(otherUser.keycloakId)!;
    const own = await req(otherUser,'GET',child.sessionId+'/my-status');
    expect(own.statusCode).toBe(200);
    expect(own.json().continuation).toEqual({savedCount:1,remainingCount:1,room:first.room});
    expect(JSON.stringify(own.json())).not.toContain(lockedQuestion);
    expect((await req(studentUser,'GET',child.sessionId+'/my-status')).statusCode).toBe(404);
    const day = wibDay(new Date());
    const ownSchedule = await req(otherUser,'GET','?day='+day);
    expect(ownSchedule.statusCode).toBe(200);
    expect(ownSchedule.json().rows).toEqual(expect.arrayContaining([
      expect.objectContaining({sessionId:child.sessionId,followUpKind:'continuation'}),
    ]));
    await captureAfterSave?.({mode:'student',day,session:child.sessionId,request:path=>req(otherUser,'GET',path)});
    const deviceId = randomUUID();
    const attempt = await grading.startResponse(child.sessionId,otherActor,deviceId);
    expect(attempt.lockedAnswerCount).toBe(1);
    expect(attempt.questions.map(question=>question.id)).toEqual([otherQuestion]);
    expect(attempt.answers).toEqual({});
    await expect(grading.autosaveResponse(child.sessionId,{
      deviceId,revision:1,mutationId:randomUUID(),answers:{[lockedQuestion]:{type:'true_false',value:false}},
    },otherActor)).rejects.toThrow('terkunci');
    await grading.submitResponse(child.sessionId,{
      deviceId,revision:1,mutationId:randomUUID(),answers:{[otherQuestion]:{type:'true_false',value:true}},
    },otherActor);
    await db.examSchedule.update({where:{sessionId:child.sessionId},data:{opensAt:time(-15),latestEntryAt:time(-5),closesAt:time(-1)}});
    await db.assessmentSession.update({where:{id:child.sessionId},data:{dueAt:time(-1)}});
    await grading.completeSession(child.sessionId,actors.get(guruA.keycloakId)!);
    const official = await db.grade.findMany({where:{studentId:other.id,assignmentId:a.assignment.id,type:'uas'}});
    expect(official.map(row=>Number(row.score))).toEqual([100]);
    expect(official[0]?.sourceAssessmentSessionId).toBe(a.session.id);
    expect((await db.assessmentResponse.findUniqueOrThrow({where:{id:originalAttempt.id}})).answers).toEqual(initial);

    const runFollowUp = async (origin: typeof a, learnerId: string, account: typeof studentUser, teacher: typeof guruA, secondAnswer: boolean) => {
      const target = await db.examSchedule.findFirstOrThrow({where:{sessionId:{in:ids},makeupOfSessionId:origin.session.id,
        participants:{some:{studentId:learnerId}}}});
      const publishedFollowUp = await req(planner,'POST',target.sessionId+'/publish');
      if (publishedFollowUp.statusCode!==201) throw Error(publishedFollowUp.body);
      await db.examSchedule.update({where:{sessionId:target.sessionId},data:{opensAt:time(-1),latestEntryAt:time(6),closesAt:time(8)}});
      const actor = actors.get(account.keycloakId)!;
      const device = randomUUID();
      await grading.startResponse(target.sessionId,actor,device);
      const answerMap = Object.fromEntries(origin.questions.map((question,index)=>[question.id,
        {type:'true_false' as const,value:index===0||secondAnswer}]));
      await grading.submitResponse(target.sessionId,{deviceId:device,revision:1,mutationId:randomUUID(),answers:answerMap},actor);
      const reviewer = actors.get(teacher.keycloakId)!;
      const results = await grading.getResults(target.sessionId, reviewer);
      expect(results.classStudentCount).toBe(origin === c ? 2 : 1);
      if (origin === a) expect(results.responses[0]?.improvement).toEqual({original:70,threshold:75,official:null,projected:80});
      if (origin === b) expect(results.responses[0]).toMatchObject({
        score:82, improvement:{original:65,threshold:75,official:null,projected:75},
      });
      await db.examSchedule.update({where:{sessionId:target.sessionId},data:{opensAt:time(-15),latestEntryAt:time(-5),closesAt:time(-1)}});
      await db.assessmentSession.update({where:{id:target.sessionId},data:{dueAt:time(-1)}});
      if (origin === a) {
        const attempt = await db.assessmentResponse.findUniqueOrThrow({
          where:{sessionId_studentId:{sessionId:target.sessionId,studentId:learnerId}},
        });
        const sourceGrade = await db.grade.findFirstOrThrow({
          where:{sourceAssessmentSessionId:origin.session.id,studentId:learnerId},
        });
        const expectUnchanged = async () => {
          expect(await db.grade.findUniqueOrThrow({where:{id:sourceGrade.id}})).toEqual(sourceGrade);
          expect(await db.grade.count({where:{sourceAssessmentSessionId:target.sessionId}})).toBe(0);
          expect((await db.assessmentSession.findUniqueOrThrow({where:{id:target.sessionId}})).status).toBe('active');
        };
        await db.assessmentResponse.update({where:{id:attempt.id},data:{lateSubmissionStatus:'pending'}});
        await expect(grading.completeSession(target.sessionId,reviewer)).rejects.toThrow('Putuskan kiriman terlambat');
        await expectUnchanged();
        await db.assessmentResponse.update({where:{id:attempt.id},data:{lateSubmissionStatus:null,score:null,
          itemScores:[{questionId:origin.questions[0]!.id,status:'manual_pending'}]}});
        await expect(grading.completeSession(target.sessionId,reviewer)).rejects.toThrow('Selesaikan koreksi');
        await expectUnchanged();
        await db.assessmentResponse.update({where:{id:attempt.id},data:{score:attempt.score,
          itemScores:attempt.itemScores as import('@prisma/client').Prisma.InputJsonValue}});
        await db.grade.update({where:{id:sourceGrade.id},data:{score:72}});
        expect((await grading.getResults(target.sessionId,reviewer)).responses[0]?.improvement)
          .toMatchObject({projected:null,sourceChanged:true});
        await expect(grading.completeSession(target.sessionId,reviewer)).rejects.toThrow('Nilai resmi berubah');
        expect(Number((await db.grade.findUniqueOrThrow({where:{id:sourceGrade.id}})).score)).toBe(72);
        expect((await db.assessmentSession.findUniqueOrThrow({where:{id:target.sessionId}})).status).toBe('active');
        await db.grade.update({where:{id:sourceGrade.id},data:{score:sourceGrade.score,updatedAt:sourceGrade.updatedAt}});
      }
      await grading.completeSession(target.sessionId,reviewer);
      if (origin === a) expect((await grading.getResults(target.sessionId,reviewer)).responses[0]?.improvement)
        .toEqual({original:70,threshold:75,official:80,projected:80});
      return db.grade.findMany({where:{studentId:learnerId,assignmentId:origin.assignment.id,type:'uas'}});
    };
    expect((await runFollowUp(a,student.id,studentUser,guruA,false)).map(row=>Number(row.score))).toEqual([80]);
    expect((await runFollowUp(c,makeUp.id,makeUpUser,guruB,true)).map(row=>Number(row.score))).toEqual([100]);
    const gradebook = new GradeService(prisma, new EventEmitter2(), period);
    const read = await gradebook.findAll({page:1,limit:30,semester:1,academicYear:studyYear},
      actors.get(guruA.keycloakId)!);
    expect(read.data.find(row=>row.studentId===student.id)).toMatchObject({
      examImprovement:{original:70,raw:90,threshold:75,officialAtFinalization:80},
    });
    const otherSubject = await gradebook.findAll({page:1,limit:30,semester:1,academicYear:studyYear},
      actors.get(guruB.keycloakId)!);
    expect(otherSubject.data.every(row=>!Object.hasOwn(row,'examImprovement'))).toBe(true);

    const directOrigin = await seed(guruB,'QA Susulan langsung',secondClass.id);
    const directUrl = directOrigin.session.id + '/teacher-follow-ups/direct';
    const directSlot = await slot('Lab Susulan', 95, 110);
    await db.examParticipant.createMany({data:[
      {sessionId:directOrigin.session.id,studentId:makeUp.id,attendanceStatus:'sakit'},
      {sessionId:directOrigin.session.id,studentId:secondMakeUp.id},
    ]});
    const alternate = await db.examPackage.create({data:{
      teacherId:directOrigin.pkg.teacherId, subject:directOrigin.pkg.subject, title:'Paket setara', version:1,
      questions:directOrigin.questions,
    }});
    const directRows = (await req(guruB,'GET',directOrigin.session.id+'/teacher-follow-ups'))
      .json<Array<{studentId:string;version:string;choices:string[]}>>();
    expect(directRows).toEqual(expect.arrayContaining([
      expect.objectContaining({studentId:makeUp.id,choices:['absence'],requiresTeacherConfirmation:false}),
      expect.objectContaining({studentId:secondMakeUp.id,attendance:null,choices:[],requiresTeacherConfirmation:true}),
    ]));
    const plan = { choice:'absence', packageId:alternate.id, slotId:directSlot.id, teacherConfirmedUnstarted:true,
      participants:directRows.map(({studentId,version})=>({studentId,version})) };
    const withoutConfirmation = { choice:plan.choice, packageId:plan.packageId, slotId:plan.slotId, participants:plan.participants };
    expect((await req(guruB,'POST',directUrl+'/preview',withoutConfirmation)).statusCode).toBe(409);
    expect((await req(guruA,'POST',directUrl+'/preview',plan)).statusCode).toBe(404);
    const noAttendance = plan.participants.find(row=>row.studentId===secondMakeUp.id)!;
    expect((await req(guruB,'PUT',directOrigin.session.id+'/teacher-follow-ups/'+secondMakeUp.id,{
      choice:'absence',version:noAttendance.version,packageId:alternate.id,
    })).statusCode).toBe(409);
    const slotsPath = directUrl+'/slots?day='+wibDay(directSlot.opensAt);
    expect((await req(guruB,'GET',slotsPath)).json()).toEqual(expect.arrayContaining([expect.objectContaining({id:directSlot.id})]));
    expect((await req(guruA,'GET',slotsPath)).statusCode).toBe(404);
    expect((await req(makeUpUser,'GET',slotsPath)).statusCode).toBe(403);

    const boundaryDay = wibDay(time(48 * 60));
    const boundaryStart = new Date(boundaryDay + 'T00:00:00+07:00');
    const at = (minute: number) => new Date(+boundaryStart + minute * 60_000);
    const boundaryAgenda = await db.examAgenda.create({data:{title:'Ambang slot '+suffix,
      academicYear:studyYear,semester:1,opensAt:at(0),closesAt:at(1439)}});
    await db.examCohortProctor.create({data:{agendaId:boundaryAgenda.id,grade:11,userId:guruB.id}});
    const shortSlots = Array.from({length:150},(_, index) => ({
      id:randomUUID(),agendaId:boundaryAgenda.id,room:'Ruang uji ambang',roomKey:'ruang ambang '+suffix,
      supervisorId:roomGuard.id,capacity:20,opensAt:at(index*5),closesAt:at((index+1)*5),
    }));
    const suitable = await db.examRoomSlot.create({data:{ ...shortSlots[0]!,id:randomUUID(),room:'Slot 15 menit',
      roomKey:'ruang panjang '+suffix,opensAt:at(765),closesAt:at(780) }});
    await db.examRoomSlot.createMany({data:shortSlots.slice(0,149)});
    const teacherSlots = directUrl+'/slots?day='+boundaryDay;
    const plannerSlots = 'follow-ups/slots?day='+boundaryDay;
    for (const total of [150,151]) {
      if (total === 151) await db.examRoomSlot.create({data:shortSlots[149]!});
      expect(await db.examRoomSlot.count({where:{agendaId:boundaryAgenda.id}})).toBe(total);
      const teacher = await req(guruB,'GET',teacherSlots+'&page=first');
      expect(teacher.statusCode).toBe(200);
      expect(teacher.json()).toMatchObject({rows:[{id:suitable.id}],next:null});
      expect((await req(guruB,'GET',teacherSlots)).json()).toMatchObject([{id:suitable.id}]);
      const group = await req(planner,'GET',plannerSlots+'&page=first&minimumMinutes=10');
      expect(group.statusCode).toBe(200);
      expect(group.json()).toMatchObject({rows:[{id:suitable.id}],next:null});
    }
    const mixedFirst = (await req(planner,'GET',plannerSlots+'&page=first')).json();
    expect(mixedFirst.rows).toHaveLength(150);
    const mixedLast = (await req(planner,'GET',plannerSlots+'&page='+mixedFirst.next)).json();
    expect(mixedLast).toMatchObject({rows:[{id:suitable.id}],next:null});
    expect((await req(planner,'GET',plannerSlots)).json()).toHaveLength(150);
    expect((await req(planner,'GET',plannerSlots+'&page=invalid')).statusCode).toBe(400);
    expect((await req(guruB,'GET',plannerSlots+'&page=first')).statusCode).toBe(403);
    await db.examRoomSlot.create({data:{ ...shortSlots[0]!,id:randomUUID(),opensAt:at(750),closesAt:at(755) }});
    expect((await req(guruB,'GET',teacherSlots+'&page=first')).json()).toMatchObject({rows:[{id:suitable.id}],next:null});
    expect((await req(planner,'GET',plannerSlots+'&page=first&minimumMinutes=10')).json())
      .toMatchObject({rows:[{id:suitable.id}],next:null});
    expect(await db.examSchedule.count({where:{agendaId:boundaryAgenda.id}})).toBe(0);

    // The last slot of page one must not hide the surviving option if the anchor disappears.
    const slotProbeDay = wibDay(time(72 * 60));
    const probeStart = new Date(slotProbeDay + 'T00:00:00+07:00');
    const probeAt = (minute: number) => new Date(+probeStart + minute * 60_000);
    const probeAgenda = await db.examAgenda.create({data:{title:'Kursor slot '+suffix,academicYear:studyYear,
      semester:1,opensAt:probeAt(0),closesAt:probeAt(1439)}});
    await db.examCohortProctor.create({data:{agendaId:probeAgenda.id,grade:11,userId:guruB.id}});
    const probeSlots = Array.from({length:151},(_,index) => {
      const open = Math.floor(index/2)*10;
      return {id:randomUUID(),agendaId:probeAgenda.id,capacity:20,room:index%2 ? 'Ruang B' : 'Ruang A',
        roomKey:index%2 ? 'ruang b kursor '+suffix : 'ruang a kursor '+suffix,
        supervisorId:index%2 ? parallelGuard.id : roomGuard.id,opensAt:probeAt(open),closesAt:probeAt(open+10)};
    });
    await db.examRoomSlot.createMany({data:probeSlots});
    const probePaths = [[guruB,directUrl+'/slots?day='+slotProbeDay],
      [planner,'follow-ups/slots?day='+slotProbeDay]] as const;
    const removed = probeSlots[149]!;
    const survivor = probeSlots[150]!;
    for (const [actor,url] of probePaths) {
      const firstPage = (await req(actor,'GET',url+'&page=first')).json();
      expect(firstPage.next).toBe(removed.id);
      expect((await req(actor,'GET',url+'&page='+removed.id)).json()).toMatchObject({rows:[{id:survivor.id}],next:null});
    }
    await db.examRoomSlot.delete({where:{id:removed.id}});
    for (const [actor,url] of probePaths) {
      const continuationPage = await req(actor,'GET',url+'&page='+removed.id);
      expect(continuationPage.statusCode).toBe(409);
      expect(continuationPage.json()).toMatchObject({code:'EXAM_SLOT_PAGE_CHANGED'});
      const restarted = (await req(actor,'GET',url+'&page=first')).json();
      expect(restarted.rows).toHaveLength(150);
      expect(restarted.rows.at(-1)?.id).toBe(survivor.id);
      expect(restarted.rows.some((row:{id:string})=>row.id===removed.id)).toBe(false);
      expect(restarted.next).toBeNull();
    }
    expect(await db.examSchedule.count({where:{agendaId:probeAgenda.id}})).toBe(0);

    expect((await req(guruB,'POST',directUrl+'/preview',{...plan,choice:'improvement'})).statusCode).toBe(400);
    expect((await req(guruB,'POST',directUrl+'/preview',{...plan,participants:[plan.participants[0],plan.participants[0]]})).statusCode).toBe(400);
    const manual = await db.grade.create({data:{studentId:secondMakeUp.id,assignmentId:directOrigin.assignment.id,
      submittedBy:guruB.id,academicYear:studyYear,semester:1,type:'uas',score:0}});
    expect((await req(guruB,'POST',directUrl+'/preview',plan)).statusCode).toBe(409);
    expect((await req(guruB,'GET',directOrigin.session.id+'/teacher-follow-ups')).json()).toEqual(expect.arrayContaining([
      expect.objectContaining({studentId:secondMakeUp.id,officialElsewhere:true,kind:'review',choices:[]}),
    ]));
    await db.grade.delete({where:{id:manual.id}});
    const [firstParticipant] = plan.participants;
    await db.examParticipant.update({where:{sessionId_studentId:{sessionId:directOrigin.session.id,studentId:firstParticipant!.studentId}},
      data:{attendanceStatus:'hadir',attendanceRevision:{increment:1}}});
    expect((await req(guruB,'POST',directUrl+'/preview',plan)).statusCode).toBe(409);
    const restored = await db.examParticipant.update({
      where:{sessionId_studentId:{sessionId:directOrigin.session.id,studentId:firstParticipant!.studentId}},
      data:{attendanceStatus:firstParticipant!.studentId===makeUp.id?'sakit':null,attendanceRevision:{increment:1}},
    });
    expect(restored.attendanceRevision).toBe(2);
    const refreshed = (await req(guruB,'GET',directOrigin.session.id+'/teacher-follow-ups'))
      .json<Array<{studentId:string;version:string}>>();
    plan.participants = refreshed.map(({studentId,version})=>({studentId,version}));
    const preview = await req(guruB,'POST',directUrl+'/preview',plan);
    if (preview.statusCode !== 201) throw Error(preview.body);
    expect(preview.json()).toMatchObject({hasConflict:false,overCapacity:false,room:{id:directSlot.id,distributed:2}});
    expect(await db.examFollowUp.count({where:{sessionId:directOrigin.session.id}})).toBe(0);
    expect((await req(guruB,'POST',directUrl+'/preview',{...plan,note:'x'.repeat(501)})).statusCode).toBe(400);
    const intent = {plan:{...plan,note:'Riwayat pengerjaan telah diperiksa.'},version:preview.json().version,requestId:randomUUID()};
    expect((await req(guruB,'POST',directUrl,{...intent,version:'0'.repeat(64)})).statusCode).toBe(409);
    const gradeBeforePublish = await db.grade.create({data:{studentId:secondMakeUp.id,assignmentId:directOrigin.assignment.id,
      submittedBy:guruB.id,academicYear:studyYear,semester:1,type:'uas',score:86}});
    expect((await req(guruB,'POST',directUrl,intent)).statusCode).toBe(409);
    expect(await db.examSchedule.count({where:{makeupOfSessionId:directOrigin.session.id}})).toBe(0);
    expect(await db.examFollowUp.count({where:{sessionId:directOrigin.session.id}})).toBe(0);
    await db.grade.delete({where:{id:gradeBeforePublish.id}});
    const sourceAttempt = await db.assessmentResponse.create({data:{sessionId:directOrigin.session.id,
      studentId:secondMakeUp.id,startedAt:time(-90)}});
    expect((await req(guruB,'POST',directUrl,intent)).statusCode).toBe(409);
    expect(await db.examSchedule.count({where:{makeupOfSessionId:directOrigin.session.id}})).toBe(0);
    expect(await db.examFollowUp.count({where:{sessionId:directOrigin.session.id}})).toBe(0);
    await db.assessmentResponse.delete({where:{id:sourceAttempt.id}});
    const writesDirect = await Promise.all([
      req(guruB,'POST',directUrl,intent),req(guruB,'POST',directUrl,intent),
    ]);
    if (writesDirect.some(row=>row.statusCode!==201)) throw Error(writesDirect.map(row=>row.body).join('\n'));
    const directChild = writesDirect[0]!.json().sessionId as string;
    expect(writesDirect[1]!.json()).toEqual({sessionId:directChild});
    expect(await db.examSchedule.count({where:{makeupOfSessionId:directOrigin.session.id,publishedAt:{not:null}}})).toBe(1);
    expect(await db.examSchedule.count({where:{makeupOfSessionId:directOrigin.session.id,publishedAt:null}})).toBe(0);
    expect(await db.examParticipant.count({where:{sessionId:directChild}})).toBe(2);
    expect(await db.examParticipantPrintIdentity.count({where:{sessionId:directChild}})).toBe(2);
    const directAudits = await db.auditLog.findMany({where:{resourceId:intent.requestId,action:'exam.follow_up.publish_direct'}});
    expect(directAudits).toHaveLength(1);
    expect(directAudits[0]!.metadata).toMatchObject({teacherConfirmedUnstartedStudentIds:[secondMakeUp.id]});
    expect(await db.examFollowUp.findUniqueOrThrow({where:{sessionId_studentId:{
      sessionId:directOrigin.session.id,studentId:secondMakeUp.id,
    }}})).toMatchObject({note:'Riwayat pengerjaan telah diperiksa.'});
    expect(await db.examParticipant.findUniqueOrThrow({where:{sessionId_studentId:{
      sessionId:directOrigin.session.id,studentId:secondMakeUp.id,
    }}})).toMatchObject({attendanceStatus:null});
    const scheduleVisible = (await req(secondMakeUpUser,'GET','?day='+wibDay(directSlot.opensAt))).json();
    expect(scheduleVisible.rows).toEqual(expect.arrayContaining([expect.objectContaining({sessionId:directChild,followUpKind:'absence'})]));
    const adaptive = await seed(guruA,'QA Lanjutan langsung',roomClass.id);
    const lockedId = adaptive.questions[0]!.id;
    await db.examParticipant.create({data:{sessionId:adaptive.session.id,studentId:other.id,attendanceStatus:'hadir'}});
    await db.assessmentResponse.create({data:{sessionId:adaptive.session.id,studentId:other.id,startedAt:time(-100),
      answers:{[lockedId]:{type:'true_false',value:true}},answeredCount:1,lastSavedAt:time(-90)}});
    await db.examIncident.create({data:{sessionId:adaptive.session.id,studentId:other.id,kind:'device',
      reason:'Koneksi sintetis',createdBy:guruA.keycloakId}});
    const adaptiveUrl = adaptive.session.id+'/teacher-follow-ups/direct';
    const [technical] = (await req(guruA,'GET',adaptive.session.id+'/teacher-follow-ups')).json<Array<{studentId:string;version:string}>>();
    const technicalPlan = {choice:'continuation',confirmed:true,slotId:directSlot.id,
      participants:[{studentId:technical!.studentId,version:technical!.version}]};
    expect((await req(guruA,'POST',adaptiveUrl+'/preview',{...technicalPlan,confirmed:false})).statusCode).toBe(400);
    const technicalReview = await req(guruA,'POST',adaptiveUrl+'/preview',technicalPlan);
    if (technicalReview.statusCode!==201) throw Error(technicalReview.body);
    expect(technicalReview.json().continuation).toEqual([expect.objectContaining({savedCount:1,remainingCount:1})]);
    const technicalPublished = await req(guruA,'POST',adaptiveUrl,{
      plan:technicalPlan,version:technicalReview.json().version,requestId:randomUUID(),
    });
    if (technicalPublished.statusCode!==201) throw Error(technicalPublished.body);
    const technicalChild = technicalPublished.json().sessionId as string;
    expect(await db.examSchedule.findUniqueOrThrow({where:{sessionId:technicalChild}}))
      .toMatchObject({makeupOfSessionId:adaptive.session.id,packageId:adaptive.pkg.id,publishedAt:expect.any(Date)});
    expect(await db.examParticipant.findUniqueOrThrow({where:{sessionId_studentId:{sessionId:technicalChild,studentId:other.id}}}))
      .toMatchObject({continuationSnapshot:expect.objectContaining({lockedIds:[lockedId]})});

    await db.examSchedule.update({where:{sessionId:directChild},data:{opensAt:time(-1),latestEntryAt:time(6),closesAt:time(8)}});
    const directLearner = actors.get(secondMakeUpUser.keycloakId)!;
    const directDevice = randomUUID();
    const directAttempt = await grading.startResponse(directChild,directLearner,directDevice);
    expect(directAttempt.questions).toHaveLength(2);
    await grading.submitResponse(directChild,{
      deviceId:directDevice,revision:1,mutationId:randomUUID(),
      answers:Object.fromEntries(directAttempt.questions.map(({id})=>[id,{type:'true_false' as const,value:true}])),
    },directLearner);
    expect(await db.grade.count({where:{assignmentId:directOrigin.assignment.id}})).toBe(0);
    await db.examSchedule.update({where:{sessionId:directChild},data:{opensAt:time(-15),latestEntryAt:time(-5),closesAt:time(-1)}});
    await db.assessmentSession.update({where:{id:directChild},data:{dueAt:time(-1)}});
    const directTeacher = actors.get(guruB.keycloakId)!;
    await grading.completeSession(directChild,directTeacher);
    await expect(grading.completeSession(directChild,directTeacher)).rejects.toMatchObject({status:409});
    expect(await db.assessmentResponse.count({where:{sessionId:directChild,studentId:secondMakeUp.id}})).toBe(1);
    const officialDirect = await db.grade.findMany({where:{assignmentId:directOrigin.assignment.id},select:{score:true,studentId:true,type:true}});
    expect(officialDirect.map(({score,...row})=>({...row,score:Number(score)}))).toEqual([{score:100,studentId:secondMakeUp.id,type:'uas'}]);
    const directGrades = await gradebook.findAll({
      page:1,limit:30,semester:1,academicYear:studyYear,assignmentId:directOrigin.assignment.id,
    },directTeacher);
    expect(directGrades.total).toBe(1);
    expect(Number(directGrades.data[0]?.score)).toBe(100);

    const testGrade = await db.grade.create({data:{studentId:secondMakeUp.id,assignmentId:c.assignment.id,
      submittedBy:guruB.id,academicYear:studyYear,semester:1,type:'uas',score:55}});
    await code('academic.remedial.manage','GURU');
    const scheduledPractice = {
      title:'Latihan terjadwal Matematika', sourceGradeIds:[testGrade.id],
      questionSelections:[{questionId:equivalent.id,order:0,points:10}],
      opensAt:time(60).toISOString(),dueAt:time(95).toISOString(),durationMinutes:10,
    };
    await expect(grading.createRemedialSession({...scheduledPractice,dueAt:time(65).toISOString()},directTeacher))
      .rejects.toMatchObject({status:400});
    await expect(grading.createRemedialSession({
      ...scheduledPractice,opensAt:'2027-01-01T01:00:00+07:00',dueAt:'2027-01-01T02:00:00+07:00',
    },directTeacher)).rejects.toMatchObject({status:400});
    const practice = await grading.createRemedialSession(scheduledPractice,directTeacher);
    await grading.activateRemedialSession(practice.id,directTeacher);
    const practiceStudent = actors.get(secondMakeUpUser.keycloakId)!;
    expect((await grading.findOne(practice.id,practiceStudent)).questions).toEqual([]);
    await expect(grading.startResponse(practice.id,practiceStudent,randomUUID())).rejects.toMatchObject({status:409});
    expect(await db.assessmentResponse.count({where:{sessionId:practice.id}})).toBe(0);
    // Jam buka digeser pada fixture untuk menguji kedua sisi batas tanpa menunggu satu jam.
    await db.assessmentSession.update({where:{id:practice.id},data:{startedAt:time(-1)}});
    const exerciseDevice = randomUUID();
    const exerciseAttempt = await grading.startResponse(practice.id,practiceStudent,exerciseDevice);
    expect(exerciseAttempt.questions).toHaveLength(1);
    await grading.submitResponse(practice.id,{
      deviceId:exerciseDevice,revision:1,mutationId:randomUUID(),
      answers:{[equivalent.id]:{type:'true_false',value:true}},
    },practiceStudent);
    const practiceParticipant = await db.remedialParticipant.findFirstOrThrow({where:{sessionId:practice.id}});
    await grading.finalizeRemedialParticipant(practice.id,{participantId:practiceParticipant.id},directTeacher);
    expect(Number((await db.grade.findUniqueOrThrow({where:{id:testGrade.id}})).score)).toBe(75);
    await expect(grading.finalizeRemedialParticipant(practice.id,{participantId:practiceParticipant.id},directTeacher))
      .rejects.toMatchObject({status:409});

    const lowerProjectionPackage = await db.examPackage.create({data:{teacherId:b.pkg.teacherId,subject:b.pkg.subject,
      title:'Paket setara · batas KKTP '+suffix,version:1,
      questions:b.questions.map((question,index)=>({...question,points:index===0 ? 82 : 18}))}});
    const lowerProjectionPath = b.session.id + '/teacher-follow-ups';
    const lowerProjectionRow = (await req(guruB,'GET',lowerProjectionPath)).json().find(
      (row: {studentId:string})=>row.studentId===other.id);
    const lowerProjectionApproval = {choice:'improvement',packageId:lowerProjectionPackage.id,
      participants:[{studentId:other.id,version:lowerProjectionRow.version}]};
    expect((await req(guruB,'POST',lowerProjectionPath+'/approve-group',lowerProjectionApproval)).statusCode).toBe(201);
    expect((await req(guruB,'POST',lowerProjectionPath+'/approve-group',lowerProjectionApproval)).json()).toEqual({approved:1});
    const projectionSupervisor = await user('TATA_USAHA','QA Pengawas Proyeksi');
    await db.staff.create({data:{userId:projectionSupervisor.id,employmentStatus:'GTY'}});
    const lowerProjectionSlot = await db.examRoomSlot.create({data:{agendaId:agenda.id,
      room:'Lab Proyeksi QA '+suffix,roomKey:'lab proyeksi qa '+suffix,opensAt:time(113),closesAt:time(126),
      capacity:20,supervisorId:projectionSupervisor.id}});
    const lowerProjectionPlan = {placements:[{sessionId:b.session.id,studentId:other.id,slotId:lowerProjectionSlot.id,
      version:lowerProjectionRow.version}]};
    const lowerProjectionPreview = await req(planner,'POST','follow-ups/mixed/preview',lowerProjectionPlan);
    expect(lowerProjectionPreview.statusCode).toBe(201);
    expect(lowerProjectionPreview.json().conflicts).toEqual([]);
    const lowerProjectionDraft = await req(planner,'POST','follow-ups/mixed',{
      plan:lowerProjectionPlan,version:lowerProjectionPreview.json().version,requestId:randomUUID(),
    });
    expect(lowerProjectionDraft.statusCode).toBe(201);
    ids.push(...lowerProjectionDraft.json<{sessionIds:string[]}>().sessionIds);
    expect((await runFollowUp(b,other.id,otherUser,guruB,false)).map(row=>Number(row.score))).toEqual([75]);

    const photoOrigin = await seed(guruA,'QA Foto Lanjutan',roomClass.id);
    const essay = { id:randomUUID(),subject:photoOrigin.pkg.subject,type:'essay',body:'Jelaskan hasil praktik.',
      guideAnswer:'Sertakan bukti dari praktik.',rubric:[{id:'bukti',name:'Bukti praktik',weight:100,maxScore:100}],
      difficulty:'medium',tags:[],points:50,allowAnswerPhotos:true };
    const objectiveQuestion = {...photoOrigin.questions[1]!,points:50};
    const photoQuestions = [essay,objectiveQuestion];
    await db.assessmentSession.update({where:{id:photoOrigin.session.id},data:{questions:photoQuestions}});
    await db.examPackage.update({where:{id:photoOrigin.pkg.id},data:{questions:photoQuestions}});
    await db.examParticipant.create({data:{sessionId:photoOrigin.session.id,studentId:student.id,attendanceStatus:'hadir'}});
    const photoId = randomUUID();
    const photoAnswer = {[essay.id]:{type:'essay',text:'Bukti praktik',photoIds:[photoId]}};
    const photoResponse = await db.assessmentResponse.create({data:{sessionId:photoOrigin.session.id,studentId:student.id,
      startedAt:time(-111),lastSavedAt:time(-109),answeredCount:1,answers:photoAnswer}});
    const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==','base64');
    const digest = createHash('sha256').update(bytes).digest('hex');
    await db.assessmentAnswerPhoto.create({data:{id:photoId,responseId:photoResponse.id,questionId:essay.id,
      digest,contentType:'image/png',bytes}});
    await db.examIncident.create({data:{sessionId:photoOrigin.session.id,studentId:student.id,kind:'network',
      reason:'Jaringan terputus setelah foto tersimpan',createdBy:guruA.keycloakId}});
    const photoPath = photoOrigin.session.id + '/teacher-follow-ups';
    const photoRow = (await req(guruA,'GET',photoPath)).json()[0];
    const photoPlan = {choice:'continuation',confirmed:true,slotId:lowerProjectionSlot.id,
      participants:[{studentId:student.id,version:photoRow.version}]};
    const photoPreview = await req(guruA,'POST',photoPath+'/direct/preview',photoPlan);
    if (photoPreview.statusCode!==201) throw Error(photoPreview.body);
    const photoPublish = await req(guruA,'POST',photoPath+'/direct',{
      plan:photoPlan,version:photoPreview.json().version,requestId:randomUUID(),
    });
    if (photoPublish.statusCode!==201) throw Error(photoPublish.body);
    const photoSession = photoPublish.json().sessionId as string;
    await db.examSchedule.update({where:{sessionId:photoSession},data:{opensAt:time(-1),latestEntryAt:time(6),closesAt:time(8)}});
    const photoActor = actors.get(studentUser.keycloakId)!;
    const photoDevice = randomUUID();
    const photoAttempt = await grading.startResponse(photoSession,photoActor,photoDevice);
    expect(photoAttempt.questions.map(question=>question.id)).toEqual([objectiveQuestion.id]);
    expect(photoAttempt.answers).toEqual({});
    const copied = await db.assessmentAnswerPhoto.findMany({where:{response:{sessionId:photoSession,studentId:student.id}}});
    expect(copied).toHaveLength(1);
    expect(copied[0]).toMatchObject({questionId:essay.id,digest,contentType:'image/png'});
    expect(copied[0]!.id).not.toBe(photoId);
    expect(Buffer.from(copied[0]!.bytes)).toEqual(bytes);
    await grading.submitResponse(photoSession,{
      deviceId:photoDevice,revision:1,mutationId:randomUUID(),
      answers:{[objectiveQuestion.id]:{type:'true_false',value:true}},
    },photoActor);
    const photoTeacher = actors.get(guruA.keycloakId)!;
    await db.examSchedule.update({where:{sessionId:photoSession},data:{opensAt:time(-15),latestEntryAt:time(-5),closesAt:time(-1)}});
    await db.assessmentSession.update({where:{id:photoSession},data:{dueAt:time(-1)}});
    await expect(grading.completeSession(photoSession,photoTeacher)).rejects.toThrow('Selesaikan koreksi');
    const photoResult = await db.assessmentResponse.findUniqueOrThrow({
      where:{sessionId_studentId:{sessionId:photoSession,studentId:student.id}},
    });
    expect(photoResult.answers).toMatchObject({[essay.id]:{photoIds:[copied[0]!.id]}});
    await grading.gradeEssayResponse(photoSession,photoResult.id,{questionId:essay.id,criteriaScores:{bukti:100}},photoTeacher);
    await grading.completeSession(photoSession,photoTeacher);
    const photoGrades = await db.grade.findMany({where:{assignmentId:photoOrigin.assignment.id,studentId:student.id,type:'uas'},
      select:{score:true,sourceAssessmentSessionId:true}});
    expect(photoGrades.map(grade=>({...grade,score:Number(grade.score)}))).toEqual([
      {score:100,sourceAssessmentSessionId:photoOrigin.session.id},
    ]);
    expect((await db.assessmentResponse.findUniqueOrThrow({where:{id:photoResponse.id}})).answers).toEqual(photoAnswer);

    // Tiga kondisi dari keputusan Guru. Semua insiden tetap terbuka dan presensi kosong.
    const solo = await seed(guruA, 'QA Jadwal Guru', roomClass.id);
    const soloUser = await user('SISWA', 'QA Peserta Perbaikan');
    const improving = await addStudent(soloUser, 5, roomClass.id);
    const participants = [student, other, improving];
    for (const entry of participants) {
      await db.examParticipant.create({data:{sessionId:solo.session.id, studentId:entry.id}});
      await db.examIncident.create({data:{sessionId:solo.session.id, studentId:entry.id, kind:'device_request',
        reason:'Bukti gangguan sintetis', createdBy:roomGuard.keycloakId}});
    }
    const soloQuestion = solo.questions[0]!.id;
    await db.assessmentResponse.create({data:{sessionId:solo.session.id,studentId:other.id,startedAt:time(-110),
      answers:{[soloQuestion]:{type:'true_false',value:true}},answeredCount:1,lastSavedAt:time(-105)}});
    await db.assessmentResponse.create({data:{sessionId:solo.session.id,studentId:improving.id,startedAt:time(-110),
      submittedAt:time(-65),score:70,answeredCount:1}});
    const sourceGrade = await db.grade.create({data:{studentId:improving.id,assignmentId:solo.assignment.id,
      sourceAssessmentSessionId:solo.session.id,submittedBy:guruA.id,academicYear:studyYear,semester:1,score:70,type:'uas'}});
    const directPackage = await db.examPackage.create({data:{teacherId:solo.pkg.teacherId,subject:solo.pkg.subject,
      title:'Paket tindak lanjut Guru',version:1,questions:solo.questions}});
    const primary = solo.session.id + '/teacher-follow-ups';
    const options = (await req(guruA,'GET',primary)).json<Array<{ studentId:string; version:string; choices:string[];
      attendance:string|null; incidentCount:number; requiresTeacherConfirmation:boolean }>>();
    expect(options).toHaveLength(3);
    expect(options.every(row => row.attendance === null && row.incidentCount === 1)).toBe(true);
    expect(options.find(row => row.studentId===student.id)?.requiresTeacherConfirmation).toBe(true);
    for (const [index, choice] of (['absence','continuation','improvement'] as const).entries()) {
      const entry = participants[index]!;
      const row = options.find(option => option.studentId === entry.id)!;
      const directPlan = { choice, ownWindow:{opensAt:time(4000+index*25).toISOString(),room:'QA Ruang Guru ' + suffix},
        participants:[{studentId:entry.id,version:row.version}], ...(choice === 'continuation'
          ? { confirmed:true } : {packageId:directPackage.id,...(choice==='absence'?{teacherConfirmedUnstarted:true}:{})}) };
      const check = await req(guruA,'POST',primary+'/direct/preview',directPlan);
      if (check.statusCode!==201) throw new Error(check.body);
      expect(check.json()).toMatchObject({hasConflict:false,room:{ownWindow:true}});
      expect((await req(guruB,'POST',primary+'/direct/preview',directPlan)).statusCode).toBe(404);
      const intent = {plan:directPlan,version:check.json().version,requestId:randomUUID()};
      const saved = await req(guruA,'POST',primary+'/direct',intent);
      if (saved.statusCode!==201) throw new Error(saved.body);
      expect((await req(guruA,'POST',primary+'/direct',intent)).json()).toEqual(saved.json());
      const scheduled = await db.examParticipant.findUniqueOrThrow({
        where:{sessionId_studentId:{sessionId:saved.json().sessionId,studentId:entry.id}},
        include:{schedule:true},
      });
      expect(scheduled.schedule).toMatchObject({publishedAt:expect.any(Date),agendaId:null,makeupOfSessionId:solo.session.id});
      expect(scheduled.makeupSourceGradeId).toBe(choice==='improvement' ? sourceGrade.id : null);
      if (choice==='continuation') expect(scheduled.continuationSnapshot).toMatchObject({lockedIds:[soloQuestion]});
    }
    expect(await db.examIncident.count({where:{sessionId:solo.session.id,resolvedAt:null}})).toBe(3);
    expect(await db.examParticipant.count({where:{sessionId:solo.session.id,attendanceStatus:null}})).toBe(3);
    expect(await db.examSchedule.count({where:{makeupOfSessionId:solo.session.id}})).toBe(3);

    // Empat hasil pertama dan satu hasil tambahan dari 27 peserta.
    const additionalStudents = await Promise.all(Array.from({ length: 24 }, async (_, index) =>
      addStudent(await user('SISWA', 'QA Roster UAS ' + index), index + 10, roomClass.id)));
    const newExam = await db.assessmentSession.create({data:{
      teacherId:solo.session.teacherId,classId:roomClass.id,moduleId:solo.session.moduleId,
      teachingAssignmentId:solo.assignment.id,academicYear:studyYear,semester:1,type:'sumatif',status:'active',
      gradeTarget:'uas',title:'UAS kedua sintetis',questions:solo.questions,
    }});
    await db.assessmentResponse.createMany({data:[improving, student, other, ...additionalStudents.slice(0, 2)]
      .map(entry => ({sessionId:newExam.id,studentId:entry.id,startedAt:time(-7),
        submittedAt:time(-2),score:90,answeredCount:2}))});
    const owner = actors.get(guruA.keycloakId)!;
    const secondResultPreview = await grading.completionPreview(newExam.id,owner);
    expect(secondResultPreview.gradebook?.counts).toMatchObject({new:5,conflict:0});
    expect(secondResultPreview.gradebook?.notSubmitted).toBe(22);
    expect(secondResultPreview.gradebook?.rows.find(row => row.studentId === improving.id))
      .toMatchObject({reason:'Rata-rata UAS setelah simpan: 80.'});
    await grading.completeSession(newExam.id,owner,{version:secondResultPreview.gradebook?.version});
    expect(await db.grade.count({where:{sourceAssessmentSessionId:newExam.id,type:'uas'}})).toBe(5);
    const results = await db.grade.findMany({where:{studentId:improving.id,assignmentId:solo.assignment.id,type:'uas'}});
    expect(results.map(row=>Number(row.score)).sort()).toEqual([70,90]);
    await code('academic.grade.update','GURU');
    const newGrade = results.find(row=>Number(row.score)===90)!;
    const query = {studentId:improving.id,assignmentId:solo.assignment.id,page:1,limit:20};
    const current = await gradebook.findAll(query,owner);
    expect(current.data.reduce((total,row)=>total+Number(row.score),0)/current.total).toBe(80);
    await expect(gradebook.archive(newGrade.id,newGrade.updatedAt.toISOString(),'Uji arsip nilai',actors.get(guruB.keycloakId)!,permissions))
      .rejects.toThrow('penugasannya');
    await gradebook.archive(newGrade.id,newGrade.updatedAt.toISOString(),'Uji arsip nilai',owner,permissions);
    expect((await gradebook.findAll(query,owner)).data.map(row=>Number(row.score))).toEqual([70]);
    expect((await gradebook.findAll({...query,includeArchived:true},owner)).data).toEqual(expect.arrayContaining([
      expect.objectContaining({id:newGrade.id,archivedAt:expect.any(Date)}),
    ]));
    const manualResult = { studentId: improving.id, assignmentId: solo.assignment.id, semester: 1,
      type: 'uas' as const, score: 0, requestId: randomUUID() };
    const [firstWrite, secondWrite] = await Promise.all([
      gradebook.create(manualResult, owner), gradebook.create(manualResult, owner),
    ]);
    expect(firstWrite.id).toBe(secondWrite.id);
    const activeResults = await gradebook.findAll(query, owner);
    expect(activeResults.total).toBe(2);
    expect(activeResults.data.reduce((sum, row) => sum + Number(row.score), 0) / activeResults.total).toBe(35);

    // Fixture terpisah untuk replay melalui build dan Keycloak.
    const browserOrigin = await seed(guruB,'QA Susulan UI',secondClass.id);
    await slot('Lab Bukti UI', 115, 133);
    await db.examParticipant.create({data:{sessionId:browserOrigin.session.id,studentId:makeUp.id,attendanceStatus:'izin'}});
    await db.examPackage.create({data:{teacherId:browserOrigin.pkg.teacherId,subject:browserOrigin.pkg.subject,
      title:'Paket setara QA UI',version:1,questions:browserOrigin.questions}});
  }, 180_000);
});

