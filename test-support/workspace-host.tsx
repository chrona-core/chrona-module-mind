import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '../../chrona-module-web/node_modules/@tanstack/react-query';
import { ModuleHostProvider, type ModuleHost } from '../../chrona-module-web/src/module-host';
import { OverlayContainer } from '../../chrona-module-web/src/overlay-container';
import { ConfirmationProvider } from '../../chrona-module-web/src/overlays';
import { navigate, useRouter } from '../../chrona-module-web/src/router';
import { MindLocale } from '../workspace-locale';
import { MindApp } from '../ui-views/MindApp';
import type { MindContext } from '../ui-views/shared';

export type FixtureContext = Omit<MindContext, 'navigate'>;
export { callMind } from '../ui-views/shared';

function FixturePage({ context }: { context: MindContext }) {
    useRouter();
    return <MindLocale.Provider value={context.locale ?? 'zh-CN'}><MindApp context={context}/></MindLocale.Provider>;
}

export default function mount(element: HTMLElement, context: FixtureContext) {
    const root = createRoot(element);
    const client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
    const update = (next: FixtureContext) => {
        const host: ModuleHost = {
            module: 'mind', moduleId: 'fixture-mind', hash: 'fixture', id: 'main', revision: '1', props: next.props ?? {},
            call: async <T,>(tool: string, args = {}) => await next.call(tool, args) as T,
            navigate, contentUrl: () => { throw Error('Mind does not register a content tool'); },
        };
        root.render(<QueryClientProvider client={client}><OverlayContainer.Provider value={element}><ConfirmationProvider><ModuleHostProvider value={host}>
            <FixturePage context={{ ...next, navigate }}/>
        </ModuleHostProvider></ConfirmationProvider></OverlayContainer.Provider></QueryClientProvider>);
    };
    update(context);
    return { update, destroy() { root.unmount(); client.clear(); } };
}
