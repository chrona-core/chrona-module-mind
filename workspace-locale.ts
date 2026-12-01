import { createContext, useContext } from 'react';
import english from './workspace-locale-en.json';

export type Locale = 'zh-CN' | 'en';
export type Copy = keyof typeof english;
export type Translate = (message: Copy, ...values: (string | number)[]) => string;
export const MindLocale = createContext<Locale>('zh-CN');

export function useMindLocale() {
    const locale = useContext(MindLocale);
    const t: Translate = (message, ...values) => {
        const copy = locale === 'en' ? english[message] : message;
        return copy.replace(/\{(\d+)\}/g, (match, index) => String(values[Number(index)] ?? match));
    };
    return {
        t,
        date: (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value))
            ? new Date(value).toLocaleString(locale) : t('尚无记录'),
        number: (value: unknown) => typeof value === 'number' ? value.toLocaleString(locale) : t('未知'),
        message: (value: string) => Object.hasOwn(english, value) ? t(value as Copy) : value,
    };
}
