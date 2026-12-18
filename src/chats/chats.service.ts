import { Injectable, Logger, NotFoundException, BadRequestException, ForbiddenException } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { createUIMessageStream, createUIMessageStreamResponse, streamText, generateText, convertToModelMessages, type UIMessage } from 'ai';
import { ChatRateLimitService } from './chat-rate-limit.service.js';
import { ChatsRepository } from './chats.repository.js';
import { ModelsService } from '../models/models.service.js';
import { FilesService } from '../files/files.service.js';
import { stepCountIs } from 'ai';
import { weatherTool } from '../ai/weather.js';
import { DocumentsService, type DocumentAnswer } from '../documents/documents.service.js';
import type { RagAskStrategy } from '../documents/rag-client.service.js';

@Injectable()
export class ChatsService {
  private readonly logger = new Logger(ChatsService.name);
  constructor(private readonly repository:ChatsRepository, private readonly models:ModelsService, private readonly files:FilesService, private readonly documents:DocumentsService, private readonly rateLimit:ChatRateLimitService){}
  async createChat(owner:string){const catalog=await this.models.list();return {chat:await this.repository.create(owner,catalog.defaultModelId)};}
  listChats(owner:string){return this.repository.list(owner).then(chats=>({chats}));}
  async getChat(owner:string,id:string){const chat=await this.repository.findOwned(owner,id);if(!chat)throw new NotFoundException('Chat not found');return {chat,messages:await this.repository.messages(id)};}
  private documentChatForbidden(){return new ForbiddenException({code:'private_document_chat',message:'Document chats cannot be shared'});}
  async patchChat(owner:string,id:string,data:{title?:string;modelId?:string;visibility?:string}){const result=await this.repository.patch(owner,id,data);if(result.status==='missing')throw new NotFoundException('Chat not found');if(result.status==='document_chat')throw this.documentChatForbidden();return {chat:result.chat};}
  async deleteChat(owner:string,id:string){if(!await this.repository.delete(owner,id))throw new NotFoundException('Chat not found');}
  async vote(owner:string,chatId:string,messageId:string,vote:'up'|'down'){if(!await this.repository.findOwned(owner,chatId))throw new NotFoundException('Chat not found');if(!await this.repository.upsertVote(owner,chatId,messageId,vote==='up'?1:-1))throw new NotFoundException('Message not found');}
  async share(owner:string,id:string){const token=randomBytes(18).toString('base64url');const result=await this.repository.createShare(owner,id,token);if(result==='missing')throw new NotFoundException('Chat not found');if(result==='document_chat')throw this.documentChatForbidden();return token;}
  async shared(token: string) {
    const result = await this.repository.findShared(token);
    if (!result) throw new NotFoundException('Chat not found');
    return result;
  }
  async stream(chatId:string,owner:string,messages:UIMessage[],modelId:string,ragDocumentId?:string,acceptProcessing?:boolean,ragDocumentIds?:string[],ragStrategy:RagAskStrategy='kg'):Promise<Response>{
    const startedAt=Date.now();
    if(!await this.repository.findOwned(owner,chatId))throw new NotFoundException('Chat not found');
    if(ragDocumentId&&ragDocumentIds)throw new BadRequestException('Choose one document selection field');
    const documentIds=ragDocumentIds??(ragDocumentId?[ragDocumentId]:undefined);
    if(documentIds&&acceptProcessing!==true)throw new BadRequestException('Explicit consent is required to process this PDF');
    await this.rateLimit.consume(owner);
    const catalog=await this.models.list();if(!catalog.models.some(m=>m.id===modelId))throw new BadRequestException('Unsupported model');
    if(documentIds)return this.streamWithDocuments(chatId,owner,messages,modelId,documentIds,acceptProcessing===true,ragStrategy,startedAt);
    await this.repository.setModel(owner,chatId,modelId);const latest=messages.at(-1);
    const existingMessages=await this.repository.messages(chatId);
    if(existingMessages.length===0&&latest?.role==='user'){
      const prompt=latest.parts.filter((part):part is typeof part & {text:string}=>part.type==='text'&&'text' in part&&typeof part.text==='string').map(part=>part.text).join(' ').trim();
      if(prompt){let title=prompt.slice(0,80);try{const generated=await generateText({model:this.models.provider(modelId),prompt:`Create a concise title of at most 80 characters for this chat based on the user's prompt. Return only the title.\n\n${prompt.slice(0,4000)}`,maxOutputTokens:40,abortSignal:AbortSignal.timeout(5000)});const candidate=generated.text.trim().replace(/^['"`]+|['"`]+$/g,'').slice(0,80);if(candidate)title=candidate;}catch{/* Keep the prompt excerpt when generation is unavailable. */}await this.repository.setGeneratedTitle(owner,chatId,title);}
    }
    if(latest)await this.repository.saveMessage(chatId,latest.role,latest.parts);
    const hydrated = await Promise.all(messages.map(async message => ({...message, parts: await Promise.all(message.parts.map(async part => {
      if (part.type !== 'file' || !('url' in part) || typeof part.url !== 'string') return part;
      const pathname = new URL(part.url, 'http://localhost').pathname;
      const match = /^\/api\/v1\/files\/([0-9a-f-]{36})$/.exec(pathname);
      if (!match) throw new BadRequestException('File URL must reference a local upload');
      return { ...part, url: await this.files.dataUrl(owner, match[1]) };
    })) })));
    const result=streamText({model:this.models.provider(modelId),messages:await convertToModelMessages(hydrated),tools:{getWeather:weatherTool},stopWhen:stepCountIs(3)});
    return result.toUIMessageStreamResponse({originalMessages:messages,onFinish:async({responseMessage,outcome})=>{try{await this.repository.saveMessage(chatId,'assistant',responseMessage.parts);}finally{this.logSafeStream('ordinary',outcome.status==='completed'?'completed':'failed',startedAt);}}});
  }

  private logSafeStream(mode:'ordinary'|'document',outcome:'completed'|'failed',startedAt:number,strategy?:RagAskStrategy){
    this.logger.log(JSON.stringify({event:'chat_stream',mode,outcome,...(strategy?{strategy}:{}),latencyMs:Math.max(0,Date.now()-startedAt),costUsd:null}));
  }

  private async streamWithDocuments(chatId:string,owner:string,messages:UIMessage[],modelId:string,documentIds:string[],acceptProcessing:boolean,ragStrategy:RagAskStrategy,startedAt:number):Promise<Response>{
    const latest=messages.at(-1);
    const question=latest?.parts.filter((part):part is typeof part & {text:string}=>part.type==='text'&&'text' in part&&typeof part.text==='string').map(part=>part.text).join(' ').trim();
    if(!latest||latest.role!=='user'||!question)throw new BadRequestException('A document question must include text');
    if(ragStrategy!=='kg'&&ragStrategy!=='vector'&&ragStrategy!=='hybrid')throw new BadRequestException('Unsupported document retrieval strategy');
    const session=await this.documents.openAskMany(owner,documentIds,question,acceptProcessing,ragStrategy);
    try{
      if(!await this.repository.markDocumentChat(owner,chatId))throw new NotFoundException('Chat not found');
      await this.repository.setModel(owner,chatId,modelId);
      if((await this.repository.messages(chatId)).length===0)await this.repository.setGeneratedTitle(owner,chatId,question.slice(0,80));
      await this.repository.saveMessage(chatId,latest.role,latest.parts);
    }catch(error){await session.close();throw error;}
    let completed=false;
    let answer:DocumentAnswer|undefined;
    const stream=createUIMessageStream<UIMessage>({
      originalMessages:messages,
      execute:async({writer})=>{
        let retrievalSent=false;
        let textStarted=false;
        let textEnded=false;
        let deltasSent=false;
        let streamed='';
        try{
          writer.write({type:'start'});
          for await(const event of session.events){
            if(event.type==='retrieval'){
              if(!retrievalSent){
                writer.write({type:'data-retrieval',data:{sources:event.sources},transient:true});
                retrievalSent=true;
              }
            }else if(event.type==='delta'){
              if(!event.text)continue;
              if(!textStarted){writer.write({type:'text-start',id:'rag-answer'});textStarted=true;}
              writer.write({type:'text-delta',id:'rag-answer',delta:event.text});
              streamed+=event.text;
              deltasSent=true;
            }else{
              answer=event.answer;
            }
          }
          if(!answer)throw new Error('Document answer stream ended without a terminal answer');
          if(!retrievalSent){
            writer.write({type:'data-retrieval',data:{sources:answer.citations},transient:true});
            retrievalSent=true;
          }
          if(!deltasSent){
            if(!textStarted){writer.write({type:'text-start',id:'rag-answer'});textStarted=true;}
            if(answer.answer)writer.write({type:'text-delta',id:'rag-answer',delta:answer.answer});
            streamed=answer.answer;
          }else if(answer.answer!==streamed){
            if(answer.answer.startsWith(streamed)){
              const suffix=answer.answer.slice(streamed.length);
              if(suffix)writer.write({type:'text-delta',id:'rag-answer',delta:suffix});
              streamed=answer.answer;
            }else if(!((streamed.startsWith(answer.answer)&&streamed.slice(answer.answer.length).trim()==='')||streamed.trim()===answer.answer||streamed.trim()===answer.answer.trim())){
              throw new Error('Document answer stream did not match the terminal answer');
            }
          }
          if(!textStarted){writer.write({type:'text-start',id:'rag-answer'});textStarted=true;}
          writer.write({type:'text-end',id:'rag-answer'});
          textEnded=true;
          for(const citation of answer.citations){
            writer.write({
              type:'source-url',
              sourceId:`${citation.documentId}:${citation.page}:${citation.chunkId}`,
              url:`/api/v1/documents/${citation.documentId}/crop?page=${citation.page}&chunkId=${encodeURIComponent(citation.chunkId)}`,
              title:`${citation.fileName} · Page ${citation.page}`,
            });
          }
          writer.write({type:'finish',finishReason:'stop'});
          completed=true;
        }catch(error){
          if(textStarted&&!textEnded)writer.write({type:'text-end',id:'rag-answer'});
          throw error;
        }finally{
          await session.close();
          this.logSafeStream('document',completed?'completed':'failed',startedAt,ragStrategy);
        }
      },
      onError:()=> 'Could not answer this document question.',
      onFinish:async({responseMessage,outcome})=>{
        if(!completed||!answer||outcome.status==='failed'||outcome.status==='aborted')return;
        const parts=responseMessage.parts.map(part=>part.type==='text'?{...part,text:answer!.answer}:part);
        await this.repository.saveMessage(chatId,'assistant',parts);
      },
    });
    // Prevent the Next.js proxy from buffering small SSE events in gzip.
    return createUIMessageStreamResponse({stream, headers: {'Cache-Control': 'private, no-store, no-transform'}});
  }
}
