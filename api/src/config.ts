import 'dotenv/config';
import path from 'node:path';

export const config = {
  port: Number(process.env.PORT ?? 4000),
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://app:app@localhost:5432/docreview',
  redisUrl: process.env.REDIS_URL ?? 'redis://localhost:6379',
  storageDir: path.resolve(process.env.STORAGE_DIR ?? './storage'),
  fixturesDir: path.resolve(process.env.FIXTURES_DIR ?? '../fixtures'),
  llm: {
    baseURL: process.env.LLM_BASE_URL ?? 'https://api.groq.com/openai/v1',
    apiKey: process.env.LLM_API_KEY ?? '',
    model: process.env.LLM_MODEL ?? '',
  },
};
