import { LocalTrustBackend } from './local-engine.mjs';
import { RatahqTrustBackend } from './ratahq-backend.mjs';

/**
 * Instantiate either the live RataHQ Consumer API v1 backend or the
 * faithful local preview engine.
 *
 * @param {{ config: ReturnType<import('../config.mjs').loadConfig>, db: import('../db.mjs').JejakDb }} args
 */
export function createTrustBackend({ config, db }) {
  if (config.trustBackend === 'ratahq') {
    return new RatahqTrustBackend({
      origin: config.ratahq.origin,
      credentialFile: config.ratahq.credentialFile,
      tenantId: config.ratahq.tenantId,
      applicationId: config.ratahq.applicationId,
      keyEpoch: config.ratahq.keyEpoch,
      verifierMode: config.ratahq.verifierMode,
    });
  }
  return new LocalTrustBackend({
    db,
    tenantId: config.ratahq.tenantId,
    applicationId: config.ratahq.applicationId,
  });
}
