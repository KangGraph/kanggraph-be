import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { DatabaseModule } from '../database/database.module.js';
import { FilesModule } from '../files/files.module.js';
import { DocumentsController } from './documents.controller.js';
import { DocumentsRepository } from './documents.repository.js';
import { DocumentsService } from './documents.service.js';
import { DocumentsWorker } from './documents.worker.js';
import { RagClient } from './rag-client.service.js';

@Module({
  imports: [AuthModule, DatabaseModule, FilesModule],
  controllers: [DocumentsController],
  providers: [RagClient, DocumentsRepository, DocumentsService, DocumentsWorker],
  exports: [DocumentsService],
})
export class DocumentsModule {}
