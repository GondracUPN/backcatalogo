import { Body, Controller, Get, Headers, Param, Patch, Post, Query } from '@nestjs/common';
import { AuthService } from '../auth/auth.service';
import { requireRole } from '../../utils/staff-auth';
import { AppointmentsService } from './appointments.service';

@Controller('admin/appointments')
export class AppointmentsController {
  constructor(private appointments: AppointmentsService, private auth: AuthService) {}

  // ADMIN ve las de Macsomenos; cada vendedor independiente, solo las suyas.
  @Get()
  list(@Headers('authorization') authHeader: string, @Query('from') from?: string, @Query('to') to?: string, @Query('status') status?: string) {
    const staff = requireRole(this.auth, authHeader, ['ADMIN', 'VENDEDOR']);
    return this.appointments.list(staff, { from, to, status });
  }

  // Conversión cita → venta: conteo y porcentaje de cada resultado (compra hecha / no compró / no respondió).
  @Get('summary')
  summary(@Headers('authorization') authHeader: string, @Query('from') from?: string, @Query('to') to?: string) {
    const staff = requireRole(this.auth, authHeader, ['ADMIN', 'VENDEDOR']);
    return this.appointments.summary(staff, { from, to });
  }

  @Get('products')
  products(@Headers('authorization') authHeader: string, @Query('q') q?: string) {
    const staff = requireRole(this.auth, authHeader, ['ADMIN', 'VENDEDOR']);
    return this.appointments.searchProducts(staff, q || '');
  }

  @Post()
  create(@Headers('authorization') authHeader: string, @Body() body: any) {
    const staff = requireRole(this.auth, authHeader, ['ADMIN', 'VENDEDOR']);
    return this.appointments.create(staff, body);
  }

  @Post(':id/status')
  changeStatus(@Headers('authorization') authHeader: string, @Param('id') id: string, @Body() body: any) {
    const staff = requireRole(this.auth, authHeader, ['ADMIN', 'VENDEDOR']);
    return this.appointments.changeStatus(staff, id, body);
  }

  @Patch(':id')
  patch(@Headers('authorization') authHeader: string, @Param('id') id: string, @Body() body: any) {
    const staff = requireRole(this.auth, authHeader, ['ADMIN', 'VENDEDOR']);
    return this.appointments.update(staff, id, body);
  }

  @Post(':id')
  edit(@Headers('authorization') authHeader: string, @Param('id') id: string, @Body() body: any) {
    const staff = requireRole(this.auth, authHeader, ['ADMIN', 'VENDEDOR']);
    return this.appointments.update(staff, id, body);
  }
}
