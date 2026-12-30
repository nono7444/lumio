// DNS de la PS5 (service à part sur le serveur) : allumé ou non, ce qu'il a bloqué, et suivi de la liste d'origine.
import { serverCall } from '@/lib/chat';
import type { Settings } from '@/lib/settings';

type Change = { added: string[]; removed: string[] };
export type DnsEntry = { name: string; count: number; first: number; last: number; blocked: boolean };
export type DnsState = {
  /** on : marche · off : éteint · problem : ne bloque plus · offline : sans Internet · absent : pas installé */
  status: 'on' | 'off' | 'problem' | 'offline' | 'absent';
  ip: string;
  at: number | null;
  testAt: number | null;
  lastClient: number | null;
  days: Record<string, { blocked: number; allowed: number }>;
  log: DnsEntry[];
  list: { block: string[]; allow: string[] };
  source: { at: number | null; okAt: number | null; error: string | null; changedAt: number | null; change: { block: Change; allow: Change } | null; waiting: boolean };
  canRevert: boolean;
};

export const dnsApi = {
  get: (s: Settings) => serverCall<DnsState>(s, '/api/dns-ps5'),
  check: (s: Settings) => serverCall<DnsState>(s, '/api/dns-ps5/check', { method: 'POST', body: '{}' }),
  revert: (s: Settings) => serverCall<DnsState>(s, '/api/dns-ps5/revert', { method: 'POST', body: '{}' }),
};
