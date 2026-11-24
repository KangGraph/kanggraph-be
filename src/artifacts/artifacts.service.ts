import { Injectable, NotFoundException } from '@nestjs/common';
import { ArtifactsRepository } from './artifacts.repository.js';
@Injectable()
export class ArtifactsService {
  constructor(private readonly repo:ArtifactsRepository){}
  list(owner:string,chat:string){return this.repo.list(owner,chat).then(artifacts=>({artifacts}));}
  async create(owner:string,chat:string,item:{kind:string;title:string;content:string}){const artifact=await this.repo.create(owner,chat,item);if(!artifact)throw new NotFoundException('Chat not found');return {artifact};}
  async update(owner:string,chat:string,id:string,content:string){const artifact=await this.repo.update(owner,chat,id,content);if(!artifact)throw new NotFoundException('Artifact not found');return {artifact};}
  versions(owner:string,chat:string,id:string){return this.repo.versions(owner,chat,id).then(versions=>({versions}));}
}
