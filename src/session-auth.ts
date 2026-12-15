import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

export type Principal = { principalId: string; username: string };
export type SocketGrant = Principal & { path: '/ws' | '/whiteboard'; roomId: string; expiresAt: number; authorization: string };

const tickets = new Map<string, SocketGrant>();
const ticketLifetimeMs = 30_000;
const maxTickets = 10_000;

function ticketHash(ticket: string) {
  return createHash('sha256').update(ticket).digest('hex');
}

export async function authenticate(request: IncomingMessage): Promise<Principal | null> {
  return introspectAuthorization(request.headers.authorization ?? '');
}

export async function introspectAuthorization(authorization: string): Promise<Principal | null> {
  if (!/^Bearer [A-Za-z0-9._~-]{1,8192}$/.test(authorization)) return null;
  const endpoint = process.env.SESSION_INTROSPECTION_URL;
  const internalToken = process.env.SESSION_INTERNAL_TOKEN;
  if (!endpoint || !internalToken) throw new Error('SESSION_UNAVAILABLE');
  const response = await fetch(endpoint, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(2500),
    headers: { authorization, 'x-session-internal-token': internalToken },
  });
  if (response.status === 401) return null;
  if (!response.ok) throw new Error('SESSION_UNAVAILABLE');
  const value: unknown = await response.json();
  if (!value || typeof value !== 'object') throw new Error('SESSION_UNAVAILABLE');
  const principal = value as Partial<Principal>;
  if (typeof principal.principalId !== 'string' || !principal.principalId ||
      typeof principal.username !== 'string' || !principal.username || principal.username.length > 60) {
    throw new Error('SESSION_UNAVAILABLE');
  }
  return { principalId: principal.principalId, username: principal.username };
}

export function issueSocketTicket(principal: Principal, path: SocketGrant['path'], roomId: string, authorization: string) {
  const now = Date.now();
  for (const [key, grant] of tickets) if (grant.expiresAt <= now) tickets.delete(key);
  if (tickets.size >= maxTickets) throw new Error('TICKET_CAPACITY');
  const ticket = randomBytes(32).toString('base64url');
  tickets.set(ticketHash(ticket), { ...principal, path, roomId, authorization, expiresAt: now + ticketLifetimeMs });
  return { ticket, expiresIn: ticketLifetimeMs / 1000 };
}

export function consumeSocketTicket(request: IncomingMessage, path: string): SocketGrant | null {
  const protocols = String(request.headers['sec-websocket-protocol'] ?? '').split(',').map(value => value.trim());
  if (protocols.length !== 2 || protocols[0] !== 'caribbean-session' || !/^ticket\.[A-Za-z0-9_-]{43}$/.test(protocols[1] ?? '')) return null;
  const key = ticketHash(protocols[1]!.slice(7));
  const grant = tickets.get(key);
  tickets.delete(key);
  return grant && grant.expiresAt > Date.now() && grant.path === path ? grant : null;
}
