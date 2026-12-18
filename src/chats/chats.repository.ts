import { Inject, Injectable } from '@nestjs/common';
import { Pool } from 'pg';

const ragCitationExists = `EXISTS (
  SELECT 1 FROM messages m
  WHERE m.chat_id = chats.id
    AND CASE WHEN jsonb_typeof(m.parts) = 'array' THEN EXISTS (
      SELECT 1 FROM jsonb_array_elements(m.parts) AS part
      WHERE part->>'type' = 'source-url'
        AND (part->>'url' LIKE '/api/v1/documents/%/crop?%'
          OR part->>'url' LIKE '/api/v1/files/%#page=%')
    ) ELSE false END
)`;

export type ChatShareResult = 'shared' | 'document_chat' | 'missing';
export type ChatPatchResult =
  | { status: 'ok'; chat: Record<string, unknown> }
  | { status: 'document_chat' }
  | { status: 'missing' };

@Injectable()
export class ChatsRepository {
  constructor(@Inject(Pool) private readonly db: Pool) {}
  async create(owner:string,modelId:string){const {rows}=await this.db.query('INSERT INTO chats(user_id,model_id) VALUES($1,$2) RETURNING id,title,model_id AS "modelId",visibility,created_at AS "createdAt"',[owner,modelId]);return rows[0];}
  async list(owner:string){const {rows}=await this.db.query('SELECT id,title,model_id AS "modelId",visibility,created_at AS "createdAt" FROM chats WHERE user_id=$1 ORDER BY created_at DESC',[owner]);return rows;}
  async findOwned(owner:string,id:string){const {rows}=await this.db.query('SELECT id,title,model_id AS "modelId",visibility,created_at AS "createdAt" FROM chats WHERE id=$1 AND user_id=$2',[id,owner]);return rows[0];}
  async messages(id:string){const {rows}=await this.db.query('SELECT id,role,parts,created_at AS "createdAt" FROM messages WHERE chat_id=$1 ORDER BY created_at',[id]);return rows;}
  async patch(owner:string,id:string,data:{title?:string;modelId?:string;visibility?:string}):Promise<ChatPatchResult>{
    const set='title=COALESCE($3,title),model_id=COALESCE($4,model_id),visibility=COALESCE($5,visibility)';
    const guard=data.visibility==='public'?` AND document_chat=false AND NOT (${ragCitationExists})`:'';
    const r=await this.db.query(`UPDATE chats SET ${set} WHERE id=$1 AND user_id=$2${guard} RETURNING id,title,model_id AS "modelId",visibility,created_at AS "createdAt"`,[id,owner,data.title,data.modelId,data.visibility]);
    if(r.rowCount)return {status:'ok',chat:r.rows[0] as Record<string,unknown>};
    if(data.visibility!=='public')return {status:'missing'};
    const existing=await this.db.query('SELECT id FROM chats WHERE id=$1 AND user_id=$2',[id,owner]);
    return existing.rows[0]?{status:'document_chat'}:{status:'missing'};
  }
  async delete(owner:string,id:string){const r=await this.db.query('DELETE FROM chats WHERE id=$1 AND user_id=$2',[id,owner]);return Boolean(r.rowCount);}
  async upsertVote(owner:string,chatId:string,messageId:string,vote:number){const r=await this.db.query('INSERT INTO votes(chat_id,message_id,user_id,value) SELECT $1,$2,$3,$4 WHERE EXISTS(SELECT 1 FROM messages WHERE id=$2 AND chat_id=$1) ON CONFLICT (chat_id,message_id,user_id) DO UPDATE SET value=EXCLUDED.value RETURNING id',[chatId,messageId,owner,vote]);return Boolean(r.rowCount);}
  async createShare(owner:string,id:string,token:string):Promise<ChatShareResult>{
    const r=await this.db.query(`UPDATE chats SET visibility='public',share_token=$3 WHERE id=$1 AND user_id=$2 AND document_chat=false AND NOT (${ragCitationExists}) RETURNING id`,[id,owner,token]);
    if(r.rowCount)return 'shared';
    const existing=await this.db.query('SELECT id FROM chats WHERE id=$1 AND user_id=$2',[id,owner]);
    return existing.rows[0]?'document_chat':'missing';
  }
  async findShared(token: string) {
    // Read authorization and messages in one snapshot so revocation cannot race a second read.
    const { rows } = await this.db.query(`
      SELECT json_build_object('id', id, 'title', title, 'modelId', model_id) AS chat,
        COALESCE((SELECT json_agg(json_build_object(
          'id', m.id, 'role', m.role, 'parts', m.parts, 'createdAt', m.created_at
        ) ORDER BY m.created_at) FROM messages m WHERE m.chat_id = chats.id), '[]') AS messages
      FROM chats WHERE share_token=$1 AND visibility='public'
        AND document_chat=false AND NOT (${ragCitationExists})`, [token]);
    return rows[0];
  }
  async markDocumentChat(owner:string,id:string){const r=await this.db.query("UPDATE chats SET document_chat=true,visibility='private',share_token=NULL WHERE id=$1 AND user_id=$2 RETURNING id",[id,owner]);return Boolean(r.rowCount);}
  async saveMessage(chatId:string,role:string,parts:unknown){await this.db.query('INSERT INTO messages(chat_id,role,parts) VALUES($1,$2,$3)',[chatId,role,JSON.stringify(parts)]);}
  async setModel(owner:string,id:string,modelId:string){await this.db.query('UPDATE chats SET model_id=$1 WHERE id=$2 AND user_id=$3',[modelId,id,owner]);}
  async setGeneratedTitle(owner:string,id:string,title:string){await this.db.query("UPDATE chats SET title=$3 WHERE id=$1 AND user_id=$2 AND title='New chat'",[id,owner,title]);}
}
