import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SEMVER, changelogSection, parseVersion } from '../actions/release-check/release-check.mjs';
import { runAction, sandbox } from './support.mjs';

// A four-part grammar: MAJOR.MINOR.PATCH.REVISION with REVISION >= 1 and an optional -preview.N with N >= 1.
const FOUR_PART = '(0|[1-9][0-9]*)[.](0|[1-9][0-9]*)[.](0|[1-9][0-9]*)[.]([1-9][0-9]*)(-preview[.][1-9][0-9]*)?';

const CHANGELOG = [
  '# Changelog',
  '',
  '## [Unreleased]',
  '',
  '## [1.1.0] - 2026-12-01',
  '',
  '### Added',
  '',
  '- Second feature.',
  '',
  '## [1.1.0-rc.1] - 2026-11-20',
  '',
  '- Release candidate.',
  '',
  '## [1.0.0] - 2026-11-01',
  '',
  '- First release.',
  '',
  '[1.1.0]: https://example.com/compare/v1.0.0...v1.1.0',
  '[1.0.0]: https://example.com/releases/tag/v1.0.0',
  '',
].join('\n');

describe('release-check: version', () => {
  // source: semver.org 2.0.0 (numeric identifiers without leading zeros; prerelease identifiers are alphanumerics and
  // hyphens); build metadata is not part of a release tag here
  for (const [tag, version, prerelease] of [
    ['v1.2.3', '1.2.3', false],
    ['v0.0.0', '0.0.0', false],
    ['v10.20.30', '10.20.30', false],
    ['v1.0.0-rc.1', '1.0.0-rc.1', true],
    ['v1.0.0-alpha-1', '1.0.0-alpha-1', true],
    ['v1.0.0-0.3.7', '1.0.0-0.3.7', true],
    ['v1.0.0-x.7.z.92', '1.0.0-x.7.z.92', true],
  ]) {
    it(`accepts ${tag} with the default pattern`, () => {
      assert.deepEqual(parseVersion(String(tag)), { version, prerelease });
    });
  }

  for (const tag of ['v1.2', 'v1.2.3.4', 'v01.2.3', 'v1.02.3', 'v1.2.03', 'v1.2.3-', 'v1.2.3-01', 'v1.2.3-rc..1', 'v1.2.3+build.1', 'v1.2.3 ', 'v', 'vv1.2.3']) {
    it(`rejects ${JSON.stringify(tag)} with the default pattern`, () => {
      assert.throws(() => parseVersion(tag), /does not match the version pattern/);
    });
  }

  it('requires the leading v', () => {
    assert.throws(() => parseVersion('1.2.3'), /does not start with "v"/);
    assert.throws(() => parseVersion('V1.2.3'), /does not start with "v"/);
    assert.throws(() => parseVersion(''), /does not start with "v"/);
  });

  it('takes a four-part grammar', () => {
    assert.deepEqual(parseVersion('v1.1.1.1-preview.1', FOUR_PART), { version: '1.1.1.1-preview.1', prerelease: true });
    assert.deepEqual(parseVersion('v1.12.0.3', FOUR_PART), { version: '1.12.0.3', prerelease: false });
    for (const tag of ['v0.5.1', 'v0.5.1.0', 'v0.5.1.1-beta.1', 'v0.5.1.1-preview.0', 'v0.5.01.1']) {
      assert.throws(() => parseVersion(tag, FOUR_PART), /does not match/, tag);
    }
  });

  it('matches the pattern against the whole version', () => {
    assert.throws(() => parseVersion('v12', '1'), /does not match/);
    assert.throws(() => parseVersion('v21', '1'), /does not match/);
    // A top-level alternation would escape plain anchors: ^(?:1)|(2)$.
    assert.throws(() => parseVersion('v1x', '1)|(2'), /does not match/);
    assert.throws(() => parseVersion('vx2', '1)|(2'), /does not match/);
  });

  it('rejects an empty or invalid pattern', () => {
    assert.throws(() => parseVersion('v1.2.3', ''), /pattern is empty/);
    assert.throws(() => parseVersion('v1.2.3', '('), /not a valid regular expression/);
  });

  it('counts a hyphen as prerelease only before build metadata', () => {
    assert.equal(parseVersion('v1.2.3+build-1', '.*').prerelease, false);
    assert.equal(parseVersion('v1.2.3-rc.1+build', '.*').prerelease, true);
  });
});

