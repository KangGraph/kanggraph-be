import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  Post,
  Req,
  Res,
  UploadedFile as UploadedFileParam,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Request, Response } from 'express';
import { AuthService } from '../auth/auth.service.js';
import { type UploadedFile } from '../files/files.service.js';
import {
  documentIdSchema,
  documentQuestionSchema,
} from './documents.schemas.js';
import { DocumentsService } from './documents.service.js';

const maximumMultipartBytes = 5 * 1024 * 1024;

@Controller('documents')
export class DocumentsController {
  constructor(
    private readonly documents: DocumentsService,
    private readonly auth: AuthService,
  ) {}

  private token(req: Request) {
    return req.cookies?.kg_session as string | undefined;
  }

  @Get('config')
  async config(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    await this.auth.user(this.token(req));
    res.setHeader('Cache-Control', 'private, no-store');
    return this.documents.publicConfig();
  }

  @Post()
  @HttpCode(202)
  @UseInterceptors(
    FileInterceptor('file', { limits: { fileSize: maximumMultipartBytes } }),
  )
  async upload(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @UploadedFileParam() file: UploadedFile | undefined,
    @Body('acceptProcessing') acceptProcessing?: string,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    const user = await this.auth.user(this.token(req));
    if (acceptProcessing !== 'true') {
      throw new BadRequestException(
        'Explicit consent is required to process this PDF',
      );
    }
    res.setHeader('Cache-Control', 'private, no-store');
    return this.documents.upload(user.id, file, idempotencyKey);
  }

  @Get(':id')
  async status(
    @Param('id', { schema: documentIdSchema }) id: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const user = await this.auth.user(this.token(req));
    res.setHeader('Cache-Control', 'private, no-store');
    return this.documents.status(user.id, id);
  }

  @Post(':id/questions')
  @HttpCode(200)
  async ask(
    @Param('id', { schema: documentIdSchema }) id: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body({ schema: documentQuestionSchema }) body: { question: string },
  ) {
    const user = await this.auth.user(this.token(req));
    res.setHeader('Cache-Control', 'private, no-store');
    return this.documents.ask(user.id, id, body.question);
  }

  @Get(':id/citations/:chunkId/crop')
  async crop(
    @Param('id', { schema: documentIdSchema }) id: string,
    @Param('chunkId') chunkId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const user = await this.auth.user(this.token(req));
    const crop = await this.documents.crop(user.id, id, chunkId);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.type('image/png').send(crop);
  }
}
