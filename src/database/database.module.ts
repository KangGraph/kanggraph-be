import { Module, OnApplicationShutdown } from '@nestjs/common';
import { Pool } from 'pg';

class DatabaseShutdown implements OnApplicationShutdown {
  constructor(private readonly pool: Pool) {}
  onApplicationShutdown() { return this.pool.end(); }
}

@Module({
  providers: [
    { provide: Pool, useFactory: () => new Pool({ connectionString: process.env.DATABASE_URL }) },
    { provide: DatabaseShutdown, useFactory: (pool: Pool) => new DatabaseShutdown(pool), inject: [Pool] },
  ],
  exports: [Pool],
})
export class DatabaseModule {}
