import {
  BadRequestException,
  Injectable,
  HttpException,
  HttpStatus,
  NotFoundException,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { UploadedFile } from '../files/files.service.js';
import { FilesService } from '../files/files.service.js';
import {
  RagBusyError,
  RagClient,
  RagPageLimitError,
  RagStaleIndexError,
  type RagAnswer,
} from './rag-client.service.js';

const defaultMaximumBytes = 5 * 1024 * 1024;
const defaultMaximumPages = 10;

@Injectable()
export class DocumentsService {
  constructor(
    private readonly config: ConfigService,
    private readonly files: FilesService,
    private readonly rag: RagClient,
  ) {}

  publicConfig() {
    return {
      enabled: this.isAvailable(),
      maxUploadBytes: this.maxUploadBytes,
      maxPages: this.maxPages,
    };
  }

  async upload(userId: string, file: UploadedFile | undefined, consent?: string) {
    if (consent !== 'true') {
      throw new BadRequestException(
        'Explicit consent is required to process this PDF',
      );
    }
    if (!file || !Buffer.isBuffer(file.buffer)) {
      throw new BadRequestException('A PDF file is required');
    }
    if (file.size > this.maxUploadBytes || file.buffer.byteLength > this.maxUploadBytes) {
      throw new PayloadTooLargeException('PDF exceeds the configured size limit');
    }
    if (file.mimetype !== 'application/pdf' || !this.isPdf(file.buffer)) {
      throw new BadRequestException('File must be a valid PDF');
    }
    this.assertAvailable();

    try {
      const { attachment } = await this.files.upload(userId, file);
      return { id: attachment.id, name: attachment.name };
    } catch {
      throw new ServiceUnavailableException('Document storage is unavailable');
    }
  }

  async ask(
    userId: string,
    id: string,
    question: string,
    consent: boolean,
  ): Promise<Pick<RagAnswer, 'answer' | 'citations'>> {
    if (consent !== true) {
      throw new BadRequestException(
        'Explicit consent is required to process this PDF',
      );
    }
    if (typeof question !== 'string' || !question.trim() || question.length > 4000) {
      throw new BadRequestException(
        'Question must contain 1 to 4000 characters',
      );
    }

    let file: Awaited<ReturnType<FilesService['getOwned']>>;
    try {
      file = await this.files.getOwned(userId, id);
    } catch (error) {
      if (error instanceof NotFoundException) throw error;
      throw new ServiceUnavailableException('Document storage is unavailable');
    }
    if (file.type !== 'application/pdf' || !this.isPdf(file.body)) {
      throw new BadRequestException('File must be a valid PDF');
    }
    if (file.size > this.maxUploadBytes || file.body.byteLength > this.maxUploadBytes) {
      throw new PayloadTooLargeException('PDF exceeds the configured size limit');
    }
    this.assertAvailable();

    try {
      const fingerprint = await this.rag.fingerprint();
      const index = await this.files.getRagIndex(userId, id, fingerprint);
      if (index !== undefined) {
        try {
          const answer = await this.rag.answer({ question: question.trim(), index });
          return { answer: answer.answer, citations: answer.citations };
        } catch (error) {
          if (!(error instanceof RagStaleIndexError)) throw error;
        }
      }

      const answer = await this.rag.answer({ question: question.trim(), pdf: file.body });
      if (!answer.index) {
        throw new ServiceUnavailableException('Document RAG is unavailable');
      }
      await this.files.putRagIndex(userId, id, fingerprint, answer.index);
      return { answer: answer.answer, citations: answer.citations };
    } catch (error) {
      if (
        error instanceof HttpException ||
        error instanceof NotFoundException
      ) {
        throw error;
      }
      if (error instanceof RagBusyError) {
        throw new HttpException('Document RAG is busy', HttpStatus.TOO_MANY_REQUESTS);
      }
      if (error instanceof RagPageLimitError) {
        throw new PayloadTooLargeException(
          'PDF exceeds the configured page limit',
        );
      }
      throw new ServiceUnavailableException('Document RAG is unavailable');
    }
  }

  private isPdf(buffer: Buffer) {
    return (
      buffer.subarray(0, 1024).includes(Buffer.from('%PDF-')) &&
      buffer.subarray(-1024).toString('latin1').includes('%%EOF')
    );
  }

  private assertAvailable() {
    if (!this.isAvailable()) {
      throw new ServiceUnavailableException('Document RAG is unavailable');
    }
  }

  private isAvailable() {
    return (
      this.config.get<boolean>('RAG_ENABLED') === true &&
      this.rag.isConfigured()
    );
  }

  private get maxUploadBytes() {
    return this.config.get<number>('RAG_MAX_UPLOAD_BYTES') ?? defaultMaximumBytes;
  }

  private get maxPages() {
    return this.config.get<number>('RAG_MAX_PAGES') ?? defaultMaximumPages;
  }
}
