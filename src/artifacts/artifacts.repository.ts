import { Inject, Injectable } from '@nestjs/common';
import { Pool } from 'pg';

@Injectable()
export class ArtifactsRepository {
  constructor(@Inject(Pool) private readonly db: Pool) {}
  async list(owner: string, chat: string) {
    const { rows } = await this.db.query('SELECT a.id,a.kind,a.title,a.content FROM artifacts a JOIN chats c ON c.id=a.chat_id WHERE c.user_id=$1 AND c.id=$2 ORDER BY a.created_at', [owner, chat]); return rows;
  }
  async create(owner: string, chat: string, item: { kind: string; title: string; content: string }) {
    const client = await this.db.connect();
    try { await client.query('BEGIN'); const { rows } = await client.query('INSERT INTO artifacts(chat_id,kind,title,content) SELECT c.id,$3,$4,$5 FROM chats c WHERE c.id=$1 AND c.user_id=$2 RETURNING id,kind,title,content', [chat, owner, item.kind, item.title, item.content]);
      if (rows[0]) await client.query('INSERT INTO artifact_versions(artifact_id,content) VALUES($1,$2)', [rows[0].id, item.content]); await client.query('COMMIT'); return rows[0];
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  }
  async update(owner: string, chat: string, id: string, content: string) {
    const client = await this.db.connect();
    try { await client.query('BEGIN'); const { rows } = await client.query('UPDATE artifacts a SET content=$4 FROM chats c WHERE a.id=$3 AND a.chat_id=c.id AND c.id=$1 AND c.user_id=$2 RETURNING a.id,a.kind,a.title,a.content', [chat, owner, id, content]);
      if (rows[0]) await client.query('INSERT INTO artifact_versions(artifact_id,content) VALUES($1,$2)', [id, content]); await client.query('COMMIT'); return rows[0];
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  }
  async versions(owner: string, chat: string, id: string) {
    const { rows } = await this.db.query('SELECT v.id,v.content,v.created_at AS "createdAt" FROM artifact_versions v JOIN artifacts a ON a.id=v.artifact_id JOIN chats c ON c.id=a.chat_id WHERE c.user_id=$1 AND c.id=$2 AND a.id=$3 ORDER BY v.created_at DESC', [owner, chat, id]); return rows;
  }
}
