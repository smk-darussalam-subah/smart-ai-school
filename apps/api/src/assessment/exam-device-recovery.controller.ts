import { Body, Controller, Header, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import type { AuthUser } from '@smk/auth';
import { z } from 'zod';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { ZodPipe } from '../common/pipes/zod-validation.pipe';
import { ExamDeviceRecoveryService } from './exam-device-recovery.service';
import { ExamCancelSchema } from './exam-contract';

const device = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
const request = z.object({ deviceId: device }).strict();
const redeem = request.extend({ code: z.string().trim().toUpperCase().regex(/^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}$/) });
const issue = ExamCancelSchema.extend({ verified: z.literal(true) });

@Controller('exam-schedule/recovery')
export class ExamDeviceRecoveryController {
  constructor(private readonly recovery: ExamDeviceRecoveryService) {}

  @Post(':sessionId/request')
  @Roles('SISWA')
  @Header('Cache-Control', 'no-store')
  request(@Param('sessionId', ParseUUIDPipe) sessionId: string, @Body(ZodPipe(request)) data: z.infer<typeof request>,
    @CurrentUser() user: AuthUser) {
    return this.recovery.request(sessionId, data.deviceId, user);
  }

  @Post(':sessionId/redeem')
  @Roles('SISWA')
  @Header('Cache-Control', 'no-store')
  redeem(@Param('sessionId', ParseUUIDPipe) sessionId: string, @Body(ZodPipe(redeem)) data: z.infer<typeof redeem>,
    @CurrentUser() user: AuthUser) {
    return this.recovery.redeem(sessionId, data.deviceId, data.code, user);
  }

  @Post(':sessionId/:studentId/issue')
  @Roles('SUPER_ADMIN', 'WAKA_KURIKULUM', 'GURU', 'TATA_USAHA')
  @Header('Cache-Control', 'no-store')
  issue(@Param('sessionId', ParseUUIDPipe) sessionId: string, @Param('studentId', ParseUUIDPipe) studentId: string,
    @Body(ZodPipe(issue)) data: z.infer<typeof issue>, @CurrentUser() user: AuthUser) {
    return this.recovery.issue(sessionId, studentId, data.reason, user);
  }

  @Post(':sessionId/:studentId/revoke')
  @Roles('SUPER_ADMIN', 'WAKA_KURIKULUM', 'GURU', 'TATA_USAHA')
  @Header('Cache-Control', 'no-store')
  revoke(@Param('sessionId', ParseUUIDPipe) sessionId: string, @Param('studentId', ParseUUIDPipe) studentId: string,
    @Body(ZodPipe(ExamCancelSchema)) data: z.infer<typeof ExamCancelSchema>, @CurrentUser() user: AuthUser) {
    return this.recovery.revoke(sessionId, studentId, data.reason, user);
  }
}

