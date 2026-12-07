import { CalBackendPatchSchema } from '@bookclub/shared';
import { type FastifyInstance } from 'fastify';
import { requireInstanceAdmin } from '../auth/instance-admin';
import { requireUser } from '../auth/plugin';
import { probeCalModel } from '../cal/anthropic';
import { calBackendConfig, calBackendStatus, previewCalBackend, updateCalBackend } from '../cal/backend';
import { calDisclosure } from '../cal/consent';
import { voiceOutcomeReport } from '../cal/voice/outcomes';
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
    // How Cal's voice turns ended over the last 7 and 30 days (D360): counts only, read after the logs are gone.
    scope.post('/cal-backend/voice-outcomes', { bodyLimit: 1024 }, async () => voiceOutcomeReport(ctx.db));
    scope.post('/cal-backend/preview', { bodyLimit: 4096 }, async (request) => {
      const current = calDisclosure(calBackendConfig(ctx));
      const proposed = calDisclosure(previewCalBackend(ctx, parse(CalBackendPatchSchema, request.body), request.headers['if-match']));
      return { requiresConsent: current.enabled && current.version !== proposed.version };
    });
    scope.patch('/cal-backend', { bodyLimit: 4096 }, async (request) =>
      updateCalBackend(ctx, requireUser(request).id, parse(CalBackendPatchSchema, request.body), probeCalModel, request.headers['if-match']));
  }, { prefix: '/api/admin' });
}
