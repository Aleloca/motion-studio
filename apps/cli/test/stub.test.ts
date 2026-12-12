import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

const cwd = fileURLToPath(new URL('..', import.meta.url));

function run(lang: string) {
  const env = { PATH: process.env['PATH'] ?? '', LANG: lang, LC_ALL: lang };
  return spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts'], { cwd, env, encoding: 'utf8' });
}

test('the CLI stub prints the server message in it and en and exits 1', () => {
  const it = run('it_IT.UTF-8');
  expect(it.status).toBe(1);
  expect(it.stderr + it.stdout).toContain('Motion Studio ora funziona su un server: non si avvia più da qui.');
  expect(it.stderr + it.stdout).toContain('https://github.com/Aleloca/motion-studio#server');
  const en = run('en_US.UTF-8');
  expect(en.status).toBe(1);
  expect(en.stderr + en.stdout).toContain('Motion Studio now runs on a server');
  expect(en.stderr + en.stdout).toContain('https://github.com/Aleloca/motion-studio#server');
});
