import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types.js';
import { AppModule } from './../src/app.module.js';

describe('Document access (e2e)', () => {
  let app: INestApplication<App>;

  beforeEach(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.setGlobalPrefix('api/v1');
    await app.init();
  });

  it('reports safe liveness without authentication or sensitive details', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/v1/healthz')
      .expect(200);
    expect(response.body).toEqual({ status: 'ok' });
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('rejects anonymous document listing', () => {
    return request(app.getHttpServer()).get('/api/v1/documents').expect(401);
  });

  afterEach(async () => {
    await app.close();
  });
});
