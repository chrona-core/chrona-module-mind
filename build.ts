import { buildChronaPage } from '@chrona/web-ui/build-page';

const page = await buildChronaPage({ entry: 'browser-entry.tsx', module: 'mind', css: await Bun.file('mind.css').text() });
await Promise.all([Bun.write('dist/workspace.js', page.javascript), Bun.write('dist/workspace.css', page.css ?? '')]);
