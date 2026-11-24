import { describe, expect, it, vi } from 'vitest';
import { getWeather } from './weather.js';

describe('getWeather', () => {
  it('bounds city input and degrades unavailable upstreams gracefully', async () => {
    const fetcher = vi.fn();
    await expect(getWeather('x'.repeat(101), fetcher)).resolves.toMatchObject({ available: false });
    expect(fetcher).not.toHaveBeenCalled();
    fetcher.mockResolvedValue({ ok: false } as Response);
    await expect(getWeather('Paris', fetcher)).resolves.toEqual({ available: false, message: 'Weather unavailable' });
  });
});
