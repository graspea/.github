// Static checks of the action and workflow files: what the runner would interpolate into a script, what a step reads
// from its environment, and how actions are pinned.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SEMVER } from '../actions/release-check/release-check.mjs';
import { ROOT, runBlocks } from './support.mjs';

const actions = readdirSync(join(ROOT, 'actions'))
  .map((name) => join('actions', name, 'action.yml'))
  .filter((path) => existsSync(join(ROOT, path)));
const workflows = readdirSync(join(ROOT, '.github', 'workflows'))
  .filter((name) => name.endsWith('.yml'))
  .map((name) => join('.github', 'workflows', name));
const read = (/** @type {string} */ path) => readFileSync(join(ROOT, path), 'utf8');

// Variables the runner sets for every step.
const RUNNER_VARIABLES = new Set(['GITHUB_ACTION_PATH', 'GITHUB_OUTPUT', 'RUNNER_TEMP']);

describe('action and workflow files', () => {
  it('finds the two actions and the workflows', () => {
    assert.deepEqual(actions.sort(), ['actions/release-check/action.yml', 'actions/verify-release-tag/action.yml']);
    assert.ok(workflows.length > 0);
  });

  // Inputs, outputs and event fields reach a script through env:, never as ${{ }} text inside it.
  for (const path of [...actions, ...workflows]) {
    it(`${path}: no expression inside a run script`, () => {
      const blocks = runBlocks(read(path));
      assert.ok(blocks.length > 0);
      for (const block of blocks) assert.doesNotMatch(block, /\$\{\{/, block);
    });
  }

  for (const path of actions) {
    it(`${path}: composite, bash, and every variable of the script set in env:`, () => {
      const yml = read(path);
      assert.match(yml, /^runs:\n {2}using: composite\n/m);
      const blocks = runBlocks(yml);
      assert.equal(yml.match(/^\s+(?:- )?shell: bash$/gm)?.length, blocks.length);
      const set = new Set([...yml.matchAll(/^\s+([A-Z][A-Z0-9_]*): \$\{\{/gm)].map((m) => m[1]));
      for (const block of blocks) {
        for (const [, name] of block.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)/g)) {
          assert.ok(set.has(name) || RUNNER_VARIABLES.has(name), `${path}: $${name} is not set in env:`);
        }
      }
    });
  }

  for (const path of workflows) {
    it(`${path}: no default token permissions, actions pinned to a full commit SHA`, () => {
      const yml = read(path);
      assert.match(yml, /^permissions: \{\}$/m);
      for (const [, ref] of yml.matchAll(/^\s+(?:- )?uses: (\S+)/gm)) {
        assert.match(ref, /^(?:\.\/|[\w.-]+\/[\w./-]+@[0-9a-f]{40}$)/, `${path}: ${ref}`);
      }
    });
  }

  it('release-check: the input default is the script default, and the outputs map to the step', () => {
    const yml = read('actions/release-check/action.yml');
    assert.equal(/^ {2}version-pattern:\n(?: {4}.*\n)*? {4}default: '([^']*)'$/m.exec(yml)?.[1], SEMVER);
    for (const name of ['version', 'prerelease', 'notes-file']) {
      assert.match(yml, new RegExp(`^ {2}${name}:\\n {4}description: .*\\n {4}value: \\$\\{\\{ steps\\.check\\.outputs\\.${name} \\}\\}$`, 'm'));
    }
    assert.match(yml, /^ {4}- id: check$/m);
  });
});
