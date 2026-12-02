import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { User } from '../../entities/user.entity';
import { AuthModule } from '../auth/auth.module';
import { SellersController } from './sellers.controller';

@Module({
  imports: [AuthModule, TypeOrmModule.forFeature([User])],
  controllers: [SellersController],
})
export class SellersModule {}
