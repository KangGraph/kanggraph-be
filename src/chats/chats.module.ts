import { Module } from '@nestjs/common';
import { ChatsController } from './chats.controller.js';
import { ChatsService } from './chats.service.js';
import { DatabaseModule } from '../database/database.module.js';
import { ChatsRepository } from './chats.repository.js';
import { ModelsModule } from '../models/models.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { FilesModule } from '../files/files.module.js';
import { DocumentsModule } from '../documents/documents.module.js';
import { ChatRateLimitService } from './chat-rate-limit.service.js';

@Module({ imports: [DatabaseModule, ModelsModule, AuthModule, FilesModule, DocumentsModule], controllers: [ChatsController], providers: [ChatsService, ChatsRepository, ChatRateLimitService], exports: [ChatsService] })
export class ChatsModule {}
