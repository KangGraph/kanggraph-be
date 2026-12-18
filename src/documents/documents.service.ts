import {
  BadRequestException,
  ConflictException,
  GoneException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  Optional,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import type { UploadedFile } from '../files/files.service.js';
import { FilesService } from '../files/files.service.js';
import { RagBusyError, RagClient, RagInvalidPdfError, RagPageLimitError, RagProviderQuotaError, RagUnavailableError, RagWorkerDocumentExpiredError, RagWorkerDocumentMissingError, type RagAskStrategy, type RagPrivateAnswer, type RagPrivateCitation, type RagStrategy } from './rag-client.service.js';
import { RagArtifactExpiryService } from './rag-artifact-expiry.service.js';
import {
  RagDocumentBusyError,
  RagDocumentsRepository,
  RagUploadQuotaError,
  type RagDocument,
} from './rag-documents.repository.js';
import { RagIndexingService } from './rag-indexing.service.js';
import {
  RAG_DEFAULT_MAX_PAGES,
  RAG_DEFAULT_MAX_PAGES_PER_DAY,
  RAG_MAX_UPLOAD_BYTES_CEILING,
} from './rag-limits.js';

const defaultMaximumBytes = RAG_MAX_UPLOAD_BYTES_CEILING;
const defaultMaximumPages = RAG_DEFAULT_MAX_PAGES;
const defaultMaxPagesPerDay = RAG_DEFAULT_MAX_PAGES_PER_DAY;
const defaultMaxActiveDocuments = 5;
const defaultMaxUploadsPerDay = 10;
const defaultRetentionHours = 24;
const maximumQuestionDocuments = 5;
const maximumQuestionSourceBytes = maximumQuestionDocuments * RAG_MAX_UPLOAD_BYTES_CEILING;
const retryDelayMs = 5 * 60 * 1000;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const documentIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const sha256Pattern = /^[0-9a-f]{64}$/;
const activeStatuses = new Set(['queued', 'indexing', 'ready', 'failed']);
type SelectedDocument = { record: RagDocument };
type DocumentGroup = { sha256: string; documents: SelectedDocument[] };
export type DocumentCitation = { documentId: string; page: number; chunkId: string; fileName: string };
export type DocumentAnswer = { answer: string; citations: DocumentCitation[] };
export type DocumentAskEvent =
  | { type: 'retrieval'; sources: DocumentCitation[] }
  | { type: 'delta'; text: string }
  | { type: 'answer'; answer: DocumentAnswer };
export type DocumentAskStream = {
  events: AsyncIterable<DocumentAskEvent>;
  close(): Promise<void>;
};

export type DocumentStatus = 'queued' | 'indexing' | 'ready' | 'failed';
export type DocumentView = {
  id: string;
  name: string;
  status: DocumentStatus;
  readyStrategies: RagAskStrategy[];
  expiresAt: string;
  stage: string | null;
  processedPages: number | null;
  totalPages: number | null;
  errorCode: string | null;
};

@Injectable()
export class DocumentsService {
  constructor(
    private readonly config: ConfigService,
    private readonly files: FilesService,
    private readonly rag: RagClient,
    private readonly documents: RagDocumentsRepository,
    @Optional() private readonly indexer?: RagIndexingService,
    @Optional() private readonly expiry?: RagArtifactExpiryService,
  ) {}

  async publicConfig(userId: string) {
    let usage: { uploads: number; pages: number };
    try {
      usage = await this.documents.dailyUsageOwned(userId);
    } catch {
      throw new ServiceUnavailableException('Document RAG is unavailable');
    }
    return {
      enabled: this.isAvailable(),
      maxUploadBytes: this.maxUploadBytes,
      maxPages: this.maxPages,
      maxPagesPerDay: this.maxPagesPerDay,
      maxActiveDocuments: this.maxActiveDocuments,
      maxUploadsPerDay: this.maxUploadsPerDay,
      remainingPagesToday: Math.max(0, this.maxPagesPerDay - usage.pages),
      remainingUploadsToday: Math.max(0, this.maxUploadsPerDay - usage.uploads),
      retentionHours: this.retentionHours,
    };
  }

  async list(userId: string): Promise<DocumentView[]> {
    try {
      const records = await this.documents.listActiveOwned(userId);
      return records.map((record) => toDocumentView(record));
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new ServiceUnavailableException('Document RAG is unavailable');
    }
  }

  async upload(
    userId: string,
    file: UploadedFile | undefined,
    consent?: string,
  ): Promise<DocumentView> {
    if (consent !== 'true') {
      throw new BadRequestException('Explicit consent is required to process this PDF');
    }
    if (!file || !Buffer.isBuffer(file.buffer) || file.size !== file.buffer.byteLength) {
      throw uploadHttpError('invalid_pdf', 'File must be a valid PDF');
    }
    if (file.size > this.maxUploadBytes || file.buffer.byteLength > this.maxUploadBytes) {
      throw uploadHttpError('pdf_too_large', 'PDF exceeds the configured size limit');
    }
    if (file.mimetype !== 'application/pdf' || !this.isPdf(file.buffer)) {
      throw uploadHttpError('invalid_pdf', 'File must be a valid PDF');
    }
    this.assertAvailable();

    const contentSha256 = createHash('sha256').update(file.buffer).digest('hex');
    let pages: number;
    try {
      pages = await this.rag.countPrivatePdfPages({
        ownerId: userId,
        documentId: contentSha256,
        pdf: file.buffer,
        maxPages: this.maxPages,
      });
    } catch (error) {
      this.mapUploadWorkerError(error);
    }
    if (!Number.isInteger(pages) || pages < 1) {
      throw new ServiceUnavailableException('Document RAG is unavailable');
    }
    if (pages > this.maxPages) {
      throw uploadHttpError('too_many_pages', 'PDF exceeds the configured page limit');
    }
    const expiresAt = new Date(Date.now() + this.retentionHours * 60 * 60 * 1000);
    let attachment: { id: string; name: string };
    try {
      ({ attachment } = await this.files.uploadRagDocument(userId, file, {
        contentSha256,
        expiresAt,
        pages,
        maxActiveDocuments: this.maxActiveDocuments,
        maxUploadsPerDay: this.maxUploadsPerDay,
        maxPagesPerDay: this.maxPagesPerDay,
      }));
    } catch (error) {
      if (error instanceof RagUploadQuotaError) {
        if (error.reason === 'active') {
          throw uploadHttpError('active_document_limit', 'Active document limit reached');
        }
        if (error.reason === 'daily') {
          throw uploadHttpError('daily_upload_limit', 'Daily upload limit reached. Try again after 00:00 UTC.');
        }
        throw uploadHttpError('daily_page_limit', 'Daily page limit reached. Try again after 00:00 UTC.');
      }
      if (error instanceof BadRequestException) throw error;
      throw new ServiceUnavailableException('Document storage is unavailable');
    }

    let record: RagDocument | undefined;
    try {
      record = await this.documents.findOwned(userId, attachment.id);
    } catch {
      throw new ServiceUnavailableException('Document storage is unavailable');
    }
    if (!record) throw new ServiceUnavailableException('Document storage is unavailable');
    this.indexer?.wake();
    return toDocumentView(record, attachment.name);
  }

  async deleteDocument(userId: string, id: string): Promise<void> {
    if (!uuidPattern.test(id)) throw new NotFoundException('Document not found');
    let record: RagDocument | undefined;
    try {
      record = await this.documents.findOwned(userId, id);
    } catch {
      throw new ServiceUnavailableException('Document storage is unavailable');
    }
    if (!this.isDeletableRecord(userId, record)) {
      throw new NotFoundException('Document not found');
    }
    this.indexer?.cancel(id);
    const retryAt = new Date(Date.now() + retryDelayMs);
    try {
      await this.documents.withPrefixLocks(
        [{ userId, contentSha256: record.contentSha256 }],
        async () => {
          const current = await this.documents.findOwned(userId, id);
          if (!this.isDeletableRecord(userId, current)) {
            throw new NotFoundException('Document not found');
          }
          const marked = await this.documents.beginDocumentDelete(userId, id);
          if (!marked) throw new NotFoundException('Document not found');
          try {
            if (this.expiry) {
              await this.expiry.cleanupLockedPrefix(
                userId,
                current.contentSha256,
                retryAt,
              );
            } else {
              await this.files.deleteRagDocumentSource(userId, id);
              await this.documents.completeCleanup(userId, current.contentSha256);
            }
          } catch {
            await this.documents
              .deferCleanup(userId, current.contentSha256, retryAt)
              .catch(() => undefined);
          }
        },
      );
    } catch (error) {
      if (error instanceof HttpException) throw error;
      if (error instanceof RagDocumentBusyError) {
        throw new HttpException('Document RAG is busy', HttpStatus.TOO_MANY_REQUESTS);
      }
      throw new ServiceUnavailableException('Document storage is unavailable');
    }
  }

  ask(
    userId: string,
    id: string,
    question: string,
    consent: boolean,
    strategy: RagAskStrategy = 'kg',
  ): Promise<DocumentAnswer> {
    return this.askMany(userId, [id], question, consent, strategy);
  }

  async askMany(
    userId: string,
    ids: string[],
    question: string,
    consent: boolean,
    strategy: RagAskStrategy = 'kg',
  ): Promise<DocumentAnswer> {
    this.validateAskRequest(ids, question, consent);
    this.normalizeStrategy(strategy);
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
    ordered.forEach((record) => this.assertAskEligibleRecord(userId, record, strategy));
    const prefixes = ordered.map(({ userId: owner, contentSha256 }) => ({
      userId: owner,
      contentSha256,
    }));

    try {
      return await this.documents.withPrefixLocks(prefixes, () =>
        this.askWithLockedDocuments(userId, ids, question.trim(), strategy),
      );
    } catch (error) {
      this.mapWorkerError(error);
    }
  }

  async openAskMany(
    userId: string,
    ids: string[],
    question: string,
    consent: boolean,
    strategy: RagAskStrategy = 'kg',
  ): Promise<DocumentAskStream> {
    this.validateAskRequest(ids, question, consent);
    const normalizedStrategy = this.normalizeStrategy(strategy);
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
    ordered.forEach((record) => this.assertAskEligibleRecord(userId, record, normalizedStrategy));
    const prefixes = ordered.map(({ userId: owner, contentSha256 }) => ({
      userId: owner,
      contentSha256,
    }));

    let locks: { release: () => Promise<void> };
    try {
      locks = await this.documents.acquirePrefixLocks(prefixes);
    } catch (error) {
      this.mapWorkerError(error);
    }
    const controller = new AbortController();
    let closed = false;
    let cancelWorker: (() => void) | undefined;
    const close = async () => {
      if (closed) return;
      closed = true;
      controller.abort();
      cancelWorker?.();
      await locks.release();
    };

    try {
      let lockedRecords: RagDocument[];
      try {
        lockedRecords = await this.documents.findManyOwned(userId, ids);
      } catch {
        throw new ServiceUnavailableException('Document RAG is unavailable');
      }
      if (lockedRecords.length !== ids.length) throw new NotFoundException('Document not found');
      const lockedById = new Map(lockedRecords.map((record) => [record.id, record]));
      const lockedOrdered = ids
        .map((id) => lockedById.get(id))
        .filter((record): record is RagDocument => record !== undefined);
      lockedOrdered.forEach((record) => this.assertAskEligibleRecord(userId, record, normalizedStrategy));
      const selected = await this.loadAndVerifyFiles(userId, lockedOrdered, normalizedStrategy);
      const groups = groupDocuments(selected);
      const pages = new Map(
        groups.map(({ sha256, documents }) => [sha256, Number(documents[0]!.record.totalPages)]),
      );
      const worker = await this.rag.openPrivateAsk({
        ownerId: userId,
        documentIds: groups.map(({ sha256 }) => sha256),
        question: question.trim(),
        strategy: normalizedStrategy,
      }, controller.signal);
      cancelWorker = () => worker.cancel();
      const assertPages = (answer: { citations: RagPrivateCitation[] }) =>
        this.assertCitationPages(answer, groups, pages);
      const events = (async function* (): AsyncGenerator<DocumentAskEvent> {
        try {
          for await (const event of worker.events) {
            if (event.type === 'retrieval') {
              assertPages({ citations: event.sources });
              yield {
                type: 'retrieval',
                sources: mapCitationsToDocuments(event.sources, groups),
              };
            } else if (event.type === 'delta') {
              yield { type: 'delta', text: event.text };
            } else {
              assertPages(event.answer);
              yield { type: 'answer', answer: mapAnswerToDocuments(event.answer, groups) };
            }
          }
        } finally {
          await close();
        }
      })();
      return { events, close };
    } catch (error) {
      await close();
      this.mapWorkerError(error);
    }
  }

  private validateAskRequest(ids: string[], question: string, consent: boolean) {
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
  }

  private normalizeStrategy(strategy: RagAskStrategy): RagAskStrategy {
    if (strategy !== 'kg' && strategy !== 'vector' && strategy !== 'hybrid') {
      throw new BadRequestException('Unsupported document retrieval strategy');
    }
    return strategy;
  }

  private async askWithLockedDocuments(userId: string, ids: string[], question: string, strategy: RagAskStrategy) {
    let records: RagDocument[];
    try {
      records = await this.documents.findManyOwned(userId, ids);
    } catch {
      throw new ServiceUnavailableException('Document RAG is unavailable');
    }
    if (records.length !== ids.length) throw new NotFoundException('Document not found');
    const byId = new Map(records.map((record) => [record.id, record]));
    const ordered = ids.map((id) => byId.get(id)).filter((record): record is RagDocument => record !== undefined);
    ordered.forEach((record) => this.assertAskEligibleRecord(userId, record, strategy));

    const selected = await this.loadAndVerifyFiles(userId, ordered, strategy);
    const groups = groupDocuments(selected);
    const pages = new Map(
      groups.map(({ sha256, documents }) => [sha256, Number(documents[0]!.record.totalPages)]),
    );
    const answer = await this.rag.askPrivateDocuments({
      ownerId: userId,
      documentIds: groups.map(({ sha256 }) => sha256),
      question,
      strategy,
    });
    this.assertCitationPages(answer, groups, pages);
    return mapAnswerToDocuments(answer, groups);
  }

  private async loadAndVerifyFiles(
    userId: string,
    records: RagDocument[],
    strategy: RagAskStrategy,
  ): Promise<SelectedDocument[]> {
    const selected: SelectedDocument[] = [];
    let totalBytes = 0;
    for (const record of records) {
      this.assertAskEligibleRecord(userId, record, strategy);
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
      selected.push({ record: record.name ? record : { ...record, name: file.name } });
    }
    return selected;
  }

  private assertCitationPages(
    answer: { citations: RagPrivateCitation[] },
    groups: DocumentGroup[],
    pages: Map<string, number>,
  ) {
    const pageLimits = new Map(groups.map(({ sha256 }) => [sha256, pages.get(sha256)]));
    if (answer.citations.some(({ documentId, page }) => page > (pageLimits.get(documentId) ?? 0))) {
      throw new ServiceUnavailableException('Document RAG returned invalid citations');
    }
  }

  private isDeletableRecord(userId: string, record: RagDocument | undefined): record is RagDocument {
    return (
      record !== undefined &&
      record.userId === userId &&
      record.managedBy === 'private_worker' &&
      activeStatuses.has(record.status) &&
      record.expiresAt instanceof Date &&
      Number.isFinite(record.expiresAt.getTime()) &&
      record.expiresAt.getTime() > Date.now()
    );
  }

  private assertAskEligibleRecord(userId: string, record: RagDocument, strategy: RagAskStrategy = 'kg') {
    if (
      record.userId !== userId ||
      record.managedBy !== 'private_worker' ||
      !sha256Pattern.test(record.contentSha256) ||
      record.objectPrefix !== `docs/${userId}/${record.contentSha256}/`
    ) {
      throw new NotFoundException('Document not found');
    }
    this.assertLiveExpiry(record);
    if (record.status === 'queued' || record.status === 'indexing') {
      throw new HttpException('Document is still indexing', HttpStatus.TOO_MANY_REQUESTS);
    }
    if (record.status === 'failed') {
      throw new ConflictException('Document is not ready');
    }
    if (record.status !== 'ready') throw new GoneException('Document has expired');
    if (!Number.isInteger(record.totalPages) || !record.totalPages || record.totalPages <= 0) {
      throw new ServiceUnavailableException('Document RAG is unavailable');
    }
    if (!readyStrategiesForRecord(record).includes(strategy)) {
      throw new ConflictException('Document is not ready for this strategy');
    }
  }

  private assertLiveExpiry(record: RagDocument) {
    if (!(record.expiresAt instanceof Date) || !Number.isFinite(record.expiresAt.getTime())) {
      throw new ServiceUnavailableException('Document RAG is unavailable');
    }
    if (record.expiresAt.getTime() <= Date.now()) throw new GoneException('Document has expired');
  }

  async crop(
    userId: string,
    id: string,
    rawPage: unknown,
    rawChunkId: unknown,
  ): Promise<{ contentType: 'image/png'; body: Buffer }> {
    if (!uuidPattern.test(id)) throw new NotFoundException('Document not found');
    const page = parseCropPage(rawPage);
    const chunkId = parseCropChunkId(rawChunkId, page);
    let record: RagDocument | undefined;
    try {
      record = await this.documents.findOwned(userId, id);
    } catch {
      throw new ServiceUnavailableException('Document storage is unavailable');
    }
    if (
      !record ||
      record.userId !== userId ||
      record.managedBy !== 'private_worker' ||
      !sha256Pattern.test(record.contentSha256) ||
      record.objectPrefix !== `docs/${userId}/${record.contentSha256}/`
    ) {
      throw new NotFoundException('Document not found');
    }
    this.assertLiveExpiry(record);
    if (record.status === 'queued' || record.status === 'indexing') {
      throw new HttpException('Document is still indexing', HttpStatus.TOO_MANY_REQUESTS);
    }
    if (record.status === 'failed') throw new ConflictException('Document is not ready');
    if (record.status !== 'ready') throw new GoneException('Document has expired');
    if (!Number.isInteger(record.totalPages) || !record.totalPages || record.totalPages <= 0) {
      throw new ServiceUnavailableException('Document RAG is unavailable');
    }
    if (page > record.totalPages) {
      throw new BadRequestException('Citation page is out of range');
    }
    if (chunkId.slice(0, 12) !== record.contentSha256.slice(0, 12)) {
      throw new BadRequestException('Citation reference is invalid');
    }
    let body: Buffer;
    try {
      body = await this.rag.cropPrivateDocument({
        ownerId: userId,
        documentId: record.contentSha256,
        page,
        chunkId,
      });
    } catch (error) {
      this.mapWorkerError(error);
    }
    return { contentType: 'image/png', body };
  }

  private mapUploadWorkerError(error: unknown): never {
    if (error instanceof RagInvalidPdfError) {
      throw uploadHttpError('invalid_pdf', 'File must be a valid PDF');
    }
    if (error instanceof RagPageLimitError) {
      if (error.code === 'pdf_too_large') {
        throw uploadHttpError('pdf_too_large', 'PDF exceeds the configured size limit');
      }
      throw uploadHttpError('too_many_pages', 'PDF exceeds the configured page limit');
    }
    throw new ServiceUnavailableException('Document RAG is unavailable');
  }

  private mapWorkerError(error: unknown): never {
    if (error instanceof HttpException || error instanceof NotFoundException) throw error;
    if (error instanceof RagDocumentBusyError || error instanceof RagBusyError) {
      throw new HttpException('Document RAG is busy', HttpStatus.TOO_MANY_REQUESTS);
    }
    if (error instanceof RagProviderQuotaError) {
      throw new HttpException('Document provider quota exceeded', HttpStatus.TOO_MANY_REQUESTS);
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
    return Number(this.config.get<number>('RAG_MAX_UPLOAD_BYTES') ?? defaultMaximumBytes);
  }

  private get maxPages() {
    return Number(this.config.get<number>('RAG_MAX_PAGES') ?? defaultMaximumPages);
  }

  private get maxPagesPerDay() {
    return Number(this.config.get<number>('RAG_MAX_PAGES_PER_DAY') ?? defaultMaxPagesPerDay);
  }

  private get maxActiveDocuments() {
    return Number(
      this.config.get<number>('RAG_MAX_ACTIVE_DOCUMENTS') ?? defaultMaxActiveDocuments,
    );
  }

  private get maxUploadsPerDay() {
    return Number(
      this.config.get<number>('RAG_MAX_UPLOADS_PER_DAY') ?? defaultMaxUploadsPerDay,
    );
  }

  private get retentionHours() {
    return Number(this.config.get<number>('RAG_RETENTION_HOURS') ?? defaultRetentionHours);
  }
}

type DocumentUploadErrorCode =
  | 'daily_page_limit'
  | 'daily_upload_limit'
  | 'active_document_limit'
  | 'too_many_pages'
  | 'pdf_too_large'
  | 'invalid_pdf';

function uploadHttpError(code: DocumentUploadErrorCode, message: string): HttpException {
  const body = { code, message };
  if (code === 'invalid_pdf') return new BadRequestException(body);
  if (code === 'too_many_pages' || code === 'pdf_too_large') {
    return new PayloadTooLargeException(body);
  }
  return new HttpException(body, HttpStatus.TOO_MANY_REQUESTS);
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
  return { answer: answer.answer, citations: mapCitationsToDocuments(answer.citations, groups) };
}

function mapCitationsToDocuments(
  citations: RagPrivateCitation[],
  groups: DocumentGroup[],
): DocumentCitation[] {
  const documentForHash = new Map(
    groups.map(({ sha256, documents }) => {
      const record = documents[0]!.record;
      return [sha256, { id: record.id, fileName: record.name ?? '' }] as const;
    }),
  );
  const seen = new Set<string>();
  return citations.flatMap(({ documentId, page, chunkId }) => {
    const document = documentForHash.get(documentId);
    if (!document) throw new ServiceUnavailableException('Document RAG returned invalid citations');
    const key = `${document.id}:${page}:${chunkId}`;
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ documentId: document.id, page, chunkId, fileName: document.fileName }];
  });
}

