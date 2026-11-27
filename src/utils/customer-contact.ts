import { BadRequestException } from '@nestjs/common';

/**
 * Contacto del cliente: número de celular (solo dígitos) o, si no lo tenemos,
 * su nombre de usuario de WhatsApp guardado como `@usuario`.
 * Un valor con letras o que empieza por `@` se trata como usuario.
 */
export function normalizeCustomerContact(raw: unknown): string {
  const text = String(raw ?? '').trim();
  if (!text) return '';
  if (text.startsWith('@') || /[A-Za-z]/.test(text)) {
    const user = text.replace(/^@+/, '').toLowerCase();
    // Usuarios de WhatsApp: 3-35 caracteres, letras, números, punto y guion bajo, con al menos una letra.
    if (!/^[a-z0-9._]{3,35}$/.test(user) || !/[a-z]/.test(user) || /^\.|\.$|\.\./.test(user)) {
      throw new BadRequestException('Usuario de WhatsApp inválido: usa 3-35 letras, números, punto o guion bajo.');
    }
    return `@${user}`;
  }
  return text.replace(/\D+/g, '');
}

export function isWhatsAppUsername(contact: unknown): boolean {
  return String(contact ?? '').startsWith('@');
}
