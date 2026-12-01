import { fileURLToPath } from 'node:url';

// Exercise the real SDK with one React instance, as in the Web import map.
export async function loadWorkspaceHost(): Promise<typeof import('./workspace-host')> {
    const build = await Bun.build({
        entrypoints: [fileURLToPath(new URL('./workspace-host.tsx', import.meta.url))], target: 'bun',
        plugins: [{ name: 'fixture-react', setup(builder) {
            builder.onResolve({ filter: /@tanstack\/react-query$/ }, () => ({
                path: fileURLToPath(import.meta.resolve('../../chrona-module-web/node_modules/@tanstack/react-query/build/modern/index.js')),
            }));
            builder.onResolve({ filter: /^(react|react-dom)(\/|$)/ }, ({ path }) => ({
                path: fileURLToPath(import.meta.resolve(path)), external: true,
            }));
        } }],
    });
    return import(`data:text/javascript;base64,${Buffer.from(await build.outputs[0]!.arrayBuffer()).toString('base64')}`);
}
