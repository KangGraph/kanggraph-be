import { tool } from 'ai';
import { z } from 'zod';

export async function getWeather(city: string, fetcher: typeof fetch = fetch) {
  const normalized = city.trim();
  if (normalized.length < 1 || normalized.length > 100) return { available: false, message: 'Weather unavailable' };
  const signal = AbortSignal.timeout(4000);
  try {
    const geo = await fetcher(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(normalized)}&count=1&language=en&format=json`, { signal });
    if (!geo.ok) return { available: false, message: 'Weather unavailable' };
    const result = await geo.json() as { results?: { name: string; latitude: number; longitude: number }[] };
    const place = result.results?.[0];
    if (!place) return { available: false, message: 'Weather unavailable' };
    const forecast = await fetcher(`https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}&current=temperature_2m,weather_code`, { signal });
    if (!forecast.ok) return { available: false, message: 'Weather unavailable' };
    const body = await forecast.json() as { current?: { temperature_2m: number; weather_code: number } };
    if (!body.current) return { available: false, message: 'Weather unavailable' };
    return { available: true, city: place.name, ...body.current };
  } catch { return { available: false, message: 'Weather unavailable' }; }
}

export const weatherTool = tool({
  description: 'Get current weather for a city.',
  inputSchema: z.object({ city: z.string().trim().min(1).max(100) }),
  execute: ({ city }) => getWeather(city),
});
