import { Module } from '@nestjs/common';
import { StudentController } from './student.controller';
import { StudentService } from './student.service';
import { ProvisioningModule } from '../provisioning/provisioning.module';
import { ClassesModule } from '../classes/classes.module';
import { PermissionModule } from '../permissions/permissions.module';
import { StudentIdentityController } from './student-identity.controller';
import { StudentIdentityService } from './student-identity.service';

@Module({
  imports: [ProvisioningModule, ClassesModule, PermissionModule],
  controllers: [StudentController, StudentIdentityController],
  providers: [StudentService, StudentIdentityService],
})
export class StudentModule {}
