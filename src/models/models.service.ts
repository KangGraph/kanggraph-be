import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createGoogleGenerativeAI } from '@ai-sdk/google';

@Injectable()
export class ModelsService {
  constructor(private readonly config: ConfigService) {}
  provider(modelId: string): ReturnType<ReturnType<typeof createGoogleGenerativeAI>> { const key = this.config.get<string>('GEMINI'); if (!key) throw new ServiceUnavailableException('Gemini is not configured'); return createGoogleGenerativeAI({ apiKey: key })(modelId); }
  async list() {
    const key = this.config.get<string>('GEMINI');
    if (!key) throw new ServiceUnavailableException('Gemini is not configured');
    const response = await fetch('https://generativelanguage.googleapis.com/v1beta/models', { headers: { 'x-goog-api-key': key } });
    if (!response.ok) throw new ServiceUnavailableException('Gemini model catalog request failed');
    const body = await response.json() as { models?: { name: string; displayName?: string; supportedGenerationMethods?: string[] }[] };
    const models = (body.models ?? []).filter((m) => m.supportedGenerationMethods?.includes('generateContent')).map((m) => ({ id: m.name.replace(/^models\//, ''), name: m.displayName ?? m.name, capabilities: ['text'] }));
    return { models, defaultModelId: models.some((m) => m.id === 'gemini-4-hydrogen') ? 'gemini-4-hydrogen' : models[0]?.id };
  }
}
