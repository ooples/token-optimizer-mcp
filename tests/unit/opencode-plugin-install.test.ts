import { describe, expect, it } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

import {
  installClientHooks,
  specFor,
} from '../../src/scripts/install-client-hooks.mjs';

/**
 * OpenCode executes nothing from `.opencode/hooks`: the hooks are invoked by the
 * plugin it loads from `.opencode/plugins`, and the routing policy that makes
 * those hooks worth having is only read from the file named by the config's
 * `instructions` entry. Installing the hooks alone therefore reported success
 * while shipping a directory of dead files -- observed on a real install, where
 * enforcement stayed silent until both files were copied by hand, exactly as the
 * installation guide still describes.
 *
 * These tests pin the three things that made that invisible:
 *   1. the plugin and the guidance file are part of what the installer writes;
 *   2. re-running says so and writes nothing twice;
 *   3. `--check` FAILS when either is missing, because "hooks already current"
 *      was the message that hid the broken install.
 */

const SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'src',
  'scripts',
  'install-client-hooks.mjs'
);

const layoutSandbox = () => {
  const root = mkdtempSync(join(tmpdir(), 'to-opencode-'));
  return { root, hooks: join(root, '.opencode', 'hooks', 'token-optimizer') };
};

describe('opencode install includes the plugin that runs the hooks', () => {
  it('writes the plugin beside the client layout, not inside the hooks directory', () => {
    const { root, hooks } = layoutSandbox();
    try {
      const result = installClientHooks({ client: 'opencode', destination: hooks });
      expect(result.plugin).toBe(join(root, '.opencode', 'plugins', 'token-optimizer.js'));
      expect(existsSync(result.plugin)).toBe(true);
      expect(readFileSync(result.plugin, 'utf8')).toContain('TokenOptimizerPlugin');
      expect(existsSync(join(hooks, 'pre-tool.mjs'))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('writes the guidance file the client config loads, at the project root', () => {
    const { root, hooks } = layoutSandbox();
    try {
      const result = installClientHooks({ client: 'opencode', destination: hooks });
      expect(result.guidance).toBe(join(root, 'AGENTS.md'));
      expect(existsSync(result.guidance)).toBe(true);
      expect(readFileSync(result.guidance, 'utf8')).toContain('token-optimizer');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps a project AGENTS.md that was written by hand', () => {
    const { root, hooks } = layoutSandbox();
    const own = join(root, 'AGENTS.md');
    try {
      mkdirSync(join(root, '.opencode'), { recursive: true });
      writeFileSync(own, '# Build rules\n\nRun `npm run check` before committing.\n');

      const result = installClientHooks({ client: 'opencode', destination: hooks });
      const after = readFileSync(own, 'utf8');
      expect(result.guidanceRefused).toEqual([]);
      expect(after).toContain('Run `npm run check` before committing.');
      expect(after).toContain('token-optimizer');
      expect(after.indexOf('# Build rules')).toBeLessThan(after.indexOf('token-optimizer'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('updates its own block instead of stacking a second one', () => {
    const { root, hooks } = layoutSandbox();
    const own = join(root, 'AGENTS.md');
    try {
      installClientHooks({ client: 'opencode', destination: hooks });
      const once = readFileSync(own, 'utf8');
      writeFileSync(own, once.replace('This project provides', 'This repo provides'));
      installClientHooks({ client: 'opencode', destination: hooks });
      const twice = readFileSync(own, 'utf8');
      const begins = twice.split('>>> token-optimizer managed guidance >>>').length - 1;
      expect(begins).toBe(1);
      expect(twice).toContain('This project provides');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('is idempotent: a second install has nothing to write', () => {
    const { root, hooks } = layoutSandbox();
    try {
      installClientHooks({ client: 'opencode', destination: hooks });
      const again = installClientHooks({ client: 'opencode', destination: hooks });
      expect(again.pending).toEqual([]);
      expect(again.written).toEqual([]);
      expect(again.pluginPending).toBe(false);
      expect(again.guidancePending).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('resolves the plugin from the registry rather than a path copied into the installer', () => {
    const spec = specFor('opencode', { cwd: process.cwd() });
    expect(spec.plugin?.source).toContain(
      join('src', 'integrations', 'opencode')
    );
    expect(spec.plugin?.dir).toBe(
      join('.opencode', 'plugins', 'token-optimizer.js')
    );
  });
});

describe('the check and the CLI refuse to call a dead install current', () => {
  it('--check fails while only the plugin is missing', () => {
    const { root, hooks } = layoutSandbox();
    try {
      // hooks present and byte-current, plugin absent: the exact broken state
      installClientHooks({ client: 'opencode', destination: hooks });
      rmSync(join(root, '.opencode', 'plugins', 'token-optimizer.js'), { force: true });

      const check = spawnSync(
        process.execPath,
        [SCRIPT, '--client', 'opencode', '--dest', hooks, '--check'],
        { encoding: 'utf8' }
      );
      expect(check.status).toBe(1);
      // their suite pins stderr to '' for installs, so the note belongs on stdout
      expect(check.stderr).toBe('');
      expect(check.stdout).toContain('plugin MISSING');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('a destination that is not the client layout writes nothing outside it', () => {
    const bare = mkdtempSync(join(tmpdir(), 'to-notlayout-'));
    try {
      const result = installClientHooks({ client: 'opencode', destination: bare });
      expect(result.plugin).toBeNull();
      expect(result.guidance).toBeNull();
      expect(result.extrasSkipped).toBe(true);
      expect(existsSync(join(bare, 'plugins', 'token-optimizer.js'))).toBe(false);
      expect(existsSync(join(bare, 'AGENTS.md'))).toBe(false);
      expect(existsSync(join(bare, '..', 'AGENTS.md'))).toBe(false);
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  });

  it('a hooks directory under .opencode/hooks with another name is not the layout', () => {
    const root = mkdtempSync(join(tmpdir(), 'to-custom-'));
    try {
      const custom = join(root, '.opencode', 'hooks', 'custom');
      const result = installClientHooks({ client: 'opencode', destination: custom });
      expect(result.extrasSkipped).toBe(true);
      expect(existsSync(join(root, 'AGENTS.md'))).toBe(false);
      expect(existsSync(join(root, '.opencode', 'plugins', 'token-optimizer.js'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses a block with a repeated end marker', () => {
    const { root, hooks } = layoutSandbox();
    const own = join(root, 'AGENTS.md');
    try {
      const text =
        '# Rules\n<!-- >>> token-optimizer managed guidance >>> -->\nold\n' +
        '<!-- <<< token-optimizer managed guidance <<< -->\nmine\n' +
        '<!-- <<< token-optimizer managed guidance <<< -->\n';
      writeFileSync(own, text);
      const result = installClientHooks({ client: 'opencode', destination: hooks });
      expect(result.guidanceRefused).toEqual([own]);
      expect(readFileSync(own, 'utf8')).toBe(text);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('is idempotent when project instructions follow the managed block', () => {
    const { root, hooks } = layoutSandbox();
    const own = join(root, 'AGENTS.md');
    try {
      installClientHooks({ client: 'opencode', destination: hooks });
      writeFileSync(own, `${readFileSync(own, 'utf8')}\n# After\n\nkeep me\n`);
      const before = readFileSync(own, 'utf8');
      const again = installClientHooks({ client: 'opencode', destination: hooks });
      expect(again.guidancePending).toBe(false);
      expect(readFileSync(own, 'utf8')).toBe(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('never replaces a guidance file it cannot read', () => {
    const { root, hooks } = layoutSandbox();
    // A directory exists at the path but cannot be read as a file.
    const own = join(root, 'AGENTS.md');
    try {
      mkdirSync(own, { recursive: true });
      writeFileSync(join(own, 'keep.txt'), 'mine');
      const result = installClientHooks({ client: 'opencode', destination: hooks });
      expect(result.guidanceRefused).toEqual([own]);
      expect(readFileSync(join(own, 'keep.txt'), 'utf8')).toBe('mine');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('--check and install both report a refused guidance file, and --check fails', () => {
    const { root, hooks } = layoutSandbox();
    const own = join(root, 'AGENTS.md');
    try {
      installClientHooks({ client: 'opencode', destination: hooks });
      writeFileSync(
        own,
        '# Rules\n<!-- >>> token-optimizer managed guidance >>> -->\nno end\n'
      );
      const check = spawnSync(
        process.execPath,
        [SCRIPT, '--client', 'opencode', '--dest', hooks, '--check'],
        { encoding: 'utf8' }
      );
      expect(check.status).toBe(1);
      expect(check.stdout).toContain('guidance NOT changed');
      const install = spawnSync(
        process.execPath,
        [SCRIPT, '--client', 'opencode', '--dest', hooks],
        { encoding: 'utf8' }
      );
      expect(install.stdout).toContain('guidance NOT changed');
      expect(install.stdout).not.toContain(`  guidance: ${own}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
