import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { TypeOrmModule } from '@nestjs/typeorm';
import { User } from '../../entities/user.entity';
import { StaffSessionGuard } from './staff-session.guard';

@Module({
  imports: [TypeOrmModule.forFeature([User])],
  controllers: [AuthController],
  // Revalida en cada petición que la sesión de personal sigue correspondiendo a la cuenta actual.
  providers: [AuthService, { provide: APP_GUARD, useClass: StaffSessionGuard }],
  exports: [AuthService],
})
export class AuthModule {}
