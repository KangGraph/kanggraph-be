import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { z } from 'zod';

@Module({
  imports: [ConfigModule.forRoot({ isGlobal: true, validate: (env) => z.object({ DATABASE_URL: z.string().min(1), PORT: z.coerce.number().int().positive().default(3001), AUTH_SECRET: z.string().min(32), GEMINI: z.string().min(1) }).parse(env) })],
  exports: [ConfigModule],
})
export class AppConfigModule {}
