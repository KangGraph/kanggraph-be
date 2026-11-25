import { Inject, Injectable } from '@nestjs/common';
import { Pool } from 'pg';

@Injectable()
export class ChatsRepository {
  constructor(@Inject(Pool) private readonly db: Pool) {}
  async create(owner:string,modelId:string){const {rows}=await this.db.query('INSERT INTO chats(user_id,model_id) VALUES($1,$2) RETURNING id,title,model_id AS "modelId",visibility,created_at AS "createdAt"',[owner,modelId]);return rows[0];}
  async list(owner:string){const {rows}=await this.db.query('SELECT id,title,model_id AS "modelId",visibility,created_at AS "createdAt" FROM chats WHERE user_id=$1 ORDER BY created_at DESC',[owner]);return rows;}
  async findOwned(owner:string,id:string){const {rows}=await this.db.query('SELECT id,title,model_id AS "modelId",visibility,created_at AS "createdAt" FROM chats WHERE id=$1 AND user_id=$2',[id,owner]);return rows[0];}
  async messages(id:string){const {rows}=await this.db.query('SELECT id,role,parts,created_at AS "createdAt" FROM messages WHERE chat_id=$1 ORDER BY created_at',[id]);return rows;}
  async patch(owner:string,id:string,data:{title?:string;modelId?:string;visibility?:string}){const {rows}=await this.db.query('UPDATE chats SET title=COALESCE($3,title),model_id=COALESCE($4,model_id),visibility=COALESCE($5,visibility) WHERE id=$1 AND user_id=$2 RETURNING id,title,model_id AS "modelId",visibility,created_at AS "createdAt"',[id,owner,data.title,data.modelId,data.visibility]);return rows[0];}
  async delete(owner:string,id:string){const r=await this.db.query('DELETE FROM chats WHERE id=$1 AND user_id=$2',[id,owner]);return Boolean(r.rowCount);}
  async upsertVote(owner:string,chatId:string,messageId:string,vote:number){const r=await this.db.query('INSERT INTO votes(chat_id,message_id,user_id,value) SELECT $1,$2,$3,$4 WHERE EXISTS(SELECT 1 FROM messages WHERE id=$2 AND chat_id=$1) ON CONFLICT (chat_id,message_id,user_id) DO UPDATE SET value=EXCLUDED.value RETURNING id',[chatId,messageId,owner,vote]);return Boolean(r.rowCount);}
  async createShare(owner:string,id:string,token:string){const r=await this.db.query("UPDATE chats SET visibility='public',share_token=$3 WHERE id=$1 AND user_id=$2 RETURNING id",[id,owner,token]);return Boolean(r.rowCount);}
  async findShared(token:string){const {rows}=await this.db.query("SELECT id,title,model_id AS \"modelId\" FROM chats WHERE share_token=$1 AND visibility='public'",[token]);return rows[0];}
  async saveMessage(chatId:string,role:string,parts:unknown){await this.db.query('INSERT INTO messages(chat_id,role,parts) VALUES($1,$2,$3)',[chatId,role,JSON.stringify(parts)]);}
  async setModel(owner:string,id:string,modelId:string){await this.db.query('UPDATE chats SET model_id=$1 WHERE id=$2 AND user_id=$3',[modelId,id,owner]);}
  async setGeneratedTitle(owner:string,id:string,title:string){await this.db.query("UPDATE chats SET title=$3 WHERE id=$1 AND user_id=$2 AND title='New chat'",[id,owner,title]);}
}
