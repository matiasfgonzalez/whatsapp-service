import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { databasePool } from './dbUrl.js';

const { pool, schema } = databasePool();

const prisma = new PrismaClient({
  adapter: new PrismaPg(pool, {
    schema,
    // Conexión ociosa cortada por el servidor: el pool la descarta y abre otra
    onPoolError: (err) => console.warn('⚠️  Conexión a la base cortada:', err.message),
  }),
  log: process.env.NODE_ENV === 'development' ? ['warn', 'error'] : ['error'],
});

export default prisma;
