import { describe, expect, it } from 'vitest';
import { nextTimeInZone, Redactor, startOfDayInZone } from './index.js';

describe('nextTimeInZone', () => {
  it('finds tonight in London in winter (UTC+0)', () => {
    const from = new Date('2026-12-14T20:00:00Z');
    expect(nextTimeInZone('01:00', 'Europe/London', from).toISOString()).toBe(
      '2026-12-15T01:00:00.000Z',
    );
  });

  it('handles summer time and other zones', () => {
    const from = new Date('2026-07-01T10:00:00Z');
    expect(nextTimeInZone('01:00', 'Europe/London', from).toISOString()).toBe(
      '2026-07-02T00:00:00.000Z',
    );
    expect(nextTimeInZone('07:30', 'Asia/Kolkata', from).toISOString()).toBe(
      '2026-07-02T02:00:00.000Z',
    );
  });

  it('is strictly after `from`', () => {
    const from = new Date('2026-12-15T01:00:00Z');
    expect(nextTimeInZone('01:00', 'UTC', from).toISOString()).toBe('2026-12-16T01:00:00.000Z');
  });

  it('computes the start of a local day', () => {
    expect(startOfDayInZone(new Date('2026-07-01T23:30:00Z'), 'Europe/London').toISOString()).toBe(
      '2026-07-01T23:00:00.000Z',
    );
  });
});

describe('Redactor', () => {
  it('removes secrets from nested values', () => {
    const r = new Redactor();
    r.add('STRIPE', 'sk_test_abcdef');
    r.add('SHORT', 'abc');
    expect(r.redact({ a: ['key sk_test_abcdef here'], b: 1, c: 'abc' })).toEqual({
      a: ['key [redacted:STRIPE] here'],
      b: 1,
      c: 'abc',
    });
  });
});
