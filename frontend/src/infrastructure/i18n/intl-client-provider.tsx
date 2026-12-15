'use client';

import type { ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import type { IntlConfig } from './request';

/**
 * The request's locale, messages and time zone for the use-intl hooks in
 * Client Components. React context needs a Client Component, so the root
 * layout (a Server Component) renders this with what request.ts resolved.
 */
export function IntlClientProvider({
  locale,
  messages,
  timeZone,
  children,
}: IntlConfig & { children: ReactNode }) {
  return (
    <IntlProvider locale={locale} messages={messages} timeZone={timeZone}>
      {children}
    </IntlProvider>
  );
}
