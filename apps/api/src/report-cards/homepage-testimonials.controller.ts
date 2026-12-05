import { BadRequestException, Body, Controller, Get, Header, Param, ParseUUIDPipe, Put, Query } from '@nestjs/common';
import type { AuthUser } from '@smk/auth';
import { z } from 'zod';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Public } from '../auth/decorators/public.decorator';
import { ZodPipe } from '../common/pipes/zod-validation.pipe';
import { HomepageTestimonialsService, testimonialStatuses } from './homepage-testimonials.service';

const list = z.object({
  status: z.enum(testimonialStatuses).default('pending'),
  page: z.coerce.number().int().min(1).max(1_000).default(1),
}).strict();
const decision = z.discriminatedUnion('action', [
  z.object({ action: z.literal('publish'), positiveAndAnonymous: z.literal(true) }).strict(),
  z.object({ action: z.literal('decline') }).strict(),
  z.object({ action: z.literal('hide') }).strict(),
]);

@Controller('homepage-testimonials')
export class HomepageTestimonialsController {
  constructor(private readonly testimonials: HomepageTestimonialsService) {}

  @Public()
  @Get('public')
  @Header('Cache-Control', 'no-store')
  publicList() {
    return this.testimonials.listPublished();
  }

  @Get('editorial')
  @Header('Cache-Control', 'private, no-store')
  editorial(@Query() query: unknown, @CurrentUser() user: AuthUser) {
    const parsed = list.safeParse(query);
    if (!parsed.success) throw new BadRequestException('Filter testimoni tidak valid');
    return this.testimonials.listForEditorial(user, parsed.data.status, parsed.data.page);
  }

  @Put('editorial/:id')
  @Header('Cache-Control', 'private, no-store')
  review(@Param('id', ParseUUIDPipe) id: string, @Body(ZodPipe(decision)) dto: z.infer<typeof decision>,
    @CurrentUser() user: AuthUser) {
    return this.testimonials.moderate(id, dto.action === 'publish' ? 'published' : 'declined',
      dto.action === 'hide' ? 'published' : 'pending', user);
  }

  @Put('mine/:reportId')
  @Header('Cache-Control', 'private, no-store')
  withdraw(@Param('reportId', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    return this.testimonials.withdraw(id, user);
  }
}
