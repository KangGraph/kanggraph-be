import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { ChatRateLimitError } from './chat-rate-limit.service.js';
import { ChatsService } from './chats.service.js';
import { AuthService } from '../auth/auth.service.js';
import { patchChatSchema, streamSchema, voteSchema } from './chats.schemas.js';

@Controller()
export class ChatsController {
  constructor(private readonly service: ChatsService, private readonly auth: AuthService) {}
  private token(req: Request) { return req.cookies?.kg_session as string | undefined; }
  @Post('chats') async create(@Req() req:Request) { const u=await this.auth.user(this.token(req));return this.service.createChat(u.id); }
  @Get('chats') async list(@Req() req:Request) { const u=await this.auth.user(this.token(req));return this.service.listChats(u.id); }
  @Get('chats/:id') async get(@Param('id') id:string,@Req() req:Request) { const u=await this.auth.user(this.token(req));return this.service.getChat(u.id,id); }
  @Patch('chats/:id') async patch(@Param('id') id:string,@Req() req:Request,@Body({ schema: patchChatSchema }) body:{title?:string;modelId?:string;visibility?:string}) { const u=await this.auth.user(this.token(req));return this.service.patchChat(u.id,id,body); }
  @Delete('chats/:id') @HttpCode(204) async remove(@Param('id') id:string,@Req() req:Request) { const u=await this.auth.user(this.token(req));await this.service.deleteChat(u.id,id); }
  @Post('chats/:id/vote') @HttpCode(204) async vote(@Param('id') id:string,@Req() req:Request,@Body({ schema: voteSchema }) body:{messageId:string;vote:'up'|'down'}) { const u=await this.auth.user(this.token(req)); await this.service.vote(u.id,id,body.messageId,body.vote); }
  @Post('chats/:id/share') async share(@Param('id') id:string,@Req() req:Request) { const u=await this.auth.user(this.token(req)); const shareId=await this.service.share(u.id,id); return {shareId,url:`/api/v1/shared/${shareId}`}; }
  @Get('shared/:token') async shared(@Param('token') token:string) { return this.service.shared(token); }
  @Post('chats/:id/stream') async stream(@Param('id') id:string,@Req() req:Request,@Body({ schema: streamSchema }) body:{messages:import('ai').UIMessage[];modelId:string;ragDocumentId?:string;ragDocumentIds?:string[];ragStrategy?:'kg'|'vector'|'hybrid';acceptProcessing?:boolean},@Res() res:Response) { const u=await this.auth.user(this.token(req)); try { const response=await this.service.stream(id,u.id,body.messages,body.modelId,body.ragDocumentId,body.acceptProcessing,body.ragDocumentIds,body.ragStrategy); res.status(response.status); response.headers.forEach((value,key)=>res.setHeader(key,value)); await response.body?.pipeTo(new WritableStream({write(chunk){res.write(chunk);},close(){res.end();},abort(error){res.destroy(error as Error);}})); } catch (error) { if (error instanceof ChatRateLimitError) { res.setHeader('Retry-After', String(error.retryAfterSeconds)); } throw error; } }
}
