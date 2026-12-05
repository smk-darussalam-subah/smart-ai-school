import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { PermissionModule } from '../permissions/permissions.module';
import { NotificationModule } from '../notification/notification.module';
import { AcademicPeriodModule } from '../academic-period/academic-period.module';
import { ReportCardsController } from './report-cards.controller';
import { ReportCardsService } from './report-cards.service';
import { ReportReflectionsController } from './report-reflections.controller';
import { ReportReflectionsService } from './report-reflections.service';
import { ReportSemesterController } from './report-semester.controller';
import { ReportSemesterService } from './report-semester.service';
import { HomepageTestimonialsController } from './homepage-testimonials.controller';
import { HomepageTestimonialsService } from './homepage-testimonials.service';

@Module({
  imports: [PrismaModule, PermissionModule, NotificationModule, AcademicPeriodModule],
  controllers: [ReportCardsController, ReportReflectionsController, ReportSemesterController, HomepageTestimonialsController],
  providers: [ReportCardsService, ReportReflectionsService, ReportSemesterService, HomepageTestimonialsService],
  exports: [ReportCardsService],
})
export class ReportCardsModule {}
