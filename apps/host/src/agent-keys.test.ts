import { describe, expect, it } from 'vitest';
import { exportAgentKeys } from './agent-keys.js';

describe('exportAgentKeys', () => {
  it("gives other agents their keys from everlit.env, but never the host's own secrets", () => {
    const env: NodeJS.ProcessEnv = { GEMINI_API_KEY: 'already-set' };
    const exported = exportAgentKeys(
      [
        'ANTHROPIC_API_KEY=sk-ant-x',
        'EVERLIT_SECRET_KEY=' + 'k'.repeat(40),
        'TELEGRAM_BOT_TOKEN=123:abc',
        'OPENAI_API_KEY=sk-openai',
        'GEMINI_API_KEY=from-file',
        'EMPTY=',
      ].join('\n'),
      env,
    );
    expect(exported).toEqual(['OPENAI_API_KEY']);
    expect(env).toEqual({ GEMINI_API_KEY: 'already-set', OPENAI_API_KEY: 'sk-openai' });
  });
});
