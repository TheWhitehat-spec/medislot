import { defineConfig } from 'prisma/config';

// Prisma CLI (migrate, seed) always runs as the OWNER role.
// The Next.js app never loads MIGRATION_DATABASE_URL; it connects as medislot_app (DATABASE_URL).
// scripts/db.mjs injects the right URL per target database (dev / test).
export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
    seed: 'tsx prisma/seed.ts',
  },
  datasource: {
    url: process.env.MIGRATION_DATABASE_URL ?? '',
  },
});
