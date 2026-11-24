import { Body, Controller, Get, Param, Patch, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { AuthService } from '../auth/auth.service.js';
import { ArtifactsService } from './artifacts.service.js';
const createSchema=z.object({kind:z.enum(['text','code','image','sheet']),title:z.string().min(1).max(200),content:z.string().max(100000)});
const updateSchema=z.object({content:z.string().max(100000)});
@Controller('chats/:chatId/artifacts')
export class ArtifactsController {
 constructor(private readonly auth:AuthService,private readonly service:ArtifactsService){}
 private user(req:Request){return this.auth.user(req.cookies?.kg_session as string|undefined);}
 @Get() async list(@Param('chatId') chat:string,@Req() req:Request){const u=await this.user(req);return this.service.list(u.id,chat);}
 @Post() async create(@Param('chatId') chat:string,@Req() req:Request,@Body({schema:createSchema}) body:z.infer<typeof createSchema>){const u=await this.user(req);return this.service.create(u.id,chat,body);}
 @Patch(':artifactId') async update(@Param('chatId') chat:string,@Param('artifactId') id:string,@Req() req:Request,@Body({schema:updateSchema}) body:z.infer<typeof updateSchema>){const u=await this.user(req);return this.service.update(u.id,chat,id,body.content);}
 @Get(':artifactId/versions') async versions(@Param('chatId') chat:string,@Param('artifactId') id:string,@Req() req:Request){const u=await this.user(req);return this.service.versions(u.id,chat,id);}
}
