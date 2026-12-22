// Lets Node run the source directly: resolves the @/ alias and extensionless imports.
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';

const SRC = new URL('../src/', import.meta.url);

registerHooks({
  resolve(specifier, context, nextResolve) {
    const isAlias = specifier.startsWith('@/');
    if (isAlias || specifier.startsWith('.')) {
      const url = isAlias
        ? new URL(specifier.slice(2), SRC)
        : new URL(specifier, context.parentURL);
      const source = `${url.href}.ts`;
      if (existsSync(fileURLToPath(source))) return nextResolve(source, context);
    }
    return nextResolve(specifier, context);
  },
});
