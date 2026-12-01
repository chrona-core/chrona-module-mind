import { defineChronaPage, useLocale, useModuleHost } from '@chrona/web-ui';
import { MindLocale } from './workspace-locale';
import { MindApp } from './ui-views/MindApp';
import type { MindProps } from './ui-views/shared';

export default defineChronaPage(function MindPage() {
    const host = useModuleHost();
    const locale = useLocale();
    return <MindLocale.Provider value={locale}><MindApp context={{
        props: host.props as MindProps, call: host.call, navigate: host.navigate,
    }}/></MindLocale.Provider>;
});
