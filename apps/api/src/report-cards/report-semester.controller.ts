import { BadRequestException, Body, Controller, Get, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common';
import type { AuthUser } from '@smk/auth';
import { z } from 'zod';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { ZodPipe } from '../common/pipes/zod-validation.pipe';
import { ReportSemesterService, type CocurricularChange, type SemesterChange,
  type SkillPlanChange, type SkillObservationChange } from './report-semester.service';
import { skillCompetencies } from './report-skill-passport';

const period = z.object({ academicYear: z.string().regex(/^\d{4}\/\d{4}$/),
  semester: z.coerce.number().int().min(1).max(2) }).strict();
const date = z.string().datetime({ offset: true }).transform(value => new Date(value));
const policy = period.extend({ revision: z.number().int().min(0),
  reviewDueAt: date.nullable(), publishAt: date.nullable(), signingPlace: z.string().trim().min(1).max(120).nullable(),
  requireReflection: z.boolean() });
const approval = z.object({ expectedVersion: date }).strict();
const cocurricular = period.extend({ classId: z.string().uuid(), studentId: z.string().uuid(),
  score: z.number().min(0).max(100).multipleOf(0.01),
  description: z.string().trim().max(1500).nullable(), source: z.string().trim().min(1).max(200) });
const skill = period.extend({ classId: z.string().uuid(), revision: z.number().int().nonnegative(),
  profile: z.enum(['TKJ', 'TO', 'AKL']), competencies: skillCompetencies });
const observation = period.extend({ classId: z.string().uuid(), studentId: z.string().uuid(),
  planRevision: z.number().int().positive(),
  evidenceKey: z.string().min(1).max(80), score: z.number().min(0).max(1_000_000).multipleOf(0.001),
  maximum: z.number().positive().max(1_000_000).multipleOf(0.001), source: z.string().trim().min(1).max(200) });

@Controller('report-semester')
export class ReportSemesterController {
  constructor(private readonly semester: ReportSemesterService) {}

  @Get('policy')
  read(@Query() raw: unknown, @CurrentUser() user: AuthUser) {
    const parsed = period.safeParse(raw);
    if (!parsed.success) throw new BadRequestException('Periode rapor tidak valid');
    return this.semester.read(parsed.data, user);
  }

  @Put('policy')
  save(@Body(ZodPipe(policy)) dto: SemesterChange, @CurrentUser() user: AuthUser) {
    return this.semester.save(dto, user);
  }

  @Post('approve/:reportId')
  approve(@Param('reportId', ParseUUIDPipe) id: string, @Body(ZodPipe(approval)) dto: z.infer<typeof approval>,
    @CurrentUser() user: AuthUser) {
    return this.semester.approve(id, dto.expectedVersion, user);
  }

  @Put('cocurricular')
  saveCocurricular(@Body(ZodPipe(cocurricular)) dto: CocurricularChange, @CurrentUser() user: AuthUser) {
    return this.semester.saveCocurricular(dto, user);
  }

  @Put('skill-plan')
  saveSkillPlan(@Body(ZodPipe(skill)) dto: SkillPlanChange, @CurrentUser() user: AuthUser) {
    return this.semester.saveSkillPlan(dto, user);
  }

  @Get('skill-plan')
  readSkillPlan(@Query() raw: unknown, @CurrentUser() user: AuthUser) {
    const parsed = period.extend({ classId: z.string().uuid() }).safeParse(raw);
    if (!parsed.success) throw new BadRequestException('Lingkup Paspor Keahlian tidak valid');
    return this.semester.skillPlan(parsed.data, user);
  }

  @Put('skill-observation')
  saveSkillObservation(@Body(ZodPipe(observation)) dto: SkillObservationChange, @CurrentUser() user: AuthUser) {
    return this.semester.recordObservation(dto, user);
  }
}
