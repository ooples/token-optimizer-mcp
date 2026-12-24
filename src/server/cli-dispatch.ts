import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const SUBCOMMAND_SCRIPTS: Record<string, string> = {
  install: '../../src/scripts/install-cli.mjs',
  'install-client': '../../src/scripts/install-client-hooks.mjs',
  uninstall: '../../src/scripts/uninstall.mjs',
  doctor: '../../src/scripts/doctor.mjs',
  storage: '../../src/scripts/storage.mjs',
  diagnostics: '../../src/scripts/export-diagnostics.mjs',
  run: '../../src/scripts/run-client.mjs',
  route: '../../src/scripts/route-client.mjs',
  savings: '../savings/cli.js',
  learn: '../learn/cli.js',
  update: '../update/cli.js',
  rollout: '../rollout/cli.js',
  inspect: '../inspect/cli.js',
  proxy: '../proxy/cli.js',
};

function writeStdout(text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    process.stdout.write(text, (error) => (error ? reject(error) : resolve()));
  });
}

/** Return false only when the caller should start the stdio MCP server. */
export async function dispatchCli(args: string[]): Promise<boolean> {
  // The published bin name works as the command too: `npx <package>
  // token-optimizer-doctor` hands that name to THIS program, which used to
  // start the MCP server and wait on stdin, so the installer our own client
  // guides named never ran.
  const first = args[0]?.replace(/^token-optimizer-/, '');
  if (first === '--version' || first === '-v') {
    const pkg = JSON.parse(
      await readFile(new URL('../../package.json', import.meta.url), 'utf8')
    ) as { version?: string };
    await writeStdout(`${pkg.version ?? 'unknown'}\n`);
    return true;
  }
  if (
    first === '--help' ||
    first === '-h' ||
    first === 'help' ||
    ((first === 'install' ||
      first === 'install-client' ||
      first === 'uninstall') &&
      args.slice(1).some((arg) => arg === '--help' || arg === '-h'))
  ) {
    await writeStdout(
      [
        '@ooples/token-optimizer-mcp — MCP Server & CLI Dispatcher',
        '',
        'Usage:',
        '  token-optimizer-mcp                     Start stdio MCP server (default)',
        '  token-optimizer-mcp --version | -v      Print package version',
        '  token-optimizer-mcp --help | -h         Show this help message',
        '  token-optimizer-mcp <command> [args...]',
        `Commands: ${Object.keys(SUBCOMMAND_SCRIPTS).join(', ')}`,
        '',
      ].join('\n')
    );
    return true;
  }
  if (!first || !Object.hasOwn(SUBCOMMAND_SCRIPTS, first)) return false;

  const script = fileURLToPath(
    new URL(SUBCOMMAND_SCRIPTS[first], import.meta.url)
  );
  process.exitCode = await new Promise<number>((resolve) => {
    const child = spawn(process.execPath, [script, ...args.slice(1)], {
      windowsHide: true,
      stdio: 'inherit',
      env: process.env,
    });
    const interrupt = () => {
      child.kill('SIGINT');
    };
    const terminate = () => {
      child.kill('SIGTERM');
    };
    const cleanup = () => {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', terminate);
    };
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', terminate);
    child.once('error', (error) => {
      cleanup();
      process.stderr.write(`[token-optimizer] ${error.message}\n`);
      resolve(1);
    });
    child.once('exit', (code, signal) => {
      cleanup();
      if (signal) {
        // Preserve signal termination for supervisors, after removing our forwarders.
        process.kill(process.pid, signal);
      }
      resolve(
        code ?? (signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 1)
      );
    });
  });
  return true;
}
