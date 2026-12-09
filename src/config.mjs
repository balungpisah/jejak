import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Load simple KEY=VALUE entries from a local .env file if present,
 * without overwriting already-set process environment variables.
 * @param {string} [filePath]
 */
export function loadDotEnv(filePath = resolve(process.cwd(), '.env')) {
  if (!existsSync(filePath)) return;
  const raw = readFileSync(filePath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"'))
      || (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

/**
 * Resolve runtime configuration from environment variables.
 * @param {Record<string, string | undefined>} [env]
 */
export function loadConfig(env = process.env) {
  const port = Number(env.PORT ?? '3080');
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid PORT: ${env.PORT}`);
  }
  const host = env.HOST ?? '127.0.0.1';
  const publicHost = (host === '0.0.0.0' || host === '127.0.0.1') ? 'localhost' : host;
  const publicUrl = (env.JEJAK_PUBLIC_URL ?? `http://${publicHost}:${port}`).replace(/\/$/, '');
  const mode = env.JEJAK_MODE === 'production' ? 'production' : 'demo';
  const trustBackend = env.JEJAK_TRUST_BACKEND === 'ratahq' ? 'ratahq' : 'local';
  const dataDir = resolve(env.JEJAK_DATA_DIR ?? './data');
  const dbPath = env.JEJAK_DB_PATH ?? resolve(dataDir, 'jejak.sqlite');
  const enableOembed = env.JEJAK_ENABLE_OEMBED === '1' || env.JEJAK_ENABLE_OEMBED === 'true';

  const ratahq = {
    origin: env.RATAHQ_ORIGIN ?? null,
    credentialFile: env.RATAHQ_CREDENTIAL_FILE ?? null,
    tenantId: env.RATAHQ_TENANT_ID ?? 'balungpisah',
    applicationId: env.RATAHQ_APPLICATION_ID ?? 'jejak-media',
    keyEpoch: Number(env.RATAHQ_KEY_EPOCH ?? '1'),
    verifierMode: env.RATAHQ_VERIFIER_MODE === 'judge' ? 'judge' : 'platform',
  };

  if (trustBackend === 'ratahq') {
    if (!ratahq.origin) {
      throw new Error('RATAHQ_ORIGIN is required when JEJAK_TRUST_BACKEND=ratahq');
    }
    if (!ratahq.credentialFile) {
      throw new Error('RATAHQ_CREDENTIAL_FILE is required when JEJAK_TRUST_BACKEND=ratahq');
    }
    if (!Number.isInteger(ratahq.keyEpoch) || ratahq.keyEpoch < 1) {
      throw new Error(`Invalid RATAHQ_KEY_EPOCH: ${env.RATAHQ_KEY_EPOCH}`);
    }
  }

  return {
    port,
    host,
    publicUrl,
    mode,
    trustBackend,
    dataDir,
    dbPath,
    enableOembed,
    ratahq,
  };
}
