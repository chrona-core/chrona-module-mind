import { matchesUse, moduleManifestSchema } from "../Chrona/packages/contracts/src/steward/index";
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { selectMindTools } from './core-capabilities';

const authorTools = ['template', 'source', 'export', 'import', 'validate', 'read', 'write', 'list', 'stage', 'receipt'];
const directory = {
  modules: [{ id: 'author-id', name: 'author', status: 'active', activeHash: 'active-version' }],
  tools: [],
};

test('development binds Author tools by module ID even when the user catalog omits them', () => {
  const selected = selectMindTools(directory, 'mind-id', 'development');
  for (const tool of authorTools) expect(selected).toContainEqual({ moduleId: 'author-id', tool });
  expect(selected).toContainEqual({ moduleId: 'mind-id', tool: 'artifact', direct: true });
  expect(selected).not.toContain('modules.admit');
  expect(selected).not.toContainEqual({ moduleId: 'author-id', tool: 'submit-admitted' });
  const manifest = JSON.parse(readFileSync(new URL('./module.json', import.meta.url), 'utf8'));
  for (const tool of [...authorTools, 'submit-admitted']) expect(matchesUse(manifest.uses, "author", tool)).toBe(true);
});

test('understanding and pursuit do not acquire Author development tools', () => {
  for (const mode of ['understand', 'pursuit'] as const) {
    expect(selectMindTools(directory, 'mind-id', mode).some(target =>
      typeof target !== 'string' && target.moduleId === 'author-id')).toBe(false);
  }
});

test("complete Mind release manifest is accepted by the kernel", async () => {
 const manifest = await Bun.file(new URL("./module.json", import.meta.url)).json();
 expect(moduleManifestSchema.safeParse(manifest).success).toBe(true);
});

test("interface dependencies have no arbitrary count limit", async () => {
 const manifest = await Bun.file(new URL("./module.json", import.meta.url)).json();
 manifest.uses = Array.from({ length: 200 }, (_, i) => `application${i}.read`);
 expect(moduleManifestSchema.safeParse(manifest).success).toBe(true);
 manifest.uses.push("not a valid interface");
 expect(moduleManifestSchema.safeParse(manifest).success).toBe(false);
});
