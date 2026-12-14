import { describe, expect, it } from 'vitest';
import { formatLoginCode, parseLoginCode } from './login-code.js';

describe('login codes', () => {
  it('carries the host, implying HTTPS for tailnet names', () => {
    const c = formatLoginCode('K7PQ2M9X', 'https://everlit.tail1234.ts.net');
    expect(c).toBe('K7PQ2M9X@everlit.tail1234.ts.net');
    expect(parseLoginCode(c)).toEqual({
      code: 'K7PQ2M9X',
      host: 'https://everlit.tail1234.ts.net',
    });
  });
  it('keeps a non-HTTPS scheme and port for local development', () => {
    const c = formatLoginCode('K7PQ2M9X', 'http://127.0.0.1:7420');
    expect(c).toBe('K7PQ2M9X@http://127.0.0.1:7420');
    expect(parseLoginCode(c)).toEqual({ code: 'K7PQ2M9X', host: 'http://127.0.0.1:7420' });
  });
  it('accepts a bare code', () => {
    expect(parseLoginCode(' K7PQ-2M9X ')).toEqual({ code: 'K7PQ-2M9X' });
  });
});
