import { ServiceUnavailableException } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelsService } from './models.service.js';

const API_KEY = 'test-key';

function setup(key: string | undefined = API_KEY) {
  const config = { get: vi.fn().mockReturnValue(key) };
  return new ModelsService(config as never);
}

describe('ModelsService', () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });

  it('creates a Kiyara Router chat model with the requested model id', () => {
    const service = setup();

    const model = service.provider('deepseek-ai/deepseek-v4.1-flash');

    expect(model.modelId).toBe('deepseek-ai/deepseek-v4.1-flash');
    expect(model.provider).toContain('kiyara-router');
  });

  it('loads and maps the OpenAI-compatible model catalog', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      Response.json({
        data: [
          { id: 'deepseek-ai/deepseek-v4.1-flash', name: 'DeepSeek Flash' },
          { id: 'z-ai/glm-5.3-flash', name: 'GLM 5.3 Flash' },
          { id: 'other/model' },
        ],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const service = setup();

    await expect(service.list()).resolves.toEqual({
      models: [
        {
          id: 'deepseek-ai/deepseek-v4.1-flash',
          name: 'DeepSeek Flash',
          capabilities: ['text'],
        },
        {
          id: 'z-ai/glm-5.3-flash',
          name: 'GLM 5.3 Flash',
          capabilities: ['text'],
        },
        { id: 'other/model', name: 'other/model', capabilities: ['text'] },
      ],
      defaultModelId: 'z-ai/glm-5.3-flash',
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://kiyararouter.web.id/v1/models',
      { headers: { Authorization: `Bearer ${API_KEY}` } },
    );
  });

  it('falls back to the first available model when the default is unavailable', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(Response.json({ data: [{ id: 'other/model' }] })),
    );

    await expect(setup().list()).resolves.toMatchObject({
      defaultModelId: 'other/model',
    });
  });

  it('requires an API key for model listing and generation', async () => {
    const service = setup('');

    expect(() => service.provider('model')).toThrow(
      ServiceUnavailableException,
    );
    await expect(service.list()).rejects.toThrow(ServiceUnavailableException);
  });

  it('reports a failed catalog request as unavailable', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response(null, { status: 500 })),
    );

    await expect(setup().list()).rejects.toThrow(
      'Kiyara Router model catalog request failed',
    );
  });
});
