import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { decodeBase64url } from './base64url.ts';
import { parseDevice, type Device } from './device.ts';

export type SealKey = { id: string; key: Buffer };
export const SEAL_KEY_ID = /^[A-Za-z0-9_-]{1,16}$/;

const NONCE = 12;
const TAG = 16;
const aad = (id: string) => Buffer.from(`deft-push-relay/v1/${id}`);

/**
 * Seals a device's fields into its endpoint (AES-256-GCM), so the relay stores nothing. The first key seals; every
 * key opens. An endpoint is `<key id>.<nonce, ciphertext and tag>`, and the key id is authenticated with the rest.
 */
export class Sealer {
  private readonly keys: Map<string, Buffer>;
  private readonly current: SealKey;

  constructor(ring: readonly SealKey[]) {
    if (!ring[0]) throw new Error('At least one sealing key is needed');
    this.current = ring[0];
    this.keys = new Map(ring.map(({ id, key }) => [id, key]));
  }

  seal(device: Device): string {
    const { id, key } = this.current;
    const nonce = randomBytes(NONCE);
    const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG });
    cipher.setAAD(aad(id));
    const plain = JSON.stringify({
      platform: device.platform, token: device.token, sandbox: device.sandbox, application_server_key: device.applicationServerKey,
    });
    const sealed = Buffer.concat([nonce, cipher.update(plain, 'utf8'), cipher.final(), cipher.getAuthTag()]);
    return `${id}.${sealed.toString('base64url')}`;
  }

  /** Null when the endpoint was altered, or sealed with a key this relay does not have. */
  open(value: string): Device | null {
    const dot = value.indexOf('.');
    const id = value.slice(0, Math.max(0, dot));
    const key = this.keys.get(id);
    const sealed = decodeBase64url(value.slice(dot + 1));
    if (!key || !sealed || sealed.length <= NONCE + TAG) return null;
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, NONCE), { authTagLength: TAG });
      decipher.setAAD(aad(id));
      decipher.setAuthTag(sealed.subarray(-TAG));
      const plain = Buffer.concat([decipher.update(sealed.subarray(NONCE, -TAG)), decipher.final()]);
      return parseDevice(JSON.parse(plain.toString('utf8')));
    } catch {
      return null;
    }
  }
}
