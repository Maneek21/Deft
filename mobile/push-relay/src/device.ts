import { createPublicKey, type KeyObject } from 'node:crypto';
import { decodeBase64url } from './base64url.ts';

export type Platform = 'apns' | 'fcm';

export type Device = {
  platform: Platform;
  token: string;
  sandbox: boolean;
  /** The one server key (VAPID public key) that may send to this device, base64url. */
  applicationServerKey: string;
};

/**
 * The only token shapes the relay takes. An Apple token becomes part of a request path, so it is hex and nothing
 * else; a Google token only ever goes into a JSON body, and has no character that means anything in a URL.
 */
const TOKEN_SHAPES: Record<Platform, RegExp> = {
  apns: /^[0-9a-fA-F]{64,200}$/,
  fcm: /^[A-Za-z0-9_:-]{32,1024}$/,
};

/** The public key for an uncompressed P-256 point in base64url, or null when it is not a point on the curve. */
export function p256PublicKey(value: unknown): KeyObject | null {
  const point = decodeBase64url(value);
  if (point?.length !== 65 || point[0] !== 4) return null;
  try {
    return createPublicKey({
      format: 'jwk',
      key: { kty: 'EC', crv: 'P-256', x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') },
    });
  } catch {
    return null;
  }
}

/** Reads the body of POST /v1/devices. Null when any field is not exactly what the contract says. */
export function parseDevice(value: unknown): Device | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { platform, token, sandbox, application_server_key: key } = value as Record<string, unknown>;
  if (platform !== 'apns' && platform !== 'fcm') return null;
  if (typeof token !== 'string' || !TOKEN_SHAPES[platform].test(token)) return null;
  if (sandbox !== undefined && typeof sandbox !== 'boolean') return null;
  if (typeof key !== 'string' || !p256PublicKey(key)) return null;
  return {
    platform,
    token: platform === 'apns' ? token.toLowerCase() : token,
    sandbox: platform === 'apns' && sandbox === true,
    applicationServerKey: key,
  };
}
