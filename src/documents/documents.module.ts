import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { FilesModule } from '../files/files.module.js';
import { DatabaseModule } from '../database/database.module.js';
import { DocumentsController } from './documents.controller.js';
import { DocumentsService } from './documents.service.js';
import { RagClient } from './rag-client.service.js';
import { RagDocumentsRepository } from './rag-documents.repository.js';
import { RagArtifactExpiryService } from './rag-artifact-expiry.service.js';
import { RagIndexingService } from './rag-indexing.service.js';
import { RagWorkerArtifactsService } from './rag-worker-artifacts.service.js';

@Module({
  imports: [AuthModule, DatabaseModule, FilesModule],
  controllers: [DocumentsController],
  providers: [
    RagClient,
    RagDocumentsRepository,
    RagWorkerArtifactsService,
    RagIndexingService,
    RagArtifactExpiryService,
    DocumentsService,
  ],
  exports: [DocumentsService],
})
export class DocumentsModule {}
