import 'server-only';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@/generated/prisma/client';
import { env } from './env';

// The app connects as medislot_app (least privilege). Migrations use a different credential.
const globalForDb = globalThis as unknown as { __medislotDb?: PrismaClient };

function create(): PrismaClient {
  return new PrismaClient({ adapter: new PrismaPg({ connectionString: env().DATABASE_URL }) });
}

export const db: PrismaClient = globalForDb.__medislotDb ?? create();
if (env().NODE_ENV !== 'production') globalForDb.__medislotDb = db;

export type Tx = Parameters<Parameters<PrismaClient['$transaction']>[0]>[0];
export type DbOrTx = PrismaClient | Tx;
