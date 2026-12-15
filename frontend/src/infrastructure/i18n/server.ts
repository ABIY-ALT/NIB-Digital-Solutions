import 'server-only';
import { cache } from 'react';
import {
  createTranslator,
  type Messages,
  type NamespaceKeys,
  type NestedKeyOf,
} from 'use-intl/core';
import { getIntlConfig } from './request';

/**
 * Translations in Server Components, route handlers and server actions, for
 * the request's locale (request.ts). Client Components use the hooks from
 * use-intl (useTranslations, useLocale, useFormatter), fed by
 * IntlClientProvider in the root layout.
 */

/** The request's locale. */
export const getLocale = cache(async (): Promise<string> => (await getIntlConfig()).locale);

/** A translator for the request's locale, optionally scoped to a namespace ("auth.mfa"). */
export const getTranslations = cache(
  async <NestedKey extends NamespaceKeys<Messages, NestedKeyOf<Messages>> = never>(
    namespace?: NestedKey,
  ): Promise<ReturnType<typeof createTranslator<Messages, NestedKey>>> => {
    const { locale, messages, timeZone } = await getIntlConfig();
    return createTranslator<Messages, NestedKey>({
      locale,
      messages: messages as Messages,
      timeZone,
      namespace,
    });
  },
);
