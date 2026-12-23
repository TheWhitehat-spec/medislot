import { defineConfig } from 'prisma/config';

// For the Prisma command line only, which changes tables as the database owner. The app itself connects with
// DATABASE_URL, an account that can only read and write rows.
export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  datasource: { url: process.env.MIGRATION_DATABASE_URL ?? '' },
});
