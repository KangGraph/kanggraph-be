import { ConfigService } from '@nestjs/config';
import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { DatabaseModule } from '../database/database.module.js';
import { DocumentsController } from './documents.controller.js';
import { DocumentsRepository } from './documents.repository.js';
import { DocumentsService } from './documents.service.js';
import { DocumentsWorker } from './documents.worker.js';
import { createRagS3Client, RAG_S3_CLIENT } from './rag-storage.js';
import { RagClient } from './rag-client.service.js';

@Module({
  imports: [AuthModule, DatabaseModule],
  controllers: [DocumentsController],
  providers: [
    RagClient,
    DocumentsRepository,
    DocumentsService,
    DocumentsWorker,
    {
      provide: RAG_S3_CLIENT,
      inject: [ConfigService],
      useFactory: (config: ConfigService) => createRagS3Client(config),
    },
  ],
  exports: [DocumentsService],
})
export class DocumentsModule {}
