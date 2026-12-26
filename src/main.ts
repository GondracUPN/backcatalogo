import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './modules/app.module';
import * as dotenv from 'dotenv';
import { ValidationPipe } from '@nestjs/common';
import cookieParser from 'cookie-parser';

function corsOrigins() {
  const defaults = [
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    'http://localhost:3100',
    'http://127.0.0.1:3100',
  ];
  const raw = String(process.env.CORS_ORIGINS || '').trim();
  const configured = raw
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  return Array.from(new Set([...defaults, ...configured]));
}

async function bootstrap() {
  dotenv.config();
  const app = await NestFactory.create(AppModule);
  app.use(cookieParser());
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
  app.enableCors({
    origin: corsOrigins(),
    credentials: true,
    methods: 'GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS',
    allowedHeaders: 'Content-Type, Authorization, x-cart-id, x-fingerprint',
  });
  const port = Number(process.env.PORT || 3001);
  await app.listen(port);
  // eslint-disable-next-line no-console
  console.log(`API listening on http://localhost:${port}`);
  if (process.env.NODE_ENV === 'production' && !String(process.env.LOGIN_PROXY_SECRET || '').trim()) {
    // eslint-disable-next-line no-console
    console.warn('[auth] LOGIN_PROXY_SECRET no está configurado: todos los logins vía Next comparten un único límite por IP.');
  }
}

bootstrap();
