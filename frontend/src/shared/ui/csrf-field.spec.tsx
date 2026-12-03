// @vitest-environment jsdom
import { render } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { CSRF_COOKIE } from '@/infrastructure/api/api-fetch';
import { CSRF_FIELD, CsrfField, CsrfTokenProvider } from './csrf-field';

const field = (token: string | undefined) => (
  <CsrfTokenProvider token={token}>
    <form method="post">
      <CsrfField />
    </form>
  </CsrfTokenProvider>
);

describe('CsrfField', () => {
  afterEach(() => {
    document.cookie = `${CSRF_COOKIE}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
  });

  it('puts the request token in the server-rendered form', () => {
    const html = renderToString(field('nonce.sig'));
    expect(html).toContain(`name="${CSRF_FIELD}"`);
    expect(html).toContain('value="nonce.sig"');
    expect(html).toContain('type="hidden"');
  });

  it('follows the live cookie in the browser (it rotates on sign-in and sign-out)', () => {
    document.cookie = `${CSRF_COOKIE}=${encodeURIComponent('fresh.sig')}; path=/`;
    const { container } = render(field('stale.sig'));
    const input = container.querySelector<HTMLInputElement>(`input[name="${CSRF_FIELD}"]`);
    expect(input?.type).toBe('hidden');
    expect(input?.value).toBe('fresh.sig');
  });
});
