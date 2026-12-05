import { BadRequestException, Body, Controller, Get, Header, Param, ParseUUIDPipe, Put, Query } from '@nestjs/common';
import type { AuthUser } from '@smk/auth';
import { z } from 'zod';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { ZodPipe } from '../common/pipes/zod-validation.pipe';
import { reflectionKinds, reflectionSaveSchema, supportThemeSchema, type ReflectionSave } from './report-reflection-contract';
import { ReportReflectionsService } from './report-reflections.service';

const kindSchema = z.enum(reflectionKinds);
const exemptionSchema = z.object({ kind: kindSchema, reason: z.enum(['accessibility', 'device', 'family_support']) }).strict();
const listSchema = z.object({
  academicYear: z.string().regex(/^\d{4}\/\d{4}$/),
  semester: z.coerce.number().int().min(1).max(2),
  classId: z.string().uuid().optional(),
  program: z.string().trim().min(1).max(10).optional(),
  page: z.coerce.number().int().min(1).max(1000).default(1),
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value =>
    !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value).optional(),
  question: z.coerce.number().int().min(1).max(50).optional(),
  choice: z.enum(['A', 'B', 'C', 'D', 'X']).optional(),
  search: z.string().trim().min(1).max(100).optional(),
  progress: z.enum(['submitted', 'draft', 'not-started']).optional(),
  version: z.literal('2026-v1').optional(),
}).strict();

@Controller('report-reflections')
export class ReportReflectionsController {
  constructor(private readonly reflections: ReportReflectionsService) {}

  @Get('mine')
  @Header('Cache-Control', 'private, no-store')
  inbox(@CurrentUser() user: AuthUser) {
    return this.reflections.inbox(user);
  }

  @Get('mine/:reportId')
  @Header('Cache-Control', 'private, no-store')
  form(@Param('reportId', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    return this.reflections.form(id, user);
  }

  @Get('mine/:reportId/parent-message')
  @Header('Cache-Control', 'private, no-store')
  sharedParentMessage(@Param('reportId', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    return this.reflections.sharedParentMessage(id, user);
  }

  @Put('mine/:reportId')
  @Header('Cache-Control', 'private, no-store')
  save(@Param('reportId', ParseUUIDPipe) id: string,
    @Body(ZodPipe(reflectionSaveSchema)) dto: ReflectionSave, @CurrentUser() user: AuthUser) {
    return this.reflections.save(id, dto, user);
  }

  @Get('analytics')
  @Header('Cache-Control', 'private, no-store')
  analytics(@Query() rawQuery: unknown, @CurrentUser() user: AuthUser) {
    const query = listSchema.safeParse(rawQuery);
    if (!query.success) throw new BadRequestException('Filter refleksi tidak valid');
    return this.reflections.analytics(query.data, user);
  }

  @Get('submissions/:kind')
  @Header('Cache-Control', 'private, no-store')
  list(@Param('kind') kind: string, @Query() rawQuery: unknown, @CurrentUser() user: AuthUser) {
    const type = kindSchema.safeParse(kind);
    const query = listSchema.safeParse(rawQuery);
    if (!type.success || !query.success) throw new BadRequestException('Filter refleksi tidak valid');
    if (Boolean(query.data.question) !== Boolean(query.data.choice) ||
        (type.data === 'parent' && (query.data.question || (query.data.progress && query.data.progress !== 'submitted'))) ||
        (query.data.progress && query.data.progress !== 'submitted' && (query.data.question || query.data.day))) {
      throw new BadRequestException('Filter jawaban tidak valid');
    }
    return this.reflections.list(type.data, query.data, user);
  }

  @Get('submissions/:kind/:id')
  @Header('Cache-Control', 'private, no-store')
  detail(@Param('kind') kind: string,
    @Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    const parsed = kindSchema.safeParse(kind);
    if (!parsed.success) throw new BadRequestException('Jenis refleksi tidak valid');
    return this.reflections.detail(id, parsed.data, user);
  }

  @Put('submissions/student/:id/themes')
  @Header('Cache-Control', 'private, no-store')
  saveThemes(@Param('id', ParseUUIDPipe) id: string,
    @Body(ZodPipe(supportThemeSchema)) dto: z.infer<typeof supportThemeSchema>, @CurrentUser() user: AuthUser) {
    return this.reflections.saveThemes(id, dto.themes, user);
  }

  @Put('exemption/:reportId')
  exemption(@Param('reportId', ParseUUIDPipe) id: string,
    @Body(ZodPipe(exemptionSchema)) dto: z.infer<typeof exemptionSchema>, @CurrentUser() user: AuthUser) {
    return this.reflections.exempt(id, dto.kind, dto.reason, user);
  }
}
