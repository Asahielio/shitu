import { mkdir, readdir, readFile, writeFile, copyFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';

const root = new URL('../', import.meta.url);
const src = new URL('src/', root);
const out = new URL('app/', root);
await mkdir(out, { recursive: true });
for (const file of await readdir(src)) {
  const input = new URL(file, src);
  if (file.endsWith('.ts')) {
    const source = stripTypeScriptTypes(await readFile(input, 'utf8'));
    await writeFile(new URL(file.replace(/\.ts$/, '.js'), out), source);
  } else {
    await copyFile(input, new URL(file, out));
  }
}
