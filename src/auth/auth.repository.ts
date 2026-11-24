import { ConflictException, Inject, Injectable } from '@nestjs/common';
import { Pool } from 'pg';
import { createHash } from 'node:crypto';

@Injectable()
export class AuthRepository {
  constructor(@Inject(Pool) private readonly db: Pool) {}
  async create(email: string, name: string, passwordHash: string) {
    try {
      const { rows } = await this.db.query('INSERT INTO users(email,name,password_hash) VALUES($1,$2,$3) RETURNING id,email,name', [email,name,passwordHash]);
      return rows[0] as {id:string;email:string;name:string};
    } catch (error) {
      if ((error as {code?:string}).code === '23505') throw new ConflictException('Unable to register with these credentials');
      throw error;
    }
  }
  async credentials(email: string) { const {rows}=await this.db.query('SELECT id,email,name,password_hash FROM users WHERE email=$1',[email]); return rows[0] as {id:string;email:string;name:string;password_hash:string}|undefined; }
  async session(userId:string, token:string) { await this.db.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES($1,$2,now()+interval '30 days')",[createHash('sha256').update(token).digest('hex'),userId]); }
  async user(token:string) { const {rows}=await this.db.query('SELECT u.id,u.email,u.name FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>now()',[createHash('sha256').update(token).digest('hex')]); return rows[0] as {id:string;email:string;name:string}|undefined; }
  async logout(token:string) { await this.db.query('DELETE FROM sessions WHERE token_hash=$1',[createHash('sha256').update(token).digest('hex')]); }
}
