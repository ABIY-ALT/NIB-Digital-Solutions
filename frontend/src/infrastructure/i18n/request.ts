import { cookies } from 'next/headers';
import { cache } from 'react';
import { appConfig } from '@/infrastructure/config/app.config';
import { loadMessages, type Messages } from './messages';

export const LOCALE_COOKIE = 'NEXT_LOCALE';

/** Dates and times are shown in the bank's time zone, on the server and in the browser alike. */
export const TIME_ZONE = 'Africa/Addis_Ababa';

/** What the translations of one request are made from. */
export interface IntlConfig {
  locale: string;
  messages: Messages;
  timeZone: string;
}

/** Resolves the locale from the user's preference cookie (no locale in the URL). */
export async function resolveLocale(): Promise<string> {
  const preferred = (await cookies()).get(LOCALE_COOKIE)?.value;
  return preferred && appConfig.i18n.locales.includes(preferred)
    ? preferred
    : appConfig.i18n.defaultLocale;
}

/** The request's locale, messages and time zone (read once per request). */
export const getIntlConfig = cache(async (): Promise<IntlConfig> => {
  const locale = await resolveLocale();
  return { locale, messages: await loadMessages(locale), timeZone: TIME_ZONE };
});
