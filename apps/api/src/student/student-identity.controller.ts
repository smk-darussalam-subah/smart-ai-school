import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import type { AuthUser } from '@smk/auth';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { ZodPipe } from '../common/pipes/zod-validation.pipe';
import { RequirePermission } from '../permissions/decorators/require-permission.decorator';
import { DecideIdentityBatch, IdentityRows, SaveIdentityBatch } from './dto/student-identity.dto';
import { StudentIdentityService } from './student-identity.service';

@Controller('students/identities')
@Roles('SUPER_ADMIN', 'TATA_USAHA', 'GURU')
@RequirePermission('student.read')
export class StudentIdentityController {
  constructor(private readonly service: StudentIdentityService) {}

  @Get('classes')
  classes(@CurrentUser() user: AuthUser) {
    return this.service.classes(user);
  }

  @Get('roster/:classId')
  roster(@Param('classId', ParseUUIDPipe) classId: string, @CurrentUser() user: AuthUser) {
    return this.service.roster(classId, user);
  }

  @Post(':classId/preview')
  @HttpCode(200)
  preview(@Param('classId', ParseUUIDPipe) classId: string, @Body(ZodPipe(IdentityRows)) body: IdentityRows,
    @CurrentUser() user: AuthUser) {
    return this.service.preview(classId, body, user);
  }

  @Post(':classId')
  @HttpCode(200)
  save(@Param('classId', ParseUUIDPipe) classId: string, @Body(ZodPipe(SaveIdentityBatch)) body: SaveIdentityBatch,
    @CurrentUser() user: AuthUser) {
    return this.service.save(classId, body, user);
  }

  @Patch(':classId/proposals/:id')
  decide(@Param('classId', ParseUUIDPipe) classId: string, @Param('id', ParseUUIDPipe) id: string,
    @Body(ZodPipe(DecideIdentityBatch)) body: DecideIdentityBatch, @CurrentUser() user: AuthUser) {
    return this.service.decide(classId, id, body, user);
  }
}
