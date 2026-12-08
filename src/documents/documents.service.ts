import {
  BadRequestException,
  GoneException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomUUID } from 'node:crypto';
import type { UploadedFile } from '../files/files.service.js';
import { FilesService } from '../files/files.service.js';
import {
  RagBusyError,
  RagClient,
  RagPageLimitError,
  RagUnavailableError,
  RagWorkerDocumentExpiredError,
  RagWorkerDocumentMissingError,
  type RagPrivateAnswer,
} from './rag-client.service.js';
import {
  RagDocumentBusyError,
  RagDocumentsRepository,
  type RagDocument,
} from './rag-documents.repository.js';

const defaultMaximumBytes = 5 * 1024 * 1024;
const defaultMaximumPages = 10;
const documentRetentionMs = 24 * 60 * 60 * 1000;
const maximumQuestionDocuments = 8;
const maximumQuestionSourceBytes = 20 * 1024 * 1024;
const documentIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const sha256Pattern = /^[0-9a-f]{64}$/;
const eligibleStatuses = new Set(['queued', 'ready', 'failed', 'indexing']);
type SelectedDocument = { record: RagDocument; body: Buffer };
type DocumentGroup = { sha256: string; documents: SelectedDocument[] };
type DocumentAnswer = { answer: string; citations: Array<{ documentId: string; page: number }> };

@Injectable()
export class DocumentsService {
  constructor(
    private readonly config: ConfigService,
    private readonly files: FilesService,
    private readonly rag: RagClient,
    private readonly documents: RagDocumentsRepository,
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
      throw new BadRequestException('Explicit consent is required to process this PDF');
    }
    if (!file || !Buffer.isBuffer(file.buffer) || file.size !== file.buffer.byteLength) {
      throw new BadRequestException('A PDF file is required');
    }
    if (file.size > this.maxUploadBytes || file.buffer.byteLength > this.maxUploadBytes) {
      throw new PayloadTooLargeException('PDF exceeds the configured size limit');
    }
    if (file.mimetype !== 'application/pdf' || !this.isPdf(file.buffer)) {
      throw new BadRequestException('File must be a valid PDF');
    }
    this.assertAvailable();

