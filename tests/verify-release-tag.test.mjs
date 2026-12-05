import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  checkReleaseTag,
  keyFingerprint,
  parseAllowedSigners,
  parseTagName,
  parseTaggerEmail,
  parseVerifyOutput,
} from '../actions/verify-release-tag/verify-release-tag.mjs';
import { repository, runAction, sandbox, sshKey } from './support.mjs';

const KEY = 'AAAAC3NzaC1lZDI1NTE5AAAAIPl5s9IqvPpg9TKXSCQFOdjkY33BUwnxzxqd1WHpQRMu';

describe('verify-release-tag: allowed signers', () => {
  // source: ssh-keygen(1), ALLOWED SIGNERS (principals, optional options, key type, base64 key, optional comment; "#"
  // comments and empty lines are ignored)
  it('reads the key lines and skips comments and blank lines', () => {
    const text = `# header\n\n  # indented comment\nalice@example.com namespaces="git" ssh-ed25519 ${KEY} alice laptop\n`;
    assert.deepEqual(parseAllowedSigners(text), [
      { line: 4, principals: ['alice@example.com'], options: { namespaces: 'git' }, keyType: 'ssh-ed25519', key: KEY },
    ]);
  });

  // source: ssh-keygen(1), ALLOWED SIGNERS (principals and options are comma-separated; option values may be quoted and
  // contain commas)
  it('reads several principals and quoted option values with commas', () => {
    const [entry] = parseAllowedSigners(`a@example.com,b@example.com namespaces="git,file",valid-after="20260101" ssh-ed25519 ${KEY}\n`);
    assert.deepEqual(entry.principals, ['a@example.com', 'b@example.com']);
    assert.deepEqual(entry.options, { namespaces: 'git,file', 'valid-after': '20260101' });
  });

  it('returns no entries for a file with comments only', () => {
    assert.deepEqual(parseAllowedSigners('# only comments\n\n'), []);
  });

  // Every key is limited to the git namespace; one email address per principal, no wildcard patterns, no certificate
  // authorities. Messages name the file the caller configured.
  for (const [line, message] of [
    [`alice@example.com ssh-ed25519 ${KEY}`, /ci\/signers line 1: .*namespaces="git"/],
    [`alice@example.com namespaces="file" ssh-ed25519 ${KEY}`, /ci\/signers line 1: .*namespaces="git"/],
    [`*@example.com namespaces="git" ssh-ed25519 ${KEY}`, /ci\/signers line 1: principal "\*@example\.com"/],
    [`alice namespaces="git" ssh-ed25519 ${KEY}`, /ci\/signers line 1: principal "alice"/],
    [`alice@example.com cert-authority,namespaces="git" ssh-ed25519 ${KEY}`, /ci\/signers line 1: .*cert-authority/],
    ['alice@example.com namespaces="git" ssh-ed25519', /ci\/signers line 1: .*key/],
    [`alice@example.com namespaces="git" not-a-key-type ${KEY}`, /ci\/signers line 1: .*key type/],
  ]) {
    it(`rejects ${JSON.stringify(String(line).replace(KEY, '<key>'))}`, () => {
      assert.throws(() => parseAllowedSigners(String(line), 'ci/signers'), message);
    });
  }
});

describe('verify-release-tag: git output and tag objects', () => {
  // source: git verify-tag --raw with gpg.format=ssh, stderr of a trusted signature
  it('reads the principal and the key of a good signature', () => {
    assert.deepEqual(parseVerifyOutput('Good "git" signature for alice@example.com with ED25519 key SHA256:ze2CxyZ5Dmu4qHt7CTAdFjjpRQCSD2K6WpoU/gFjaoc\n'), {
      principal: 'alice@example.com',
      keyType: 'ED25519',
      fingerprint: 'SHA256:ze2CxyZ5Dmu4qHt7CTAdFjjpRQCSD2K6WpoU/gFjaoc',
    });
  });

  // source: the same, for a valid signature by a key that is not in the file: no "for <principal>"
  it('reads no principal from an untrusted signature', () => {
    assert.equal(parseVerifyOutput('Good "git" signature with ED25519 key SHA256:FjPX\nNo principal matched.\n'), undefined);
    assert.equal(parseVerifyOutput('error: no signature found\n'), undefined);
  });

  // source: git cat-file tag (headers object, type, tag, tagger, then a blank line and the message)
  it('reads the tag name and the tagger from the headers, not from the message', () => {
    const object =
      'object 1111111111111111111111111111111111111111\ntype commit\ntag v1.0.0\ntagger Alice Example <alice@example.com> 1760000000 +0200\n\n' +
      'release\ntag v9.9.9\ntagger Eve <eve@example.com> 1760000000 +0000\n';
    assert.equal(parseTagName(object), 'v1.0.0');
    assert.equal(parseTaggerEmail(object), 'alice@example.com');
    const message = 'object 1111111111111111111111111111111111111111\ntype commit\n\ntag v1\ntagger Eve <eve@example.com> 1760000000 +0000\n';
    assert.equal(parseTagName(message), undefined);
    assert.equal(parseTaggerEmail(message), '');
  });
});

