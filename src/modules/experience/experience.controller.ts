import { Body, Controller, Get, Headers, Put } from '@nestjs/common';
import { AuthService } from '../auth/auth.service';
import { requireRole } from '../../utils/staff-auth';
import { DEFAULT_EXPERIENCE_FLAGS, ExperienceService, publicExperience } from './experience.service';

@Controller()
export class ExperienceController {
  constructor(private experience: ExperienceService, private auth: AuthService) {}

  // Público: las mismas mejoras para visitantes y buscadores. Ante un error, todo desactivado.
  @Get('site/experience')
  async publicFlags() {
    try {
      return { flags: publicExperience(await this.experience.get()) };
    } catch {
      return { flags: { ...DEFAULT_EXPERIENCE_FLAGS } };
    }
  }

  @Get('admin/experience')
  async get(@Headers('authorization') authHeader: string) {
    requireRole(this.auth, authHeader, ['ADMIN']);
    return { ok: true, settings: await this.experience.get() };
  }

  @Put('admin/experience')
  async save(@Headers('authorization') authHeader: string, @Body() body: any) {
    const staff = requireRole(this.auth, authHeader, ['ADMIN']);
    return { ok: true, settings: await this.experience.save(body?.flags ?? body, staff.username) };
  }
}
