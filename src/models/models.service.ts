import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { z } from 'zod';

const modelCatalogSchema = z.object({
  data: z
    .array(z.object({ id: z.string(), name: z.string().optional() }))
    .optional(),
});
const BASE_URL = 'https://kiyararouter.web.id/v1';
const DEFAULT_MODEL_ID = 'deepseek-ai/deepseek-v4.1-flash';

@Injectable()
export class ModelsService {
  constructor(private readonly config: ConfigService) {}

  provider(
    modelId: string,
  ): ReturnType<ReturnType<typeof createOpenAICompatible>> {
    const key = this.config.get<string>('AI_API_KEY');
    if (!key)
      throw new ServiceUnavailableException('Kiyara Router is not configured');
    return createOpenAICompatible({
      name: 'kiyara-router',
      baseURL: BASE_URL,
      apiKey: key,
    }).chatModel(modelId);
  }

  async list() {
    const key = this.config.get<string>('AI_API_KEY');
    if (!key)
      throw new ServiceUnavailableException('Kiyara Router is not configured');
    const response = await fetch(`${BASE_URL}/models`, {
      headers: { Authorization: `Bearer ${key}` },
    });
    if (!response.ok) {
      throw new ServiceUnavailableException(
        'Kiyara Router model catalog request failed',
      );
    }
    const body = modelCatalogSchema.safeParse(await response.json());
    if (!body.success) {
      throw new ServiceUnavailableException(
        'Kiyara Router model catalog response was invalid',
      );
    }
    const models = (body.data.data ?? []).map((model) => ({
      id: model.id,
      name: model.name ?? model.id,
      capabilities: ['text'],
    }));
    return {
      models,
      defaultModelId: models.some((model) => model.id === DEFAULT_MODEL_ID)
        ? DEFAULT_MODEL_ID
        : models[0]?.id,
    };
  }
}
