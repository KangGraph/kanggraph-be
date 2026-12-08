import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { createUIMessageStream, createUIMessageStreamResponse, streamText, generateText, convertToModelMessages, type UIMessage } from 'ai';
import { ChatsRepository } from './chats.repository.js';
import { ModelsService } from '../models/models.service.js';
import { FilesService } from '../files/files.service.js';
import { stepCountIs } from 'ai';
import { weatherTool } from '../ai/weather.js';
import { DocumentsService } from '../documents/documents.service.js';

@Injectable()
export class ChatsService {
  constructor(private readonly repository:ChatsRepository, private readonly models:ModelsService, private readonly files:FilesService, private readonly documents:DocumentsService){}
  async createChat(owner:string){const catalog=await this.models.list();return {chat:await this.repository.create(owner,catalog.defaultModelId)};}
  listChats(owner:string){return this.repository.list(owner).then(chats=>({chats}));}
  async getChat(owner:string,id:string){const chat=await this.repository.findOwned(owner,id);if(!chat)throw new NotFoundException('Chat not found');return {chat,messages:await this.repository.messages(id)};}
  async patchChat(owner:string,id:string,data:{title?:string;modelId?:string;visibility?:string}){const chat=await this.repository.patch(owner,id,data);if(!chat)throw new NotFoundException('Chat not found');return {chat};}
  async deleteChat(owner:string,id:string){if(!await this.repository.delete(owner,id))throw new NotFoundException('Chat not found');}
  async vote(owner:string,chatId:string,messageId:string,vote:'up'|'down'){if(!await this.repository.findOwned(owner,chatId))throw new NotFoundException('Chat not found');if(!await this.repository.upsertVote(owner,chatId,messageId,vote==='up'?1:-1))throw new NotFoundException('Message not found');}
  async share(owner:string,id:string){const token=randomBytes(18).toString('base64url');if(!await this.repository.createShare(owner,id,token))throw new NotFoundException('Chat not found');return token;}
  async shared(token:string){const chat=await this.repository.findShared(token);if(!chat)throw new NotFoundException('Chat not found');return {chat,messages:await this.repository.messages(chat.id)};}
  async stream(chatId:string,owner:string,messages:UIMessage[],modelId:string,ragDocumentId?:string,acceptProcessing?:boolean,ragDocumentIds?:string[]):Promise<Response>{
    if(!await this.repository.findOwned(owner,chatId))throw new NotFoundException('Chat not found');
    if(ragDocumentId&&ragDocumentIds)throw new BadRequestException('Choose one document selection field');
    const documentIds=ragDocumentIds??(ragDocumentId?[ragDocumentId]:undefined);
    if(documentIds&&acceptProcessing!==true)throw new BadRequestException('Explicit consent is required to process this PDF');
    const catalog=await this.models.list();if(!catalog.models.some(m=>m.id===modelId))throw new BadRequestException('Unsupported model');
    if(documentIds)return this.streamWithDocuments(chatId,owner,messages,modelId,documentIds,acceptProcessing===true);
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
    return result.toUIMessageStreamResponse({originalMessages:messages,onFinish:({responseMessage})=>this.repository.saveMessage(chatId,'assistant',responseMessage.parts)});
  }

  private async streamWithDocuments(chatId:string,owner:string,messages:UIMessage[],modelId:string,documentIds:string[],acceptProcessing:boolean):Promise<Response>{
    const latest=messages.at(-1);
    const question=latest?.parts.filter((part):part is typeof part & {text:string}=>part.type==='text'&&'text' in part&&typeof part.text==='string').map(part=>part.text).join(' ').trim();
    if(!latest||latest.role!=='user'||!question)throw new BadRequestException('A document question must include text');
    const result=documentIds.length===1
      ?await this.documents.ask(owner,documentIds[0]!,question,acceptProcessing)
      :await this.documents.askMany(owner,documentIds,question,acceptProcessing);
    await this.repository.setModel(owner,chatId,modelId);
    if((await this.repository.messages(chatId)).length===0)await this.repository.setGeneratedTitle(owner,chatId,question.slice(0,80));
    await this.repository.saveMessage(chatId,latest.role,latest.parts);
    const stream=createUIMessageStream<UIMessage>({
      originalMessages:messages,
      execute({writer}){
        writer.write({type:'start'});
        for(const citation of result.citations){
          const sourceDocumentId=citation.documentId??documentIds[0]!;
          writer.write({type:'source-url',sourceId:`${sourceDocumentId}:page:${citation.page}`,url:`/api/v1/files/${sourceDocumentId}#page=${citation.page}`,title:`Page ${citation.page}`});
        }
        writer.write({type:'text-start',id:'rag-answer'});
        writer.write({type:'text-delta',id:'rag-answer',delta:result.answer});
        writer.write({type:'text-end',id:'rag-answer'});
        writer.write({type:'finish',finishReason:'stop'});
      },
      onError:()=> 'Could not answer this document question.',
      onFinish:({responseMessage})=>this.repository.saveMessage(chatId,'assistant',responseMessage.parts),
    });
    return createUIMessageStreamResponse({stream});
  }
}