function readyStrategiesForRecord(record: RagDocument): RagAskStrategy[] {
  const raw = record.readyStrategies;
  if (raw === undefined || raw === null) return record.status === 'ready' ? ['kg'] : [];
  if (!Array.isArray(raw)) return [];
  const present = new Set<RagStrategy>();
  for (const strategy of raw) {
    if (strategy === 'kg' || strategy === 'vector') present.add(strategy);
  }
  return [
    ...(present.has('kg') ? (['kg'] as const) : []),
    ...(present.has('vector') ? (['vector'] as const) : []),
    ...(present.has('kg') && present.has('vector') ? (['hybrid'] as const) : []),
  ];
}

function parseCropPage(value: unknown): number {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 100_000) {
    return value;
  }
  if (
    typeof value === 'string' &&
    /^[1-9][0-9]*$/.test(value) &&
    value.length <= 6 &&
    Number(value) <= 100_000
  ) {
    return Number(value);
  }
  throw new BadRequestException('Page must be a positive integer');
}

function parseCropChunkId(value: unknown, page: number): string {
  if (
    typeof value !== 'string' ||
    value.length > 128 ||
    !/^[0-9a-f]{12}-p[1-9][0-9]*-(0|[1-9][0-9]*)$/.test(value)
  ) {
    throw new BadRequestException('Citation reference is invalid');
  }
  const chunkPage = /-p([1-9][0-9]*)-/.exec(value)?.[1];
  if (Number(chunkPage) !== page) {
    throw new BadRequestException('Citation reference does not match page');
  }
  return value;
}

function toDocumentView(record: RagDocument, fallbackName?: string): DocumentView {
  const status = publicDocumentStatus(record.status);
  const processedPages =
    status === 'ready'
      ? (record.processedPages ?? record.totalPages ?? null)
      : (record.processedPages ?? null);
  return {
    id: record.id,
    name: record.name || fallbackName || '',
    status,
    readyStrategies: status === 'ready' ? readyStrategiesForRecord(record) : [],
    expiresAt: new Date(record.expiresAt).toISOString(),
    stage: status === 'indexing' ? (record.stage || 'indexing') : null,
    processedPages,
    totalPages: record.totalPages ?? null,
    errorCode: status === 'failed' ? (record.error || 'worker_unavailable') : null,
  };
}

function publicDocumentStatus(status: string): DocumentStatus {
  if (status === 'queued' || status === 'indexing' || status === 'ready' || status === 'failed') {
    return status;
  }
  throw new ServiceUnavailableException('Document RAG is unavailable');
}
