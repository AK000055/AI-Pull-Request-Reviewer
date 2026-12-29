import { existsSync } from 'node:fs';
import { defineConfig } from 'prisma/config';

// Load local .env for CLI workflows when present without adding a dotenv dependency.
if (existsSync('.env') && typeof process.loadEnvFile === 'function') {
  process.loadEnvFile('.env');
}

const databaseUrl = process.env['DATABASE_URL']?.trim();

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
  },
  ...(databaseUrl ? { datasource: { url: databaseUrl } } : {}),
});
