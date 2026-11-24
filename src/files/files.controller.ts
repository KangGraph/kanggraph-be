import { Controller, Get, Post, Req, Res, Param, UploadedFile as UploadedFileParam, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Request, Response } from 'express';
import { FilesService, type UploadedFile } from './files.service.js';
import { AuthService } from '../auth/auth.service.js';
@Controller('files')
export class FilesController {
 constructor(private readonly files:FilesService,private readonly auth:AuthService){}
 @Post('upload') @UseInterceptors(FileInterceptor('file',{limits:{fileSize:5*1024*1024}})) async upload(@Req() req:Request,@UploadedFileParam() file:UploadedFile){const user=await this.auth.user(req.cookies?.kg_session as string|undefined);return this.files.upload(user.id,file);}
 @Get(':id') async get(@Param('id') id:string,@Req() req:Request,@Res() res:Response){const user=await this.auth.user(req.cookies?.kg_session as string|undefined);const file=await this.files.getOwned(user.id,id);res.type(file.type).send(file.body);}
}
