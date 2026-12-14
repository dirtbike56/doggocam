import { serve } from '@hono/node-server';
import { buildApp } from './app.js';
import { startRecordingCleanup } from './recordings.js';

const port = Number(process.env.PORT ?? 8080);
const { app, injectWebSocket, mediaIngest, hub, sessions } = buildApp();
const stopRecordingCleanup = startRecordingCleanup(
  process.env.RECORDINGS_DIR ?? './data/recordings',
  undefined,
  undefined,
  undefined,
  () => sessions.favoriteEventIds(),
);

const server = serve({ fetch: app.fetch, port }, (info) => {
  console.log(`DoggoCam server listening on :${info.port}`);
});
injectWebSocket(server);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    hub.stopHeartbeat();
    mediaIngest.stopAll();
    stopRecordingCleanup();
    server.close();
  });
}
