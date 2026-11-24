import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { ArtifactsController } from './artifacts.controller.js';
import { ArtifactsService } from './artifacts.service.js';
import { ArtifactsRepository } from './artifacts.repository.js';
@Module({imports:[DatabaseModule,AuthModule],controllers:[ArtifactsController],providers:[ArtifactsService,ArtifactsRepository]})
export class ArtifactsModule{}
