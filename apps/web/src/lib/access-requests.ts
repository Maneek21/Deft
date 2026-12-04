// Requests for access to a document (Connected Docs B3). Stub: commit A of
// CONN-B3 carries only the exports the tests need.
import type { api as ApiClient } from './api';
import type { AttentionItem } from '@/hooks/use-attention';
import type { MenuSelectOption } from '@/components/controls/menu-select';

type Api = typeof ApiClient;

export type AccessRequestRole = 'view' | 'edit';
export type AccessRequestOutcome = { ok: true } | { ok: false; code: string | null; message: string };

export const ACCESS_REQUEST_ROLE_OPTIONS: ReadonlyArray<MenuSelectOption<AccessRequestRole>> = [];

export async function sendAccessRequest(_api: Pick<Api, 'post'>, _documentId: string, _role: AccessRequestRole): Promise<AccessRequestOutcome> {
  return { ok: false, code: null, message: 'not implemented' };
}

export async function decideAccessRequest(_api: Pick<Api, 'post'>, _documentId: string, _requestId: string,
  _decision: { grant: AccessRequestRole } | 'decline'): Promise<AccessRequestOutcome> {
  return { ok: false, code: null, message: 'not implemented' };
}

export function accessRequestRow(item: Pick<AttentionItem, 'title' | 'metadata'>, _names: ReadonlyMap<string, string>): { title: string; body: string } {
  return { title: item.title, body: '' };
}
