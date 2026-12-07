import { type FastifyRequest } from 'fastify';
import { type Config } from '../config';
import { forbidden } from '../lib/errors';
import { requireUser } from './plugin';

export function isInstanceAdmin(config: Config, userId: string): boolean {
  return config.BOOKCLUB_INSTANCE_ADMIN_USER_IDS.has(userId);
}

/** D346: a configured account's current server session is the only admin authority. */
export function requireInstanceAdmin(config: Config, request: FastifyRequest): void {
  const { id } = requireUser(request);
  if (!isInstanceAdmin(config, id)) throw forbidden('Instance administrator access is required.');
}
