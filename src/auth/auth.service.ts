import { Injectable, UnauthorizedException } from '@nestjs/common';
import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { AuthRepository } from './auth.repository.js';
const scrypt=promisify(scryptCallback);
@Injectable()
export class AuthService {
  constructor(private readonly repository:AuthRepository){}
  async register(email:string,password:string){const normalized=email.trim().toLowerCase();const salt=randomBytes(16).toString('hex');const digest=await scrypt(password,salt,64) as Buffer;return this.repository.create(normalized,normalized.split('@')[0]||'User',`${salt}:${digest.toString('hex')}`);}
  async login(email:string,password:string){const row=await this.repository.credentials(email.trim().toLowerCase());const [salt,hex]=(row?.password_hash??`${'0'.repeat(32)}:${'0'.repeat(128)}`).split(':');const actual=await scrypt(password,salt,64) as Buffer;const expected=Buffer.from(hex,'hex');if(!row||actual.length!==expected.length||!timingSafeEqual(actual,expected))throw new UnauthorizedException('Invalid email or password');return {id:row.id,email:row.email,name:row.name};}
  async createSession(userId:string){const token=randomBytes(32).toString('base64url');await this.repository.session(userId,token);return token;}
  async user(token?:string){if(!token)throw new UnauthorizedException();const user=await this.repository.user(token);if(!user)throw new UnauthorizedException();return user;}
  async logout(token?:string){if(token)await this.repository.logout(token);}
}
