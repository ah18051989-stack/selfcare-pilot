import path from 'node:path';

const num = (v, d) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};

export function loadConfig(env = process.env) {
  const dataDir = env.DATA_DIR || path.join(process.cwd(), 'data');
  return {
    port: num(env.PORT, 3000),
    dataDir,
    dbPath: env.DB_PATH || path.join(dataDir, 'selfcare.db'),
    databaseUrl: env.DATABASE_URL || '',
    sessionSecret: env.SESSION_SECRET || '',
    sessionTtlHours: num(env.SESSION_TTL_HOURS, 24),
    cookieSecure: String(env.COOKIE_SECURE || '0') === '1',
    seedOnStart: String(env.SEED_ON_START ?? '1') === '1',
    seedPassword: env.SEED_PASSWORD || 'Pilot@12345',
    seedProviderPassword: env.SEED_PROVIDER_PASSWORD || 'Provider@2026',
    nodeEnv: env.NODE_ENV || 'development',
  };
}
