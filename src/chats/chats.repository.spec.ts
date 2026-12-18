import { describe, expect, it, vi } from 'vitest';
import { ChatsRepository } from './chats.repository.js';

const owner = 'u1';
const chatId = 'c1';
const token = 'share-token';

function setup() {
  const db = { query: vi.fn() };
  return { db, repository: new ChatsRepository(db as never) };
}

describe('ChatsRepository document chat privacy', () => {
  it('marks document chats private and revokes existing shares atomically', async () => {
    const { db, repository } = setup();
    db.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ id: chatId }] });

    await expect(repository.markDocumentChat(owner, chatId)).resolves.toBe(true);
    const sql = String(db.query.mock.calls[0]![0]);
    expect(sql).toContain('document_chat=true');
    expect(sql).toContain("visibility='private'");
    expect(sql).toContain('share_token=NULL');
    expect(db.query).toHaveBeenCalledWith(sql, [chatId, owner]);

    db.query.mockResolvedValueOnce({ rowCount: 0, rows: [] });
    await expect(repository.markDocumentChat(owner, chatId)).resolves.toBe(false);
  });

  it('refuses to create shares for marked or historical RAG chats', async () => {
    const { db, repository } = setup();
    db.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ id: chatId }] });

    await expect(repository.createShare(owner, chatId, token)).resolves.toBe('shared');
    const shareSql = String(db.query.mock.calls[0]![0]);
    expect(shareSql).toContain('document_chat=false');
    expect(shareSql).toContain('NOT (EXISTS');
    expect(shareSql).toContain("part->>'type' = 'source-url'");
    expect(shareSql).toContain("part->>'url' LIKE '/api/v1/documents/%/crop?%'");
    expect(db.query).toHaveBeenCalledWith(shareSql, [chatId, owner, token]);

    db.query
      .mockResolvedValueOnce({ rowCount: 0, rows: [] })
      .mockResolvedValueOnce({ rowCount: 0, rows: [{ id: chatId }] });
    await expect(repository.createShare(owner, chatId, token)).resolves.toBe('document_chat');

    db.query
      .mockResolvedValueOnce({ rowCount: 0, rows: [] })
      .mockResolvedValueOnce({ rowCount: 0, rows: [] });
    await expect(repository.createShare(owner, chatId, token)).resolves.toBe('missing');
  });

  it('guards public visibility edits atomically while allowing private edits', async () => {
    const { db, repository } = setup();
    const chat = { id: chatId, title: 'Shared' };
    db.query.mockResolvedValueOnce({ rowCount: 1, rows: [chat] });

    await expect(
      repository.patch(owner, chatId, { title: 'Shared', visibility: 'public' }),
    ).resolves.toEqual({ status: 'ok', chat });
    const publicSql = String(db.query.mock.calls[0]![0]);
    expect(publicSql).toContain('document_chat=false');
    expect(publicSql).toContain('NOT (EXISTS');

    db.query
      .mockResolvedValueOnce({ rowCount: 0, rows: [] })
      .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: chatId }] });
    await expect(
      repository.patch(owner, chatId, { visibility: 'public' }),
    ).resolves.toEqual({ status: 'document_chat' });

    db.query
      .mockResolvedValueOnce({ rowCount: 0, rows: [] })
      .mockResolvedValueOnce({ rowCount: 0, rows: [] });
    await expect(
      repository.patch(owner, chatId, { visibility: 'public' }),
    ).resolves.toEqual({ status: 'missing' });

    db.query.mockReset();
    db.query.mockResolvedValueOnce({ rowCount: 0, rows: [] });
    await expect(
      repository.patch(owner, chatId, { title: 'Private' }),
    ).resolves.toEqual({ status: 'missing' });
    const privateSql = String(db.query.mock.calls[0]![0]);
    expect(privateSql).not.toContain('document_chat=false');
    expect(db.query).toHaveBeenCalledTimes(1);
  });

  it('hides marked and historical RAG chats from public token reads', async () => {
    const { db, repository } = setup();
    const chat = { chat: { id: chatId, title: 'Shared', modelId: 'm1' }, messages: [] };
    db.query.mockResolvedValueOnce({ rowCount: 1, rows: [chat] });

    await expect(repository.findShared(token)).resolves.toEqual(chat);
    const sql = String(db.query.mock.calls[0]![0]);
    expect(sql).toContain('AS messages');
    expect(sql).toContain('share_token=$1');
    expect(sql).toContain("visibility='public'");
    expect(sql).toContain('document_chat=false');
    expect(sql).toContain('NOT (EXISTS');
    expect(sql).toContain("part->>'type' = 'source-url'");
    expect(db.query).toHaveBeenCalledWith(sql, [token]);
  });
});
