import { CalBackendPatchSchema } from '@bookclub/shared';
import { type FastifyInstance } from 'fastify';
import { requireInstanceAdmin } from '../auth/instance-admin';
import { requireUser } from '../auth/plugin';
import { calBackendStatus, updateCalBackend } from '../cal/backend';
import { type AppContext } from '../context';
import { parse } from '../lib/errors';

export function adminCalRoutes(app: FastifyInstance, ctx: AppContext): void {
  void app.register(async (scope) => {
    scope.addHook('onRequest', async (request, reply) => {
      void reply.header('Cache-Control', 'private, no-store');
      requireInstanceAdmin(ctx.config, request);
    });
    // Older installed service workers cache authenticated GET responses for offline reading.
    // Use a status POST so those workers also go straight to the current session on the server.
    scope.post('/cal-backend/status', { bodyLimit: 1024 }, async () => calBackendStatus(ctx));
    scope.patch('/cal-backend', { bodyLimit: 4096 }, async (request) =>
      updateCalBackend(ctx, requireUser(request).id, parse(CalBackendPatchSchema, request.body)));
  }, { prefix: '/api/admin' });
}
