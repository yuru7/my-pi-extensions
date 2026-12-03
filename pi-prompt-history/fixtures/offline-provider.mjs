// PTY fixture: successful assistant turns without network or credentials.
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';

export default function (pi) {
  pi.registerProvider('history-test', {
    baseUrl: 'http://localhost.invalid',
    apiKey: 'offline-test',
    api: 'history-test',
    models: [
      {
        id: 'local',
        name: 'History test',
        reasoning: false,
        input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 32768,
        maxTokens: 1024,
      },
    ],
    streamSimple(model) {
      const stream = createAssistantMessageEventStream();
      const message = {
        role: 'assistant',
        content: [{ type: 'text', text: 'Offline reply' }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'stop',
        timestamp: Date.now(),
      };
      stream.push({ type: 'done', reason: 'stop', message });
      stream.end(message);
      return stream;
    },
  });
}
