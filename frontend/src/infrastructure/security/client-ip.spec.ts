import { describe, expect, it, vi } from 'vitest';
import { clientIpOf } from './client-ip';

vi.mock('@/infrastructure/config/env', () => ({ env: () => ({ TRUSTED_PROXY_HOPS: 1 }) }));

const from = (headers: Record<string, string>, hops?: number) =>
  clientIpOf(new Headers(headers), hops);

describe('clientIpOf', () => {
  it('takes the address the trusted proxy appended, not what the client wrote', () => {
    expect(from({ 'x-forwarded-for': '203.0.113.9, 198.51.100.7' })).toBe('198.51.100.7');
    expect(from({ 'x-forwarded-for': '1.1.1.1, 2.2.2.2, 198.51.100.7' })).toBe('198.51.100.7');
  });

  it('ignores X-Real-IP, which reaches the server as the client sent it', () => {
    expect(from({ 'x-real-ip': '203.0.113.9', 'x-forwarded-for': '198.51.100.7' })).toBe(
      '198.51.100.7',
    );
    expect(from({ 'x-real-ip': '203.0.113.9' })).toBeUndefined();
  });

  it('counts the configured number of proxies from the right', () => {
    const chain = { 'x-forwarded-for': '203.0.113.9, 198.51.100.7, 10.0.0.2' };
    expect(from(chain, 1)).toBe('10.0.0.2');
    expect(from(chain, 2)).toBe('198.51.100.7');
    // Fewer entries than proxies: the left-most is the closest to the client we have.
    expect(from({ 'x-forwarded-for': '198.51.100.7' }, 3)).toBe('198.51.100.7');
  });

  it('drops a port and otherwise keeps the address as the proxy wrote it', () => {
    expect(from({ 'x-forwarded-for': '198.51.100.7:51234' })).toBe('198.51.100.7');
    expect(from({ 'x-forwarded-for': '[2001:db8::1]:443' })).toBe('2001:db8::1');
    expect(from({ 'x-forwarded-for': '[2001:db8::1]' })).toBe('2001:db8::1');
    expect(from({ 'x-forwarded-for': '2001:db8::1' })).toBe('2001:db8::1');
    expect(from({ 'x-forwarded-for': '::ffff:198.51.100.7' })).toBe('::ffff:198.51.100.7');
    expect(from({ 'x-forwarded-for': '::1' })).toBe('::1');
  });

  it('gives a real visitor the same address the old code did', () => {
    // Behind IIS a genuine request carries only the visitor's own address.
    expect(from({ 'x-forwarded-for': '198.51.100.7' })).toBe('198.51.100.7');
  });

  it('refuses anything that is not an IP address', () => {
    for (const value of [
      '',
      ' , ',
      'unknown',
      '198.51.100.7.1',
      '198.51.100.300',
      '[2001:db8::1]x',
      '[2001:db8::1',
      'a'.repeat(500),
      '<script>',
    ]) {
      expect(from({ 'x-forwarded-for': value })).toBeUndefined();
    }
    expect(from({})).toBeUndefined();
  });

  it('reads the hop count from the environment by default', () => {
    expect(clientIpOf(new Headers({ 'x-forwarded-for': '203.0.113.9, 198.51.100.7' }))).toBe(
      '198.51.100.7',
    );
  });
});
