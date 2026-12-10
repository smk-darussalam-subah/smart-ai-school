import { BadRequestException, Body, Controller, Get, Header, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import { ApproveFollowUpsSchema, FollowUpQueueGroupSchema, TeacherFollowUpGroupFilterSchema, ReviewExamFollowUpSchema, SaveExamFollowUpSchema,
  type ApproveFollowUps, type ReviewExamFollowUp, type SaveExamFollowUp } from './exam-follow-up';
import { AuthUser } from '@smk/auth';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { ZodPipe } from '../common/pipes/zod-validation.pipe';
import { RequirePermission } from '../permissions/decorators/require-permission.decorator';
import { ExamCancelSchema, ExamDecision, ExamDecisionSchema, ExamIncidentInput, ExamIncidentSchema, ExamListSchema,
  ExamPlan, ExamPlanSchema, ExamPlanningDraftsSchema, ExamPlanningPackagesSchema, RescheduleExam, RescheduleExamSchema, PublishExamNowSchema, PublishRequestNowSchema, TransferDeviceSchema, type TransferDeviceInput } from './exam-contract';
import { DirectFollowUpSchema, MixedFollowUpSchema, PublishDirectFollowUpSchema, SaveMixedFollowUpSchema,
  type DirectFollowUp, type MixedFollowUp, type PublishDirectFollowUp, type SaveMixedFollowUp } from './exam-follow-up-planning';
import { ExamScheduleService } from './exam-schedule.service';
import { programStaffRoles } from './assessment-program-authority';
import { ScheduleRequestSchema, PublishScheduleRequestSchema, ScheduleRequestPackagesQuerySchema, type ScheduleRequest } from './assessment-program-contract';

const followUpSlotsQuery = z.object({
  day: z.string().date(),
  page: z.union([z.literal('first'), z.string().uuid()]).optional(),
  minimumMinutes: z.coerce.number().int().min(1).max(1440).optional(),
});

function followUpCursor(after: unknown) {
  if (after === undefined) return undefined;
  const parts = typeof after === 'string' ? after.split('/') : [];
  const parsed = z.tuple([z.string().datetime(), z.string().uuid(), z.string().uuid()]).safeParse(parts);
  if (!parsed.success) throw new BadRequestException('Halaman usulan belum valid.');
  const [date, sessionId, studentId] = parsed.data;
  return { createdAt: new Date(date), sessionId, studentId };
}

@Controller('exam-schedule')
export class ExamScheduleController {
  constructor(private readonly exams: ExamScheduleService) {}

  @Get()
  @Roles('SUPER_ADMIN', 'KEPALA_SEKOLAH', 'WAKA_KURIKULUM', 'GURU', 'TATA_USAHA', 'SISWA')
  list(@Query() input: unknown, @CurrentUser() user: AuthUser) {
    const parsed = ExamListSchema.safeParse(input);
    if (!parsed.success) throw new BadRequestException('Tanggal ujian atau batas halaman belum valid.');
    return this.exams.list(parsed.data, user);
  }

  @Get('requests')
  @Roles(...programStaffRoles)
  listRequests(@CurrentUser() user: AuthUser, @Query('source') source?: unknown) {
    if (source !== undefined && source !== 'studio' && source !== 'program')
      throw new BadRequestException('Sumber pengajuan tidak valid.');
    return this.exams.listRequests(user, source);
  }

  @Get('monitoring')
  @Header('Cache-Control', 'no-store')
  @Roles('SUPER_ADMIN', 'KEPALA_SEKOLAH', 'WAKA_KURIKULUM', 'GURU', 'TATA_USAHA')
  monitoring(@CurrentUser() user: AuthUser, @Query('after') after?: unknown) {
    const cursor = z.string().uuid().optional().safeParse(after);
    if (!cursor.success) throw new BadRequestException('Halaman monitor belum valid.');
    return this.exams.monitoring(user, cursor.data);
  }

  @Get('requests/:id/packages')
  @Roles(...programStaffRoles)
  requestPackages(@Param('id', ParseUUIDPipe) id: string, @Query() input: unknown, @CurrentUser() user: AuthUser) {
    const parsed = ScheduleRequestPackagesQuerySchema.safeParse(input);
    if (!parsed.success) throw new BadRequestException('Halaman paket soal tidak valid.');
    return this.exams.requestPackages(id, user, parsed.data.after);
  }

  @Put('requests/:id')
  @Roles(...programStaffRoles)
  saveRequest(@Param('id', ParseUUIDPipe) id: string, @Body(ZodPipe(ScheduleRequestSchema)) input: ScheduleRequest,
    @CurrentUser() user: AuthUser) { return this.exams.saveRequest(id, input, user); }

  @Post('requests/:id/publish')
  @Roles(...programStaffRoles)
  publishRequest(@Param('id', ParseUUIDPipe) id: string,
    @Body(ZodPipe(PublishScheduleRequestSchema)) input: { revision: number; rosterVersion: string },
    @CurrentUser() user: AuthUser) { return this.exams.publishRequest(id, input, user); }

  @Post('requests/:id/publish-now')
  @Roles('SUPER_ADMIN', 'WAKA_KURIKULUM')
  @RequirePermission('academic.schedule.edit')
  publishRequestNow(@Param('id', ParseUUIDPipe) id: string,
    @Body(ZodPipe(PublishRequestNowSchema)) body: { revision: number; rosterVersion: string; reason: string },
    @CurrentUser() user: AuthUser) {
    return this.exams.publishRequest(id, body, user, body.reason);
  }

  @Get('options')
  @Roles('SUPER_ADMIN', 'WAKA_KURIKULUM', 'GURU')
  options(@CurrentUser() user: AuthUser, @Query('scope') scope?: unknown) {
    if (scope !== undefined && scope !== 'proctors') throw new BadRequestException('Pilihan jadwal tidak valid.');
    return this.exams.authorOptions(user, scope === 'proctors');
  }

  @Get('planning-drafts')
  @Roles('SUPER_ADMIN', 'WAKA_KURIKULUM')
  @RequirePermission('academic.schedule.edit')
  planningDrafts(@Query() input: unknown, @CurrentUser() user: AuthUser) {
    const query = ExamPlanningDraftsSchema.safeParse(input);
    if (!query.success) throw new BadRequestException('Pencarian draf ujian tidak valid.');
    return this.exams.planningDrafts(query.data, user);
  }

  @Get(':id/planning-packages')
  @Roles('SUPER_ADMIN', 'WAKA_KURIKULUM')
  @RequirePermission('academic.schedule.edit')
  planningPackages(@Param('id', ParseUUIDPipe) id: string, @Query() input: unknown, @CurrentUser() user: AuthUser) {
    const parsed = ExamPlanningPackagesSchema.safeParse(input);
    if (!parsed.success) throw new BadRequestException('Halaman paket soal tidak valid.');
    return this.exams.planningPackages(id, parsed.data, user);
  }

  @Post(':id/package')
  @Roles('GURU')
  @RequirePermission('lms.own.manage')
  freeze(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    return this.exams.freezePackage(id, user);
  }

  @Get(':id/details')
  @Roles('SUPER_ADMIN', 'KEPALA_SEKOLAH', 'WAKA_KURIKULUM', 'GURU', 'TATA_USAHA', 'SISWA')
  details(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    return this.exams.details(id, user);
  }

  @Put(':id/reschedule')
  @Roles('SUPER_ADMIN', 'WAKA_KURIKULUM')
  @RequirePermission('academic.schedule.edit')
  reschedule(@Param('id', ParseUUIDPipe) id: string, @Body(ZodPipe(RescheduleExamSchema)) body: RescheduleExam,
    @CurrentUser() user: AuthUser) { return this.exams.reschedule(id, body, user); }

  @Post(':id/close-admission')
  @Roles('SUPER_ADMIN', 'WAKA_KURIKULUM')
  @RequirePermission('academic.schedule.edit')
  closeAdmission(@Param('id', ParseUUIDPipe) id: string, @Body(ZodPipe(ExamCancelSchema)) body: { reason: string },
    @CurrentUser() user: AuthUser) { return this.exams.closeAdmission(id, body.reason, user); }

  @Get(':id/monitor')
  @Roles('SUPER_ADMIN', 'KEPALA_SEKOLAH', 'WAKA_KURIKULUM', 'GURU', 'TATA_USAHA')
  monitor(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    return this.exams.monitor(id, user);
  }

  @Get(':id/my-status')
  @Roles('SISWA')
  ownStatus(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    return this.exams.ownStatus(id, user);
  }

  @Get('follow-ups')
  @Roles('SUPER_ADMIN', 'WAKA_KURIKULUM')
  @RequirePermission('academic.schedule.edit')
  plannerFollowUps(@CurrentUser() user: AuthUser, @Query('after') after?: unknown, @Query('group') group?: unknown) {
    const cursor = followUpCursor(after);
    if (group === undefined) return this.exams.plannerFollowUps(user, cursor);
    const [sessionId, packageId, choice, extra] = typeof group === 'string' ? group.split('/') : [];
    const selection = FollowUpQueueGroupSchema.safeParse({ sessionId, packageId, choice });
    if (extra !== undefined || !selection.success) throw new BadRequestException('Kelompok usulan belum valid.');
    return this.exams.plannerFollowUps(user, cursor, selection.data);
  }

  @Get('teacher-follow-up-groups')
  @Roles('GURU')
  @RequirePermission('lms.own.manage')
  teacherFollowUpGroups(@CurrentUser() user: AuthUser, @Query('after') after?: unknown,
    @Query('className') className?: unknown, @Query('choice') choice?: unknown) {
    const filter = TeacherFollowUpGroupFilterSchema.safeParse({ className, choice });
    if (!filter.success) throw new BadRequestException('Filter tindak lanjut belum valid.');
    return this.exams.teacherFollowUpGroups(user, followUpCursor(after), filter.data);
  }

  @Get('follow-ups/slots')
  @Roles('SUPER_ADMIN', 'WAKA_KURIKULUM')
  @RequirePermission('academic.schedule.edit')
  mixedSlots(@Query() query: unknown, @CurrentUser() user: AuthUser) {
    const parsed = followUpSlotsQuery.safeParse(query);
    if (!parsed.success) throw new BadRequestException('Tanggal, halaman, atau durasi slot belum valid.');
    const { day, page, minimumMinutes } = parsed.data;
    return this.exams.mixedFollowUpSlots(day, user, page, minimumMinutes);
  }

  @Post('follow-ups/mixed/preview')
  @Roles('SUPER_ADMIN', 'WAKA_KURIKULUM')
  @RequirePermission('academic.schedule.edit')
  previewMixed(@Body(ZodPipe(MixedFollowUpSchema)) input: MixedFollowUp, @CurrentUser() user: AuthUser) {
    return this.exams.previewMixedFollowUps(input, user);
  }

  @Post('follow-ups/mixed')
  @Roles('SUPER_ADMIN', 'WAKA_KURIKULUM')
  @RequirePermission('academic.schedule.edit')
  saveMixed(@Body(ZodPipe(SaveMixedFollowUpSchema)) input: SaveMixedFollowUp, @CurrentUser() user: AuthUser) {
    return this.exams.saveMixedFollowUps(input, user);
  }

  @Get(':id/teacher-follow-ups/direct/slots')
  @Roles('GURU')
  @RequirePermission('lms.own.manage')
  directFollowUpSlots(@Param('id', ParseUUIDPipe) id: string, @Query() query: unknown, @CurrentUser() user: AuthUser) {
    const parsed = followUpSlotsQuery.safeParse(query);
    if (!parsed.success) throw new BadRequestException('Tanggal atau halaman slot belum valid.');
    return this.exams.directFollowUpSlots(id, parsed.data.day, user, parsed.data.page);
  }

  @Post(':id/teacher-follow-ups/direct/preview')
  @Roles('GURU')
  @RequirePermission('lms.own.manage')
  previewDirectFollowUp(@Param('id', ParseUUIDPipe) id: string, @Body(ZodPipe(DirectFollowUpSchema)) input: DirectFollowUp,
    @CurrentUser() user: AuthUser) { return this.exams.previewDirectFollowUp(id, input, user); }

  @Post(':id/teacher-follow-ups/direct')
  @Roles('GURU')
  @RequirePermission('lms.own.manage')
  publishDirectFollowUp(@Param('id', ParseUUIDPipe) id: string, @Body(ZodPipe(PublishDirectFollowUpSchema)) input: PublishDirectFollowUp,
    @CurrentUser() user: AuthUser) { return this.exams.publishDirectFollowUp(id, input, user); }

  @Get(':id/teacher-follow-ups/:studentId/remedial-suggestions')
  @Roles('GURU')
  @RequirePermission('lms.own.manage')
  remedialSuggestions(@Param('id', ParseUUIDPipe) id: string, @Param('studentId', ParseUUIDPipe) studentId: string,
    @CurrentUser() user: AuthUser) { return this.exams.remedialSuggestions(id, studentId, user); }

  @Get(':id/teacher-follow-up-packages')
  @Roles('GURU')
  @RequirePermission('lms.own.manage')
  followUpPackages(@Param('id', ParseUUIDPipe) id: string, @Query('after') after: string | undefined,
    @CurrentUser() user: AuthUser) {
    if (after && !z.string().uuid().safeParse(after).success) throw new BadRequestException('Halaman paket belum valid.');
    return this.exams.teacherFollowUpPackages(id, user, after);
  }

  @Post('follow-ups/:id/:studentId/return')
  @Roles('SUPER_ADMIN', 'WAKA_KURIKULUM')
  @RequirePermission('academic.schedule.edit')
  returnFollowUp(@Param('id', ParseUUIDPipe) id: string, @Param('studentId', ParseUUIDPipe) studentId: string,
    @Body(ZodPipe(ReviewExamFollowUpSchema)) input: ReviewExamFollowUp, @CurrentUser() user: AuthUser) {
    return this.exams.reviewFollowUp(id, studentId, input, user, true);
  }

  @Post(':id/teacher-follow-ups/approve-group')
  @Roles('GURU')
  @RequirePermission('lms.own.manage')
  approveGroup(@Param('id', ParseUUIDPipe) id: string, @Body(ZodPipe(ApproveFollowUpsSchema)) input: ApproveFollowUps,
    @CurrentUser() user: AuthUser) { return this.exams.approveFollowUps(id, input, user); }

  @Post(':id/teacher-follow-ups/:studentId/withdraw')
  @Roles('GURU')
  @RequirePermission('lms.own.manage')
  withdrawFollowUp(@Param('id', ParseUUIDPipe) id: string, @Param('studentId', ParseUUIDPipe) studentId: string,
    @Body(ZodPipe(ReviewExamFollowUpSchema)) input: ReviewExamFollowUp, @CurrentUser() user: AuthUser) {
    return this.exams.reviewFollowUp(id, studentId, input, user, false);
  }

  @Put(':id/teacher-follow-ups/:studentId')
  @Roles('GURU')
  @RequirePermission('lms.own.manage')
  saveTeacherFollowUp(@Param('id', ParseUUIDPipe) id: string, @Param('studentId', ParseUUIDPipe) studentId: string,
    @Body(ZodPipe(SaveExamFollowUpSchema)) input: SaveExamFollowUp, @CurrentUser() user: AuthUser) {
    return this.exams.saveTeacherFollowUp(id, studentId, input, user);
  }

  @Get(':id/teacher-follow-ups')
  @Roles('GURU')
  @RequirePermission('lms.own.manage')
  teacherFollowUps(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    return this.exams.teacherFollowUps(id, user);
  }

  @Get(':id/makeup-options')
  @Roles('SUPER_ADMIN', 'WAKA_KURIKULUM')
  @RequirePermission('academic.schedule.edit')
  makeupOptions(@Param('id', ParseUUIDPipe) id: string) {
    return this.exams.makeupOptions(id);
  }

  @Put(':id')
  @Roles('SUPER_ADMIN', 'WAKA_KURIKULUM')
  @RequirePermission('academic.schedule.edit')
  plan(@Param('id', ParseUUIDPipe) id: string, @Body(ZodPipe(ExamPlanSchema)) body: ExamPlan, @CurrentUser() user: AuthUser) {
    return this.exams.plan(id, body, user);
  }

  @Post(':id/publish')
  @Roles('SUPER_ADMIN', 'WAKA_KURIKULUM')
  @RequirePermission('academic.schedule.edit')
  publish(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser, @Body() body?: unknown) {
    const parsed = z.object({ version: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict().safeParse(body ?? {});
    if (!parsed.success) throw new BadRequestException('Versi jadwal belum valid.');
    return this.exams.publish(id, user, undefined, undefined, parsed.data.version);
  }

  @Post(':id/publish-now')
  @Roles('SUPER_ADMIN', 'WAKA_KURIKULUM')
  @RequirePermission('academic.schedule.edit')
  publishNow(@Param('id', ParseUUIDPipe) id: string,
    @Body(ZodPipe(PublishExamNowSchema)) body: { version: string; reason: string }, @CurrentUser() user: AuthUser) {
    return this.exams.publish(id, user, undefined, body);
  }

  @Post(':id/incidents')
  @Roles('SUPER_ADMIN', 'WAKA_KURIKULUM', 'GURU', 'TATA_USAHA')
  report(@Param('id', ParseUUIDPipe) id: string, @Body(ZodPipe(ExamIncidentSchema)) body: ExamIncidentInput,
    @CurrentUser() user: AuthUser) {
    return this.exams.recordIncident(id, body, user);
  }

  @Post(':id/device-transfer')
  @Roles('GURU', 'TATA_USAHA')
  transferDevice(@Param('id', ParseUUIDPipe) id: string,
    @Body(ZodPipe(TransferDeviceSchema)) body: TransferDeviceInput, @CurrentUser() user: AuthUser) {
    return this.exams.transferDevice(id, body, user);
  }

  @Post(':id/cancel')
  @Roles('SUPER_ADMIN', 'WAKA_KURIKULUM')
  @RequirePermission('academic.schedule.edit')
  cancel(@Param('id', ParseUUIDPipe) id: string, @Body(ZodPipe(ExamCancelSchema)) body: { reason: string },
    @CurrentUser() user: AuthUser) {
    return this.exams.cancel(id, body.reason, user);
  }

  @Post(':id/incidents/:incidentId/decision')
  @Roles('SUPER_ADMIN', 'WAKA_KURIKULUM')
  @RequirePermission('academic.schedule.edit')
  decide(@Param('id', ParseUUIDPipe) id: string, @Param('incidentId', ParseUUIDPipe) incidentId: string,
    @Body(ZodPipe(ExamDecisionSchema)) body: ExamDecision, @CurrentUser() user: AuthUser) {
    return this.exams.decide(id, incidentId, body, user);
  }
}
