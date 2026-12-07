import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { FilesModule } from '../files/files.module.js';
import { DocumentsController } from './documents.controller.js';
import { DocumentsService } from './documents.service.js';
import { RagClient } from './rag-client.service.js';

@Module({
  imports: [AuthModule, FilesModule],
  controllers: [DocumentsController],
  providers: [
    RagClient,
    DocumentsService,
  ],
  exports: [DocumentsService],
})
export class DocumentsModule {}
