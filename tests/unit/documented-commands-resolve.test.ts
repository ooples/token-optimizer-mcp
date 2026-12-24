import { describe, expect, it } from '@jest/globals';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

/**
 * `npx <name>` runs the npm PACKAGE of that name. Our commands live inside
 * @ooples/token-optimizer-mcp, so `npx token-optimizer-doctor` is a 404 on any
 * machine without the package installed globally -- every plugin install. The
 * form that works everywhere is `npx -y @ooples/token-optimizer-mcp doctor`.
 */
const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as {
  name: string;
  bin: Record<string, string>;
};
const files = execFileSync('git', ['ls-files', 'README.md', 'docs', 'src'], {
  encoding: 'utf8',
})
  .split('\n')
  .filter((f) => /\.(md|mjs|cjs|ts|toml|json)$/.test(f))
  .filter((f) => !/CHANGELOG/.test(f));

describe('commands we tell people to run', () => {
  it('are not npm packages that do not exist', () => {
    const bare = files.flatMap((file) =>
      (
        readFileSync(file, 'utf8').match(
          /\bnpx (?:(?:-y|--yes) )?token-optimizer-[\w-]+/g
        ) ?? []
      ).map((text) => `${file}: ${text}`)
    );
    expect(bare).toEqual([]);
  });

  it('are commands the package dispatches, for every one documented', () => {
    const used = new Set(
      files.flatMap((file) =>
        [
          ...readFileSync(file, 'utf8').matchAll(
            /\bnpx -y @ooples\/token-optimizer-mcp(?:@latest)? ([a-z][\w-]+)/g
          ),
        ].map(([, name]) => name)
      )
    );
    expect([...used]).toEqual(
      expect.arrayContaining(['doctor', 'install', 'install-client'])
    );
    for (const name of used)
      expect(pkg.bin).toHaveProperty(`token-optimizer-${name}`);
  });

  it.each([['install-client'], ['token-optimizer-install-client']])(
    '`%s` reaches the installer, not the MCP server',
    (name) => {
      const run = spawnSync(
        process.execPath,
        ['dist/server/index.js', name, '--client', 'no-such-client'],
        { encoding: 'utf8', input: '', timeout: 60_000 }
      );
      expect(run.stdout + run.stderr).toMatch(
        /unknown client "no-such-client"/
      );
      expect(run.status).not.toBe(0);
    },
    60_000
  );
});
