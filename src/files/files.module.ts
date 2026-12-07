import { S3Client } from '@aws-sdk/client-s3';
import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { DatabaseModule } from '../database/database.module.js';
import { FilesController } from './files.controller.js';
import { FilesService } from './files.service.js';

@Module({
  imports: [DatabaseModule, AuthModule],
  controllers: [FilesController],
  providers: [
    FilesService,
    {
      provide: S3Client,
      useFactory: () => new S3Client({ forcePathStyle: true }),
    },
  ],
  exports: [FilesService, S3Client],
})
export class FilesModule {}