describe('verify-release-tag: decision', () => {
  const signers = parseAllowedSigners(`alice@example.com namespaces="git" ssh-ed25519 ${KEY}\n`);
  const fingerprint = keyFingerprint(KEY);
  const good = {
    tag: 'v1.0.0',
    objectType: 'tag',
    signers,
    verify: { status: 0, output: `Good "git" signature for alice@example.com with ED25519 key ${fingerprint}\n` },
    taggerEmail: 'alice@example.com',
    onBranch: true,
    tagName: 'v1.0.0',
    branchSigners: signers,
    branchRef: 'origin/main',
  };

  it('accepts a signed annotated tag by a listed maintainer on the default branch', () => {
    assert.deepEqual(checkReleaseTag(good), { principal: 'alice@example.com', fingerprint });
  });

  it('rejects a lightweight tag before anything else', () => {
    assert.throws(() => checkReleaseTag({ ...good, objectType: 'commit', verify: { status: 1, output: '' } }), /v1\.0\.0 is a lightweight tag/);
  });

  it('fails with a clear message when no maintainer key is listed', () => {
    assert.throws(() => checkReleaseTag({ ...good, signers: [] }), /\.github\/allowed_signers of the tagged commit lists no maintainer key/);
  });

  it('rejects a signature that git does not verify, quoting the git output', () => {
    assert.throws(
      () => checkReleaseTag({ ...good, verify: { status: 1, output: 'Good "git" signature with ED25519 key SHA256:x\nNo principal matched.\n' } }),
      /signature of v1\.0\.0 does not verify against \.github\/allowed_signers[\s\S]*No principal matched\./,
    );
  });

  // Exit status 0 alone is not enough: the principal must be printed and listed.
  it('rejects exit status 0 without a listed principal', () => {
    assert.throws(() => checkReleaseTag({ ...good, verify: { status: 0, output: '' } }), /does not verify/);
    assert.throws(
      () => checkReleaseTag({ ...good, verify: { status: 0, output: 'Good "git" signature for eve@example.com with ED25519 key SHA256:e\n' } }),
      /eve@example\.com is not listed/,
    );
  });

  it('rejects a tagger who is not the signer, comparing emails case-insensitively', () => {
    assert.throws(() => checkReleaseTag({ ...good, taggerEmail: 'bob@example.com' }), /tagger bob@example\.com is not the signer alice@example\.com/);
    assert.equal(checkReleaseTag({ ...good, taggerEmail: 'Alice@Example.com' }).principal, 'alice@example.com');
  });

  it('rejects a commit that is not on the default branch', () => {
    assert.throws(() => checkReleaseTag({ ...good, onBranch: false }), /not reachable from origin\/main/);
  });

  it('lists every problem at once', () => {
    assert.throws(
      () => checkReleaseTag({ ...good, taggerEmail: 'bob@example.com', onBranch: false }),
      (/** @type {Error} */ error) => /tagger bob@example\.com/.test(error.message) && /origin\/main/.test(error.message),
    );
  });
});

