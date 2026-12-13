// =============================================================================
// GradeController — /grades
//
// POST:  [GURU] — input nilai baru
// GET:   [SA, KS, TU, GURU, SISWA, ORANG_TUA] — ownership difilter di service
// PATCH: [SA, GURU] — edit nilai (GURU: hanya own + ≤7 hari)
// =============================================================================

import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { AuthUser } from '@smk/auth';
import { z } from 'zod';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { RequirePermission } from '../permissions/decorators/require-permission.decorator';
import { ZodPipe } from '../common/pipes/zod-validation.pipe';
import { GradeService } from './grade.service';
import { CreateGradeSchema, CreateGradeDto } from './dto/create-grade.dto';
import { UpdateGradeSchema, UpdateGradeDto } from './dto/update-grade.dto';
import { ListGradesQuerySchema } from './dto/list-grades.dto';
import { isOrangTuaOnly, isSiswaOnly } from '../common/helpers/role-helpers';
import { PermissionsService } from '../permissions/permissions.service';

const ArchiveGradeSchema = z.object({ version: z.string().datetime(), reason: z.string().trim().min(1).max(500) }).strict();
const GradeRosterSchema = z.object({
  assignmentId: z.string().uuid(),
  academicYear: z.string().regex(/^\d{4}\/\d{4}$/),
  semester: z.coerce.number().int().min(1).max(2),
}).strict();

@Controller('grades')
export class GradeController {
  constructor(
    private service: GradeService,
    private readonly permissions: PermissionsService,
  ) {}

  @Roles('GURU')
  @RequirePermission('academic.grade.read')
  @Get('roster')
  @Header('Cache-Control', 'no-store')
  roster(@Query() rawQuery: unknown, @CurrentUser() user: AuthUser) {
    const scope = GradeRosterSchema.safeParse(rawQuery);
    if (!scope.success) throw new BadRequestException(scope.error.issues);
    return this.service.roster(scope.data, user);
  }

  /**
   * POST /grades — Guru input nilai.
   * Ownership + dobel guard UTS/UAS di service layer.
   */
  @Roles('GURU')
  @RequirePermission('academic.grade.create')
  @Post()
  @HttpCode(HttpStatus.CREATED)
  create(
    @Body(ZodPipe(CreateGradeSchema)) dto: CreateGradeDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.service.create(dto, user);
  }

  /**
   * GET /grades — Semua role yang punya akses nilai.
   * Ownership difilter di service (GURU=kelas sendiri, SISWA=diri, OT=anak).
   */
  @Roles('SUPER_ADMIN', 'KEPALA_SEKOLAH', 'TATA_USAHA', 'GURU', 'SISWA', 'ORANG_TUA', 'WAKA_KURIKULUM')
  @RequirePermission(['academic.grade.read', 'grade.own.read', 'grade.child.read'])
  @Get()
  async findAll(@Query() rawQuery: unknown, @CurrentUser() user: AuthUser) {
    const parsed = ListGradesQuerySchema.safeParse(rawQuery);
    if (!parsed.success) throw new BadRequestException(parsed.error.errors);
    // Match GradeService's role/ownership precedence, not an OR across roles.
    const required = isSiswaOnly(user) ? 'grade.own.read'
      : isOrangTuaOnly(user) ? 'grade.child.read' : 'academic.grade.read';
    if (!await this.permissions.hasPermission(user.keycloakId, user.roles, required)) {
      throw new ForbiddenException(`Permission '${required}' diperlukan untuk konteks nilai ini`);
    }
    return this.service.findAll(parsed.data, user);
  }

  @Roles('SUPER_ADMIN', 'GURU')
  @RequirePermission('academic.grade.update')
  @Post(':id/archive')
  @HttpCode(HttpStatus.OK)
  archive(@Param('id', ParseUUIDPipe) id: string, @Body(ZodPipe(ArchiveGradeSchema)) input: z.infer<typeof ArchiveGradeSchema>,
    @CurrentUser() user: AuthUser) {
    return this.service.archive(id, input.version, input.reason, user, this.permissions);
  }

  /**
   * PATCH /grades/:id — Edit nilai.
   * SA: tidak ada batasan.
   * GURU: hanya nilai yang dia input + dalam 7 hari kalender.
   */
  @Roles('SUPER_ADMIN', 'GURU')
  @RequirePermission('academic.grade.update')
  @Patch(':id')
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(ZodPipe(UpdateGradeSchema)) dto: UpdateGradeDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.service.update(id, dto, user);
  }
}