    const contentSha256 = createHash('sha256').update(file.buffer).digest('hex');
    try {
      const { attachment } = await this.files.uploadRagDocument(userId, file, {
        contentSha256,
        expiresAt: new Date(Date.now() + documentRetentionMs),
      });
      return { id: attachment.id, name: attachment.name };
    } catch {
      throw new ServiceUnavailableException('Document storage is unavailable');
    }
  }

  ask(
    userId: string,
    id: string,
    question: string,
    consent: boolean,
  ): Promise<DocumentAnswer> {
    return this.askMany(userId, [id], question, consent);
  }

  async askMany(
    userId: string,
    ids: string[],
    question: string,
    consent: boolean,
  ): Promise<DocumentAnswer> {
    if (consent !== true) {
      throw new BadRequestException('Explicit consent is required to process this PDF');
    }
    if (
      ids.length < 1 ||
      ids.length > maximumQuestionDocuments ||
      ids.some((id) => !documentIdPattern.test(id)) ||
      new Set(ids).size !== ids.length
    ) {
      throw new BadRequestException('Document selection is invalid');
    }
    if (typeof question !== 'string' || !question.trim() || question.length > 4000) {
      throw new BadRequestException('Question must contain 1 to 4000 characters');
    }
    this.assertAvailable();

    let records: RagDocument[];
    try {
      records = await this.documents.findManyOwned(userId, ids);
    } catch {
      throw new ServiceUnavailableException('Document RAG is unavailable');
    }
    if (records.length !== ids.length) throw new NotFoundException('Document not found');
    const byId = new Map(records.map((record) => [record.id, record]));
    const ordered = ids.map((id) => byId.get(id)).filter((record): record is RagDocument => record !== undefined);
    ordered.forEach((record) => this.assertEligibleRecord(userId, record));
    const prefixes = ordered.map(({ userId: owner, contentSha256 }) => ({
      userId: owner,
      contentSha256,
    }));

    try {
      return await this.documents.withPrefixLocks(prefixes, () =>
        this.askWithLockedDocuments(userId, ids, question.trim()),
      );
    } catch (error) {
      this.mapWorkerError(error);
    }
  }

  private async askWithLockedDocuments(userId: string, ids: string[], question: string) {
    let records: RagDocument[];
    try {
      records = await this.documents.findManyOwned(userId, ids);
    } catch {
      throw new ServiceUnavailableException('Document RAG is unavailable');
    }
    if (records.length !== ids.length) throw new NotFoundException('Document not found');
    const byId = new Map(records.map((record) => [record.id, record]));
    const ordered = ids.map((id) => byId.get(id)).filter((record): record is RagDocument => record !== undefined);
    ordered.forEach((record) => this.assertEligibleRecord(userId, record));

    const selected = await this.loadAndVerifyFiles(userId, ordered);
    const groups = groupDocuments(selected);
    const leaseToken = randomUUID();
    const leaseExpiresAt = new Date(Date.now() + 2 * this.workerTimeoutMs + 60_000);
    if (!await this.documents.claimForRequest(userId, ordered, leaseToken, leaseExpiresAt)) {
      throw new RagDocumentBusyError();
    }

    try {
      const pages = new Map<string, number>();
      for (const group of groups) {
        const storedPages = group.documents.map(({ record }) => record.totalPages);
        const canReuse = group.documents.every(({ record }) =>
          record.status === 'ready' && Number.isInteger(record.totalPages) &&
          Number(record.totalPages) > 0 && storedPages.every((value) => value === storedPages[0]),
        );
        if (canReuse) {
          pages.set(group.sha256, Number(storedPages[0]));
        } else {
          pages.set(group.sha256, await this.indexGroup(userId, group));
        }
      }
      await this.markGroupsReady(userId, groups, leaseToken, pages);

      let answer: RagPrivateAnswer;
      try {
        answer = await this.rag.askPrivateDocuments({
          ownerId: userId,
          documentIds: groups.map(({ sha256 }) => sha256),
          question,
        });
      } catch (error) {
        if (!(error instanceof RagWorkerDocumentMissingError || error instanceof RagWorkerDocumentExpiredError)) {
          throw error;
        }
        if (!await this.documents.claimForRequest(userId, ordered, leaseToken, leaseExpiresAt)) {
          throw new RagDocumentBusyError();
        }
        for (const group of groups) pages.set(group.sha256, await this.indexGroup(userId, group));
        await this.markGroupsReady(userId, groups, leaseToken, pages);
        answer = await this.rag.askPrivateDocuments({
          ownerId: userId,
          documentIds: groups.map(({ sha256 }) => sha256),
          question,
        });
      }
      this.assertCitationPages(answer, groups, pages);
      return mapAnswerToDocuments(answer, groups);
    } catch (error) {
      await this.documents.markFailed(userId, ordered, leaseToken).catch(() => undefined);
      throw error;
    }
  }

  private async loadAndVerifyFiles(userId: string, records: RagDocument[]): Promise<SelectedDocument[]> {
    const selected: SelectedDocument[] = [];
    let totalBytes = 0;
    for (const record of records) {
      this.assertEligibleRecord(userId, record);
      let file: Awaited<ReturnType<FilesService['getOwned']>>;
      try {
        file = await this.files.getOwned(userId, record.id);
      } catch (error) {
        if (error instanceof NotFoundException) throw error;
        throw new ServiceUnavailableException('Document storage is unavailable');
      }
      if (
        file.type !== 'application/pdf' ||
        !this.isPdf(file.body) ||
        file.size !== file.body.byteLength ||
        file.size > this.maxUploadBytes ||
        createHash('sha256').update(file.body).digest('hex') !== record.contentSha256
      ) {
        throw new NotFoundException('Document not found');
      }
      totalBytes += file.body.byteLength;
      if (totalBytes > maximumQuestionSourceBytes) {
        throw new PayloadTooLargeException('Selected documents exceed the request size limit');
      }
      selected.push({ record, body: file.body });
    }
    return selected;
  }

  private async indexGroup(userId: string, group: DocumentGroup) {
    const [{ body }] = group.documents;
    const result = await this.rag.indexPrivateDocument({
      ownerId: userId,
      documentId: group.sha256,
      pdf: body,
    });
    if (result.pages > this.maxPages) {
      throw new PayloadTooLargeException('PDF exceeds the configured page limit');
    }
    return result.pages;
  }

  private async markGroupsReady(
    userId: string,
    groups: DocumentGroup[],
    leaseToken: string,
    pages: Map<string, number>,
  ) {
    for (const group of groups) {
      if (!await this.documents.markReady(userId, group.documents.map(({ record }) => record), leaseToken, pages.get(group.sha256)!)) {
        throw new GoneException('Document has expired');
      }
    }
  }

  private assertCitationPages(answer: RagPrivateAnswer, groups: DocumentGroup[], pages: Map<string, number>) {
    const pageLimits = new Map(groups.map(({ sha256 }) => [sha256, pages.get(sha256)]));
    if (answer.citations.some(({ documentId, page }) => page > (pageLimits.get(documentId) ?? 0))) {
      throw new ServiceUnavailableException('Document RAG returned invalid citations');
    }
  }

  private assertEligibleRecord(userId: string, record: RagDocument) {
    if (
      record.userId !== userId ||
      record.managedBy !== 'private_worker' ||
      !sha256Pattern.test(record.contentSha256) ||
      record.objectPrefix !== `docs/${userId}/${record.contentSha256}/`
    ) {
      throw new NotFoundException('Document not found');
    }
    if (!(record.expiresAt instanceof Date) || !Number.isFinite(record.expiresAt.getTime())) {
      throw new ServiceUnavailableException('Document RAG is unavailable');
    }
    if (record.expiresAt.getTime() <= Date.now()) throw new GoneException('Document has expired');
    if (record.status === 'indexing' && record.leaseExpiresAt instanceof Date && record.leaseExpiresAt.getTime() > Date.now()) {
      throw new HttpException('Document RAG is busy', HttpStatus.TOO_MANY_REQUESTS);
    }
    if (!eligibleStatuses.has(record.status)) throw new GoneException('Document has expired');
  }

  private mapWorkerError(error: unknown): never {
    if (error instanceof HttpException || error instanceof NotFoundException) throw error;
    if (error instanceof RagDocumentBusyError || error instanceof RagBusyError) {
      throw new HttpException('Document RAG is busy', HttpStatus.TOO_MANY_REQUESTS);
    }
    if (error instanceof RagPageLimitError) {
      throw new PayloadTooLargeException('PDF exceeds the configured page limit');
    }
    if (error instanceof RagUnavailableError || error instanceof RagWorkerDocumentMissingError || error instanceof RagWorkerDocumentExpiredError) {
      throw new ServiceUnavailableException('Document RAG is unavailable');
    }
    throw new ServiceUnavailableException('Document RAG is unavailable');
  }

  private isPdf(buffer: Buffer) {
    return (
      buffer.subarray(0, 1024).includes(Buffer.from('%PDF-')) &&
      buffer.subarray(-1024).toString('latin1').includes('%%EOF')
    );
  }

  private assertAvailable() {
    if (!this.isAvailable()) throw new ServiceUnavailableException('Document RAG is unavailable');
  }

  private isAvailable() {
    return this.config.get<boolean>('RAG_ENABLED') === true && this.rag.isConfigured();
  }

  private get maxUploadBytes() {
    return this.config.get<number>('RAG_MAX_UPLOAD_BYTES') ?? defaultMaximumBytes;
  }

  private get maxPages() {
    return this.config.get<number>('RAG_MAX_PAGES') ?? defaultMaximumPages;
  }

  private get workerTimeoutMs() {
    return this.config.get<number>('RAG_INDEX_TIMEOUT_MS') ?? 4 * 60_000;
  }
}

function groupDocuments(documents: SelectedDocument[]): DocumentGroup[] {
  const groups = new Map<string, SelectedDocument[]>();
  for (const document of documents) {
    const group = groups.get(document.record.contentSha256) ?? [];
    group.push(document);
    groups.set(document.record.contentSha256, group);
  }
  return [...groups].map(([sha256, records]) => ({ sha256, documents: records }));
}

function mapAnswerToDocuments(answer: RagPrivateAnswer, groups: DocumentGroup[]): DocumentAnswer {
  const documentForHash = new Map(groups.map(({ sha256, documents }) => [sha256, documents[0]!.record.id]));
  const seen = new Set<string>();
  const citations = answer.citations.flatMap(({ documentId, page }) => {
    const id = documentForHash.get(documentId);
    if (!id) throw new ServiceUnavailableException('Document RAG returned invalid citations');
    const key = `${id}:${page}`;
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ documentId: id, page }];
  });
  return { answer: answer.answer, citations };
}
