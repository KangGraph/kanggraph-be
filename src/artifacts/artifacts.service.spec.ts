import { describe, expect, it, vi } from 'vitest';
import { ArtifactsService } from './artifacts.service.js';

describe('ArtifactsService', () => {
  it('returns snapshots only from the owner-scoped repository query', async () => {
    const versions = vi.fn().mockResolvedValue([{ id: 'v1', content: 'saved' }]);
    const service = new ArtifactsService({ versions } as never);
    await expect(service.versions('owner', 'chat', 'artifact')).resolves.toEqual({ versions: [{ id: 'v1', content: 'saved' }] });
    expect(versions).toHaveBeenCalledWith('owner', 'chat', 'artifact');
  });
  it('rejects updates for artifacts outside the owner scope', async () => {
    const update = vi.fn().mockResolvedValue(undefined);
    const service = new ArtifactsService({ update } as never);
    await expect(service.update('owner', 'chat', 'other-artifact', 'new')).rejects.toThrow('Artifact not found');
    expect(update).toHaveBeenCalledWith('owner', 'chat', 'other-artifact', 'new');
  });
});
