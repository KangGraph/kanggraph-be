import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { Inject } from '@nestjs/common';
import { Pool } from 'pg';
export type UploadedFile = { mimetype: string; size: number; buffer: Buffer; originalname: string };
const allowed = new Set(['image/png','image/jpeg','image/gif','image/webp','text/plain','application/pdf']);
@Injectable()
export class FilesService {
  constructor(@Inject(Pool) private readonly db:Pool){}
  async upload(owner:string,file:UploadedFile){if(!file||!allowed.has(file.mimetype)||file.size>5*1024*1024)throw new BadRequestException('Unsupported file or size');const id=randomUUID();const dir=join(process.cwd(),'uploads');await mkdir(dir,{recursive:true});const path=join(dir,id);await writeFile(path,file.buffer,{flag:'wx'});await this.db.query('INSERT INTO files(id,user_id,filename,mime_type,size,path) VALUES($1,$2,$3,$4,$5,$6)',[id,owner,file.originalname,file.mimetype,file.size,path]);return {attachment:{id,name:file.originalname,contentType:file.mimetype,size:file.size,url:`/api/v1/files/${id}`}};}
  async getOwned(owner:string,id:string){const {rows}=await this.db.query('SELECT filename,mime_type AS "mimeType",path FROM files WHERE id=$1 AND user_id=$2',[id,owner]);if(!rows[0])throw new NotFoundException('File not found');const root=resolve(process.cwd(),'uploads');const path=resolve(rows[0].path as string);if(!path.startsWith(root+sep)||!/^([0-9a-f]{8}-[0-9a-f-]{27})$/.test(path.slice(root.length+1)))throw new NotFoundException('File not found');return {body:await readFile(path),name:rows[0].filename as string,type:rows[0].mimeType as string};}
  async dataUrl(owner:string,id:string){const file=await this.getOwned(owner,id);return `data:${file.type};base64,${file.body.toString('base64')}`;}
}
