// Test support: throw-away directories and git repositories isolated from the user's git configuration, SSH keys and SSH
// agent, and a runner for the run step of an action.yml as GitHub Actions runs it (bash, $GITHUB_ACTION_PATH,
// $GITHUB_OUTPUT, $RUNNER_TEMP).
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('../', import.meta.url));

/** @param {string} name */
export function actionDir(name) {
  return join(ROOT, 'actions', name);
}

/**
 * A temp directory with a HOME of its own, and an environment built from scratch: no global or system git config, no
 * SSH_AUTH_SOCK, no GITHUB_* or RUNNER_* variables of the process running the tests.
 */
export function sandbox() {
  const root = mkdtempSync(join(tmpdir(), 'graspea-actions-'));
  const home = join(root, 'home');
  mkdirSync(home);
  /** @type {Record<string, string>} */
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: home,
    TMPDIR: root,
    LC_ALL: 'C',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
  };
  return { root, env, dispose: () => rmSync(root, { recursive: true, force: true }) };
}

/** @typedef {ReturnType<typeof sandbox>} Sandbox */

const GIT_CONFIG = [
  '-c', 'gpg.format=ssh',
  '-c', 'gpg.ssh.program=ssh-keygen',
  '-c', 'commit.gpgsign=false',
  '-c', 'tag.gpgsign=false',
  '-c', 'user.name=Alice',
  '-c', 'user.email=alice@example.com',
];

/** A new repository with branch main in the sandbox; `git` runs in it and returns stdout. @param {Sandbox} box @param {string} name */
export function repository(box, name = 'repo') {
  const dir = join(box.root, name);
  mkdirSync(dir);
  const git = (/** @type {string[]} */ ...args) =>
    execFileSync('git', [...GIT_CONFIG, ...args], { cwd: dir, env: box.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q', '-b', 'main');
  /** Commits `files` (path -> content) on the current branch. @param {Record<string, string>} files @param {string} message */
  const commit = (files, message) => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(join(dir, path, '..'), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
    git('add', '--all');
    git('commit', '-q', '--allow-empty', '-m', message);
  };
  /** An annotated tag signed with the private key file `key`, tagged as `email`. @param {string} tag @param {{ path: string }} key */
  const signedTag = (tag, key, email = 'alice@example.com') =>
    git('-c', `user.email=${email}`, '-c', `user.signingkey=${key.path}`, 'tag', '-s', tag, '-m', `release ${tag}`);
  return { dir, git, commit, signedTag };
}

/** A new ed25519 key without passphrase in the sandbox. @param {Sandbox} box @param {string} name */
export function sshKey(box, name) {
  const path = join(box.root, `${name}-key`);
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', name, '-f', path], { env: box.env, stdio: ['ignore', 'pipe', 'pipe'] });
  return { path, publicKey: readFileSync(`${path}.pub`, 'utf8').trim() };
}

/** The value of every run: key of a workflow or action file, inline or the block scalar under it. @param {string} yml */
export function runBlocks(yml) {
  const lines = yml.split(/\r?\n/);
  /** @type {string[]} */
  const blocks = [];
  lines.forEach((line, i) => {
    const m = /^(\s*)(- )?run:(.*)$/.exec(line);
    if (!m) return;
    const value = m[3].trim();
    if (!/^[|>]/.test(value)) {
      blocks.push(value);
      return;
    }
    const indent = m[1].length + (m[2] ? 2 : 0);
    const body = [];
    for (let j = i + 1; j < lines.length && (lines[j].trim() === '' || lines[j].search(/\S/) > indent); j++) body.push(lines[j]);
    blocks.push(body.join('\n'));
  });
  return blocks;
}

/** name=value and name<<DELIMITER lines of a $GITHUB_OUTPUT file. @param {string} text */
export function parseOutputs(text) {
  /** @type {Record<string, string>} */
  const outputs = {};
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const heredoc = /^([^=<]+)<<(.+)$/.exec(lines[i]);
    if (heredoc) {
      const end = lines.indexOf(heredoc[2], i + 1);
      outputs[heredoc[1]] = lines.slice(i + 1, end).join('\n');
      i = end;
    } else if (lines[i].includes('=')) {
      outputs[lines[i].slice(0, lines[i].indexOf('='))] = lines[i].slice(lines[i].indexOf('=') + 1);
    }
  }
  return outputs;
}

/**
 * Runs the single run step of actions/<name>/action.yml with bash in `cwd`, `env` standing for the step's env: block.
 * @param {string} name @param {Sandbox} box @param {{ cwd: string, env: Record<string, string> }} step
 */
export function runAction(name, box, { cwd, env }) {
  const dir = actionDir(name);
  const blocks = runBlocks(readFileSync(join(dir, 'action.yml'), 'utf8'));
  if (blocks.length !== 1) throw new Error(`actions/${name}/action.yml has ${blocks.length} run steps; expected 1.`);
  const outputFile = join(box.root, `github-output-${randomUUID()}`);
  writeFileSync(outputFile, '');
  const r = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', blocks[0]], {
    cwd,
    env: { ...box.env, GITHUB_ACTION_PATH: dir, GITHUB_OUTPUT: outputFile, RUNNER_TEMP: box.root, ...env },
    encoding: 'utf8',
  });
  if (r.error) throw r.error;
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, outputs: parseOutputs(readFileSync(outputFile, 'utf8')) };
}
