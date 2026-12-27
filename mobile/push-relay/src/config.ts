import { createPrivateKey, type KeyObject } from 'node:crypto';
import type { ApnsConfig } from './apns.ts';
import type { FcmConfig } from './fcm.ts';
import type { Limit } from './limits.ts';
import { SEAL_KEY_ID, type SealKey } from './seal.ts';

export type RelayConfig = {
  /** The relay's own public origin: what endpoints start with, and what a VAPID token must name. */
  origin: string;
  port: number;
  sealKeys: SealKey[];
  apns: ApnsConfig | null;
  fcm: FcmConfig | null;
  /** Proxies in front of the relay that each add one X-Forwarded-For entry. */
  trustedProxies: number;
  limits: { devicesPerAddress: Limit; pushesPerAddress: Limit; pushesPerEndpoint: Limit };
};

type Source = Record<string, string | undefined>;

/** Every message names the setting and never its value. */
const invalid = (name: string, rule: string) => new Error(`${name} ${rule}`);

function wholeNumber(source: Source, name: string, fallback: number, min: number, max: number): number {
  const value = source[name]?.trim();
  if (!value) return fallback;
  const number = /^\d{1,9}$/.test(value) ? Number(value) : NaN;
  if (!(number >= min && number <= max)) throw invalid(name, `must be a whole number from ${min} to ${max}`);
  return number;
}

function publicOrigin(source: Source): string {
  let url: URL | null = null;
  try { url = new URL(source.RELAY_PUBLIC_URL?.trim() ?? ''); } catch { /* reported below */ }
  const local = url?.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
  if (!url || (url.protocol !== 'https:' && !local) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw invalid('RELAY_PUBLIC_URL', 'must be the https address of this relay with no path');
  }
  return url.origin;
}

function sealKeys(source: Source): SealKey[] {
  const rule = 'must be "id:key" entries separated by commas, the current one first; each key is 32 random bytes in base64';
  const ring = (source.RELAY_SEAL_KEYS ?? '').split(',').map((entry) => entry.trim()).filter(Boolean).map((entry) => {
    const [id = '', encoded = '', ...rest] = entry.split(':');
    const key = Buffer.from(encoded, 'base64');
    if (rest.length > 0 || !SEAL_KEY_ID.test(id) || !/^[A-Za-z0-9+/_-]{43}=?$/.test(encoded) || key.length !== 32) throw invalid('RELAY_SEAL_KEYS', rule);
    return { id, key };
  });
  if (ring.length === 0 || new Set(ring.map(({ id }) => id)).size !== ring.length) throw invalid('RELAY_SEAL_KEYS', rule);
  return ring;
}

function privateKey(name: string, pem: string, fits: (key: KeyObject) => boolean, rule: string): KeyObject {
  try {
    // An environment file often keeps the line breaks as \n.
    const key = createPrivateKey(pem.replaceAll('\\n', '\n'));
    if (fits(key)) return key;
  } catch { /* reported below, without the key */ }
  throw invalid(name, rule);
}

function apns(source: Source): ApnsConfig | null {
  const names = ['APNS_KEY_ID', 'APNS_TEAM_ID', 'APNS_PRIVATE_KEY'] as const;
  const [keyId, teamId, pem] = names.map((name) => source[name]?.trim() ?? '') as [string, string, string];
  if (!keyId && !teamId && !pem) return null;
  if (!keyId || !teamId || !pem) throw new Error(`${names.join(', ')} must be set together`);
  if (!/^[A-Z0-9]{10}$/.test(keyId)) throw invalid('APNS_KEY_ID', 'must be the 10-character key id');
  if (!/^[A-Z0-9]{10}$/.test(teamId)) throw invalid('APNS_TEAM_ID', 'must be the 10-character team id');
  const topic = source.APNS_TOPIC?.trim() || 'ing.deft.app';
  if (!/^[A-Za-z0-9.-]{1,155}$/.test(topic)) throw invalid('APNS_TOPIC', 'must be the app\'s bundle id');
  return {
    keyId, teamId, topic,
    privateKey: privateKey('APNS_PRIVATE_KEY', pem, (key) => key.asymmetricKeyDetails?.namedCurve === 'prime256v1', 'must be the P-256 private key (.p8) in PEM form'),
  };
}

function fcm(source: Source): FcmConfig | null {
  const text = source.FCM_SERVICE_ACCOUNT?.trim();
  if (!text) return null;
  let account: Record<string, unknown> | null = null;
  try { account = JSON.parse(text) as Record<string, unknown> | null; } catch { /* reported below, without the text */ }
  const { project_id: projectId, client_email: clientEmail, private_key: pem } = account ?? {};
  if (typeof projectId !== 'string' || !/^[a-z0-9-]{4,40}$/.test(projectId) || typeof clientEmail !== 'string' || !clientEmail || typeof pem !== 'string') {
    throw invalid('FCM_SERVICE_ACCOUNT', 'must be the JSON of a service account, with project_id, client_email and private_key');
  }
  return {
    projectId, clientEmail,
    privateKey: privateKey('FCM_SERVICE_ACCOUNT', pem, (key) => key.asymmetricKeyType === 'rsa', 'must hold an RSA private_key in PEM form'),
  };
}

export function readConfig(source: Source): RelayConfig {
  const config: RelayConfig = {
    origin: publicOrigin(source),
    port: wholeNumber(source, 'PORT', 8080, 1, 65_535),
    sealKeys: sealKeys(source),
    apns: apns(source),
    fcm: fcm(source),
    trustedProxies: wholeNumber(source, 'RELAY_TRUSTED_PROXIES', 0, 0, 10),
    limits: {
      devicesPerAddress: { max: wholeNumber(source, 'RELAY_DEVICES_PER_HOUR', 60, 1, 1_000_000), windowMs: 3_600_000 },
      pushesPerAddress: { max: wholeNumber(source, 'RELAY_PUSHES_PER_ADDRESS_PER_MINUTE', 3000, 1, 1_000_000), windowMs: 60_000 },
      pushesPerEndpoint: { max: wholeNumber(source, 'RELAY_PUSHES_PER_ENDPOINT_PER_MINUTE', 60, 1, 1_000_000), windowMs: 60_000 },
    },
  };
  if (!config.apns && !config.fcm) throw new Error('Set the APNS_* settings, FCM_SERVICE_ACCOUNT, or both');
  return config;
}
