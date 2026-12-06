import { spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function postgresBin() {
  if (process.env.WORLDDREAM_TEST_PG_BIN) return process.env.WORLDDREAM_TEST_PG_BIN;
  for (const candidate of [
    '/opt/homebrew/opt/postgresql@17/bin',
    '/usr/local/opt/postgresql@17/bin',
  ]) {
    if (existsSync(join(candidate, 'initdb'))) return candidate;
  }
  const configured = spawnSync('pg_config', ['--bindir'], { encoding: 'utf8' });
  if (configured.status === 0 && configured.stdout.trim()) return configured.stdout.trim();
  throw new Error('PostgreSQL test binaries not found; set WORLDDREAM_TEST_PG_BIN');
}

const PG_BIN = postgresBin();

function run(command, args, options = {}) {
  const result = spawnSync(join(PG_BIN, command), args, {
    encoding: 'utf8',
    ...options,
  });
  if (result.status !== 0) {
    throw new Error(`${command} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout;
}

async function unusedPort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

export async function startTemporaryPostgres(name = 'worlddream-account-test') {
  const root = mkdtempSync(join(tmpdir(), `${name}-`));
  const data = join(root, 'data');
  const log = join(root, 'postgres.log');
  const port = await unusedPort();
  run('initdb', ['-D', data, '-A', 'trust', '--no-locale', '--encoding=UTF8']);
  run('pg_ctl', [
    '-D', data,
    '-l', log,
    '-o', `-F -p ${port} -h 127.0.0.1 -c unix_socket_directories=`,
    '-w', 'start',
  ]);
  run('createdb', ['-h', '127.0.0.1', '-p', String(port), 'worlddream_test']);

  let stopped = false;
  return {
    connectionString: `postgresql://127.0.0.1:${port}/worlddream_test`,
    log,
    stop() {
      if (stopped) return;
      stopped = true;
      try {
        run('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop']);
      } catch (error) {
        error.message += `\n${readFileSync(log, 'utf8')}`;
        throw error;
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  };
}
