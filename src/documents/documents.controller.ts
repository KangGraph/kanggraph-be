import {
  ArgumentsHost,
  BadRequestException,
  Body,
  Catch,
  Controller,
  Delete,
  ExceptionFilter,
  Get,
  HttpCode,
  Param,
  PayloadTooLargeException,
  Post,
  Query,
  Req,
  Res,
  UploadedFile as UploadedFileParam,
  UseFilters,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Request, Response } from 'express';
import { AuthService } from '../auth/auth.service.js';
import { type UploadedFile } from '../files/files.service.js';
import { DocumentsService } from './documents.service.js';
import { RAG_MAX_UPLOAD_BYTES_CEILING } from './rag-limits.js';

const maximumMultipartBytes = RAG_MAX_UPLOAD_BYTES_CEILING;

@Catch(PayloadTooLargeException)
export class DocumentUploadPayloadTooLargeFilter implements ExceptionFilter {
  catch(exception: PayloadTooLargeException, host: ArgumentsHost) {
    const response = host.switchToHttp().getResponse<Response>();
    const original = exception.getResponse();
    const existing =
      typeof original === 'object' && original !== null && 'code' in original
        ? (original as { code: unknown; message?: unknown })
        : undefined;
    const body =
      existing?.code === 'too_many_pages' || existing?.code === 'pdf_too_large'
        ? { code: existing.code, message: String(existing.message) }
        : { code: 'pdf_too_large', message: 'PDF exceeds the configured size limit' };
    response.status(413).json(body);
  }
}

@Controller('documents')
export class DocumentsController {
  constructor(
    private readonly documents: DocumentsService,
    private readonly auth: AuthService,
  ) {}

  private token(req: Request) {
    return req.cookies?.kg_session as string | undefined;
  }

  @Get()
  async list(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const user = await this.auth.user(this.token(req));
    res.setHeader('Cache-Control', 'private, no-store');
    return this.documents.list(user.id);
  }

  @Get('config')
  async config(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const user = await this.auth.user(this.token(req));
    res.setHeader('Cache-Control', 'private, no-store');
    return this.documents.publicConfig(user.id);
  }

  @Post()
  @UseFilters(DocumentUploadPayloadTooLargeFilter)
  @UseInterceptors(
    FileInterceptor('file', { limits: { fileSize: maximumMultipartBytes } }),
  )
  async upload(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @UploadedFileParam() file: UploadedFile | undefined,
    @Body('acceptProcessing') acceptProcessing?: string,
  ) {
    const user = await this.auth.user(this.token(req));
    if (acceptProcessing !== 'true') {
      throw new BadRequestException(
        'Explicit consent is required to process this PDF',
      );
    }
    res.setHeader('Cache-Control', 'private, no-store');
    return this.documents.upload(user.id, file, acceptProcessing);
  }

  @Get(':id/crop')
  async crop(
    @Param('id') id: string,
    @Req() req: Request,
    @Query('page') page: unknown,
    @Query('chunkId') chunkId: unknown,
    @Res() res: Response,
  ) {
    const user = await this.auth.user(this.token(req));
    res.setHeader('Cache-Control', 'private, no-store');
    const crop = await this.documents.crop(user.id, id, page, chunkId);
    res.setHeader('Content-Type', crop.contentType);
    res.status(200).send(crop.body);
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param('id') id: string,
  ) {
    const user = await this.auth.user(this.token(req));
    res.setHeader('Cache-Control', 'private, no-store');
    await this.documents.deleteDocument(user.id, id);
  }
}
