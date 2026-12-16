// Configuración de la CLI de Prisma (migrate, generate, studio). El servicio se
// conecta por su cuenta en src/lib/prisma.js.
import 'dotenv/config';
import { defineConfig } from 'prisma/config';
import { directDatabaseUrl } from './src/lib/dbUrl.js';

const url = directDatabaseUrl();

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  // Siempre la conexión directa: las migraciones no funcionan bien a través del pooler.
  // `prisma generate` y `prisma validate` no necesitan base.
  ...(url && { datasource: { url } }),
});
