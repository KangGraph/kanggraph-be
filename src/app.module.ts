import { Module } from '@nestjs/common';
import { ChatsModule } from './chats/chats.module.js';
import { AuthModule } from './auth/auth.module.js';
import { ModelsModule } from './models/models.module.js';
import { DatabaseModule } from './database/database.module.js';
import { AppConfigModule } from './config/config.module.js';
import { ArtifactsModule } from './artifacts/artifacts.module.js';
import { FilesModule } from './files/files.module.js';
import { DocumentsModule } from './documents/documents.module.js';
import { HealthController } from './health/health.controller.js';

@Module({
  imports: [AppConfigModule, DatabaseModule, AuthModule, ModelsModule, ChatsModule, ArtifactsModule, FilesModule, DocumentsModule],
  controllers: [HealthController],
})
export class AppModule {}
