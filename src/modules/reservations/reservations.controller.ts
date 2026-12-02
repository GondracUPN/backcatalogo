import { Body, Controller, Get, Headers, Param, Post, Query } from '@nestjs/common';
import { AuthService } from '../auth/auth.service';
import { requireRole } from '../../utils/staff-auth';
import { ReservationsService } from './reservations.service';

// ADMIN ve las reservas de Macsomenos; cada vendedor independiente, solo las suyas.
@Controller('admin/reservations')
export class ReservationsController {
  constructor(private reservations: ReservationsService, private auth: AuthService) {}

  @Get()
  list(@Headers('authorization') authHeader: string, @Query('status') status?: string) {
    const staff = requireRole(this.auth, authHeader, ['ADMIN', 'VENDEDOR']);
    return this.reservations.list(staff, { status });
  }

  @Get('products')
  products(@Headers('authorization') authHeader: string, @Query('q') q?: string) {
    const staff = requireRole(this.auth, authHeader, ['ADMIN', 'VENDEDOR']);
    return this.reservations.searchProducts(staff, q || '');
  }

  @Post()
  create(@Headers('authorization') authHeader: string, @Body() body: any) {
    const staff = requireRole(this.auth, authHeader, ['ADMIN', 'VENDEDOR']);
    return this.reservations.create(staff, body);
  }

  @Post(':id/cancel')
  cancel(@Headers('authorization') authHeader: string, @Param('id') id: string) {
    const staff = requireRole(this.auth, authHeader, ['ADMIN', 'VENDEDOR']);
    return this.reservations.cancel(staff, id);
  }

  @Post(':id')
  edit(@Headers('authorization') authHeader: string, @Param('id') id: string, @Body() body: any) {
    const staff = requireRole(this.auth, authHeader, ['ADMIN', 'VENDEDOR']);
    return this.reservations.update(staff, id, body);
  }
}
