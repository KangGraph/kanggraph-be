import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { FilesController } from './files.controller.js';
import { FilesService } from './files.service.js';
@Module({imports:[DatabaseModule,AuthModule],controllers:[FilesController],providers:[FilesService],exports:[FilesService]})
export class FilesModule{}