describe('release-check: CHANGELOG.md', () => {
  it('extracts the body of the entry up to the next entry', () => {
    assert.equal(changelogSection(CHANGELOG, '1.1.0'), '### Added\n\n- Second feature.');
    assert.equal(changelogSection(CHANGELOG, '1.1.0-rc.1'), '- Release candidate.');
  });

  it('stops at the link reference definitions', () => {
    assert.equal(changelogSection(CHANGELOG, '1.0.0'), '- First release.');
  });

  /** `entry` as the body of 1.1.0, before an older entry and the links at the end of the file. @param {string} entry */
  const middle = (entry) =>
    `## [1.1.0] - 2026-12-01\n\n${entry}\n\n## [1.0.0] - 2026-11-01\n\n- First release.\n\n[1.1.0]: https://example.com/compare/v1.0.0...v1.1.0\n[1.0.0]: https://example.com/releases/tag/v1.0.0\n`;
  /** `entry` as the body of the last entry 1.0.0, before the links at the end of the file. @param {string} entry */
  const last = (entry) => `## [1.0.0] - 2026-11-01\n\n${entry}\n\n[1.0.0]: https://example.com/releases/tag/v1.0.0\n`;

  for (const [name, entry] of [
    ['a link reference definition inside the entry', '- First point, see [docs].\n\n[docs]: https://example.com/docs\n\n- Second point.'],
    ['a "## " line in a fenced code block', '- Example:\n\n```markdown\n## Heading in a sample\n```\n\n- After the sample.'],
    ['a "## " line in a tilde fence', '~~~\n## Not a heading\n~~~\n\n- After the sample.'],
    ['a longer fence around a shorter one', '````markdown\n```\n## Inside\n```\n## Still inside\n````\n\n- After the sample.'],
    ['fence lines that do not close the fence', '```\n~~~\n```js\n## Inside\n  ```  \n\n- After the sample.'],
  ]) {
    it(`keeps ${name}`, () => {
      assert.equal(changelogSection(middle(entry), '1.1.0'), entry);
      assert.equal(changelogSection(last(entry), '1.0.0'), entry);
    });
  }

  it('keeps the link reference definitions at the end of an entry before the next entry', () => {
    const entry = '- See [the guide].\n\n[the guide]: https://example.com/guide';
    assert.equal(changelogSection(middle(entry), '1.1.0'), entry);
  });

  it('takes a backtick line with a backtick in its info string as no fence', () => {
    assert.equal(changelogSection(middle('```not`a fence'), '1.1.0'), '```not`a fence');
  });

  it('fails on a fenced code block that is not closed', () => {
    assert.throws(() => changelogSection(middle('```\n## Inside'), '1.1.0'), /entry for 1\.1\.0 opens a fenced code block with ``` that is not closed/);
    assert.throws(() => changelogSection(last('~~~~\n~~~'), '1.0.0'), /entry for 1\.0\.0 opens a fenced code block with ~~~~ that is not closed/);
  });

  it('reads CRLF files', () => {
    assert.equal(changelogSection(CHANGELOG.replaceAll('\n', '\r\n'), '1.1.0'), '### Added\n\n- Second feature.');
  });

  it('fails without an entry for the version', () => {
    assert.throws(() => changelogSection(CHANGELOG, '2.0.0'), /CHANGELOG\.md has no "## \[2\.0\.0\] - YYYY-MM-DD" entry/);
    assert.throws(() => changelogSection(CHANGELOG, '1.1'), /has no "## \[1\.1\] - YYYY-MM-DD" entry/);
  });

  for (const heading of ['## [1.0.0]', '## [1.0.0] 2026-11-01', '## [1.0.0] - 2026-02-30', '## [1.0.0] - 26-11-01', '## [1.0.0] - 2026-11-01 (yanked)', '## [1.0.0]- 2026-11-01']) {
    it(`rejects the heading ${JSON.stringify(heading)}`, () => {
      assert.throws(() => changelogSection(`${heading}\n\n- First release.\n`, '1.0.0'), /must read "## \[1\.0\.0\] - YYYY-MM-DD"/);
    });
  }

  it('accepts trailing spaces after the date', () => {
    assert.equal(changelogSection('## [1.0.0] - 2026-11-01  \n\n- First release.\n', '1.0.0'), '- First release.');
  });

  it('fails on two entries for one version', () => {
    assert.throws(() => changelogSection(`${CHANGELOG}\n## [1.0.0] - 2026-11-02\n\n- Again.\n`, '1.0.0'), /2 "## \[1\.0\.0\]" entries/);
  });

  it('fails on an empty entry', () => {
    assert.throws(() => changelogSection('## [1.0.0] - 2026-11-01\n\n## [0.9.0] - 2026-10-01\n\n- Earlier.\n', '1.0.0'), /entry for 1\.0\.0 is empty/);
  });
});

describe('release-check: action', () => {
  const box = sandbox();
  after(() => box.dispose());

  /** A working directory with `changelog` as CHANGELOG.md, or none. @param {string | undefined} changelog */
  const workdir = (changelog) => {
    const dir = mkdtempSync(join(box.root, 'work-'));
    if (changelog !== undefined) writeFileSync(join(dir, 'CHANGELOG.md'), changelog);
    return dir;
  };
  /** The step env with the action's default pattern, as the runner fills it. @param {string} tag @param {string} [pattern] */
  const check = (tag, pattern = SEMVER, cwd = workdir(CHANGELOG)) =>
    runAction('release-check', box, { cwd, env: { TAG: tag, VERSION_PATTERN: pattern } });

  it('writes version, prerelease and the notes file', () => {
    const result = check('v1.1.0');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(Object.keys(result.outputs), ['version', 'prerelease', 'notes-file']);
    assert.equal(result.outputs.version, '1.1.0');
    assert.equal(result.outputs.prerelease, 'false');
    assert.ok(result.outputs['notes-file'].startsWith(`${box.root}/release-notes-`), result.outputs['notes-file']);
    assert.equal(readFileSync(result.outputs['notes-file'], 'utf8'), '### Added\n\n- Second feature.\n');
  });

  it('marks a prerelease', () => {
    const result = check('v1.1.0-rc.1');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.outputs.prerelease, 'true');
    assert.equal(readFileSync(result.outputs['notes-file'], 'utf8'), '- Release candidate.\n');
  });

  it('takes a four-part grammar from the input', () => {
    const result = check('v1.1.1.1-preview.1', FOUR_PART, workdir('## [1.1.1.1-preview.1] - 2026-11-22\n\n- Preview.\n'));
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual([result.outputs.version, result.outputs.prerelease], ['1.1.1.1-preview.1', 'true']);
    assert.equal(check('v1.1.1.1-preview.1').status, 1);
  });

  for (const [name, tag, pattern, changelog, message] of [
    ['a version outside the grammar', 'v1.1', SEMVER, CHANGELOG, /Version "1\.1" of tag v1\.1 does not match/],
    ['a tag without v', '1.1.0', SEMVER, CHANGELOG, /does not start with "v"/],
    ['an empty tag', '', SEMVER, CHANGELOG, /does not start with "v"/],
    ['an empty pattern', 'v1.1.0', '', CHANGELOG, /pattern is empty/],
    ['a missing CHANGELOG entry', 'v2.0.0', SEMVER, CHANGELOG, /no "## \[2\.0\.0\] - YYYY-MM-DD" entry/],
    ['a missing CHANGELOG.md', 'v1.1.0', SEMVER, undefined, /Cannot read CHANGELOG\.md/],
  ]) {
    it(`fails on ${name} and writes no output`, () => {
      const result = check(String(tag), String(pattern), workdir(/** @type {string | undefined} */ (changelog)));
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, /** @type {RegExp} */ (message));
      assert.deepEqual(result.outputs, {});
    });
  }
});