// The action's run step against throw-away repositories, signed with throw-away keys through git and ssh-keygen.
describe('verify-release-tag: action', () => {
  const box = sandbox();
  after(() => box.dispose());
  const repo = repository(box);
  /** @type {Record<string, { path: string, publicKey: string }>} */
  const keys = {};
  const signersLine = (/** @type {string} */ email, /** @type {string} */ name) => `${email} namespaces="git" ${keys[name].publicKey}\n`;

  before(() => {
    for (const name of ['alice', 'mallory', 'bob']) keys[name] = sshKey(box, name);
    const { git, commit, signedTag } = repo;
    commit({ '.github/allowed_signers': `# maintainers\n${signersLine('alice@example.com', 'alice')}` }, 'init');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    signedTag('v1.0.0', keys.alice);
    signedTag('v1.1.1.1-preview.1', keys.alice);
    git('tag', 'v1.0.1');
    git('tag', '-a', 'v1.0.2', '-m', 'unsigned');
    signedTag('v1.0.3', keys.mallory);
    signedTag('v1.0.4', keys.alice, 'bob@example.com');
    // The signed tag object of v1.0.0 under another name.
    git('update-ref', 'refs/tags/v1.0.9', git('rev-parse', 'refs/tags/v1.0.0').trim());

    git('checkout', '-q', '-b', 'side');
    commit({}, 'not on main');
    signedTag('v1.0.5', keys.alice);

    // A default branch on which alice's key was replaced by bob's.
    git('checkout', '-q', '-b', 'rotated', 'main');
    commit({ '.github/allowed_signers': signersLine('bob@example.com', 'bob') }, 'rotate');
    git('update-ref', 'refs/remotes/origin/rotated', 'HEAD');

    // A default branch whose allowed signers file breaks the release rules.
    git('checkout', '-q', '-b', 'loose', 'main');
    commit({ '.github/allowed_signers': `alice@example.com ${keys.alice.publicKey}\n` }, 'no namespace');
    git('update-ref', 'refs/remotes/origin/loose', 'HEAD');

    // A repository that keeps the file elsewhere.
    git('checkout', '-q', '-b', 'custom', 'main');
    commit({ 'ci/allowed_signers': signersLine('alice@example.com', 'alice') }, 'own path');
    git('update-ref', 'refs/remotes/origin/custom', 'HEAD');
    signedTag('v2.0.0', keys.alice);
    git('checkout', '-q', 'main');
  });

  /** @param {string} tag @param {{ branch?: string, signers?: string }} [options] */
  const verify = (tag, { branch = 'main', signers = '.github/allowed_signers' } = {}) =>
    runAction('verify-release-tag', box, { cwd: repo.dir, env: { TAG: tag, DEFAULT_BRANCH: branch, ALLOWED_SIGNERS: signers } });

  /** @param {ReturnType<typeof verify>} result @param {RegExp} message */
  const fails = (result, message) => {
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, message);
    assert.deepEqual(result.outputs, {});
  };

  it('computes the SHA256 fingerprint that ssh-keygen prints', () => {
    const listed = execFileSync('ssh-keygen', ['-lf', `${keys.alice.path}.pub`], { env: box.env, encoding: 'utf8' });
    assert.equal(listed.split(' ')[1], keyFingerprint(keys.alice.publicKey.split(' ')[1]));
  });

  it('accepts an annotated tag signed by a listed maintainer on the default branch', () => {
    const result = verify('v1.0.0');
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^v1\.0\.0: annotated, signed by alice@example\.com \(SHA256:\S+\)/);
  });

  it('does not parse versions: a four-part tag passes the same way', () => {
    assert.equal(verify('v1.1.1.1-preview.1').status, 0);
  });

  it('rejects a lightweight tag', () => {
    fails(verify('v1.0.1'), /v1\.0\.1 is a lightweight tag/);
  });

  it('rejects an unsigned annotated tag', () => {
    fails(verify('v1.0.2'), /signature of v1\.0\.2 does not verify against \.github\/allowed_signers/);
  });

  it('rejects a tag signed by a key that is not listed', () => {
    fails(verify('v1.0.3'), /signature of v1\.0\.3 does not verify[\s\S]*No principal matched/);
  });

  it('rejects a tag whose tagger is not the signer', () => {
    fails(verify('v1.0.4'), /tagger bob@example\.com is not the signer alice@example\.com/);
  });

  it('rejects a tag whose commit is not on the default branch', () => {
    fails(verify('v1.0.5'), /the commit of v1\.0\.5 is not reachable from origin\/main/);
  });

  it('rejects a signed tag object pushed again under another name', () => {
    fails(verify('v1.0.9'), /tag object of v1\.0\.9 names v1\.0\.0/);
  });

  it('rejects a key that the default branch no longer lists, although the tagged commit does', () => {
    fails(verify('v1.0.0', { branch: 'rotated' }), /alice@example\.com with key \S+ is not listed in \.github\/allowed_signers on origin\/rotated/);
  });

  it('applies the release rules to the file on the default branch', () => {
    fails(verify('v1.0.0', { branch: 'loose' }), /^origin\/loose: \.github\/allowed_signers line 1: .*namespaces="git"/m);
  });

  it('reads the allowed signers file from the configured path, in the tagged commit', () => {
    assert.equal(verify('v2.0.0', { branch: 'custom', signers: 'ci/allowed_signers' }).status, 0);
    fails(verify('v1.0.0', { branch: 'custom', signers: 'ci/allowed_signers' }), /^the tagged commit of v1\.0\.0: .*ci\/allowed_signers/m);
  });

  it('fails when the tag or the default branch is missing', () => {
    fails(verify('v9.9.9'), /There is no tag v9\.9\.9/);
    fails(verify('v1.0.0', { branch: 'develop' }), /There is no origin\/develop in the checkout/);
    fails(verify('v1..0'), /"v1\.\.0" is not a valid tag name/);
  });

  it('fails on empty inputs', () => {
    fails(verify(''), /No tag given/);
    fails(verify('v1.0.0', { branch: '' }), /No default branch given/);
    fails(verify('v1.0.0', { signers: '' }), /No allowed signers path given/);
  });
});
