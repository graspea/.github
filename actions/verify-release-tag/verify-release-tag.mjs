// Release tag guard, run before anything is built.
//
//   node main.mjs --tag=<tag> --default-branch=<branch> [--allowed-signers=.github/allowed_signers]
//
// Fails unless the tag is annotated and its tag object names this tag, its SSH signature verifies (`git verify-tag` with
// gpg.format=ssh) against the allowed signers file as it is in the tagged commit, the signer and the key are also listed
// in that file on origin/<default branch> (a key removed there is revoked), the signer is also the tagger, and the tagged
// commit is reachable from origin/<default branch>. It does not parse versions. Needs the full history and the tag
// objects (actions/checkout with fetch-depth: 0).
//
// It runs from the caller's workflow at the tagged commit, so a tag on a commit with another workflow can skip it: the
// check is advisory. The security boundary is the tag ruleset and the reviewers of the publishing environment, who run
// the same checks locally before they approve.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

export const DEFAULT_SIGNERS_PATH = '.github/allowed_signers';

// ssh-keygen(1) public key types; sk-* are hardware-backed keys.
const KEY_TYPES = new Set([
  'ssh-ed25519',
  'sk-ssh-ed25519@openssh.com',
  'ecdsa-sha2-nistp256',
  'ecdsa-sha2-nistp384',
  'ecdsa-sha2-nistp521',
  'sk-ecdsa-sha2-nistp256@openssh.com',
  'ssh-rsa',
]);

/**
 * @typedef {{ line: number, principals: string[], options: Record<string, string | true>, keyType: string, key: string }} SignerEntry
 */

/** Splits on whitespace outside double quotes. @param {string} text */
function fields(text) {
  return text.match(/(?:[^\s"]+|"[^"]*")+/g) ?? [];
}

/** `a,b="x,y",c` -> { a: true, b: 'x,y', c: true }. @param {string} text */
function parseOptions(text) {
  /** @type {Record<string, string | true>} */
  const options = {};
  for (const part of text.match(/(?:[^,"]+|"[^"]*")+/g) ?? []) {
    const eq = part.indexOf('=');
    if (eq < 0) options[part.toLowerCase()] = true;
    else options[part.slice(0, eq).toLowerCase()] = part.slice(eq + 1).replace(/^"(.*)"$/, '$1');
  }
  return options;
}

/**
 * The key lines of an allowed signers file (ssh-keygen(1), ALLOWED SIGNERS), checked against the release rules: every
 * principal is one email address (no wildcard), every key is limited to the git namespace, no certificate authority.
 * @param {string} text
 * @param {string} [path] the file's path, for messages
 * @returns {SignerEntry[]}
 */
export function parseAllowedSigners(text, path = DEFAULT_SIGNERS_PATH) {
  /** @type {SignerEntry[]} */
  const entries = [];
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = index + 1;
    const trimmed = raw.trim();
    if (trimmed === '' || trimmed.startsWith('#')) return;
    const fail = (/** @type {string} */ message) => {
      throw new Error(`${path} line ${line}: ${message}`);
    };
    const [principalField = '', ...rest] = fields(trimmed);
    const hasOptions = rest.length > 0 && !KEY_TYPES.has(rest[0]) && rest[0].includes('=');
    const options = hasOptions ? parseOptions(rest[0]) : {};
    const [keyType, key] = hasOptions ? rest.slice(1) : rest;
    if (!keyType || !key) fail('expected "<email> namespaces=\\"git\\" <key type> <public key>"; the key is missing.');
    if (!KEY_TYPES.has(keyType)) fail(`unknown key type ${JSON.stringify(keyType)}.`);
    const principals = principalField.replace(/^"(.*)"$/, '$1').split(',');
    for (const principal of principals) {
      if (!/^[^\s@*?!,]+@[^\s@*?!,]+$/.test(principal)) fail(`principal ${JSON.stringify(principal)} is not one email address (no wildcards).`);
    }
    if ('cert-authority' in options) fail('cert-authority lines are not allowed; list each maintainer key.');
    const namespaces = typeof options.namespaces === 'string' ? options.namespaces.split(',') : [];
    if (!namespaces.includes('git')) fail('the key must be limited to the git namespace with namespaces="git".');
    entries.push({ line, principals, options, keyType, key });
  });
  return entries;
}

/**
 * The signer of a good SSH signature, from the output of `git verify-tag --raw` (ssh-keygen -Y verify). A signature by a
 * key that is not in the allowed signers file prints no "for <principal>" and gives undefined.
 * @param {string} output
 */
export function parseVerifyOutput(output) {
  const m = /^Good "git" signature for (\S+) with (\S+) key (\S+)$/m.exec(output);
  return m ? { principal: m[1], keyType: m[2], fingerprint: m[3] } : undefined;
}

/** The fingerprint ssh-keygen -l prints for a base64 public key: SHA256 of the key blob, base64 without padding. @param {string} key */
export function keyFingerprint(key) {
  return `SHA256:${createHash('sha256').update(Buffer.from(key, 'base64')).digest('base64').replace(/=+$/, '')}`;
}

/** The headers of a tag object (`git cat-file tag`), which end at the first blank line. @param {string} object */
function tagHeaders(object) {
  return object.split(/\r?\n\r?\n/, 1)[0];
}

/** The `tag <name>` header of a tag object. @param {string} object */
export function parseTagName(object) {
  return /^tag (\S+)$/m.exec(tagHeaders(object))?.[1];
}

/** The email of the `tagger <name> <email> <time> <zone>` header of a tag object. @param {string} object */
export function parseTaggerEmail(object) {
  return /^tagger .*<([^<>]*)> \d+ [+-]\d{4}$/m.exec(tagHeaders(object))?.[1] ?? '';
}

/**
 * Decides from the collected facts; throws with every problem found.
 * @param {{ tag: string, objectType: string, signers: SignerEntry[], verify: { status: number | null, output: string },
 *   taggerEmail: string, onBranch: boolean, tagName?: string, branchSigners: SignerEntry[], branchRef: string,
 *   signersPath?: string }} facts
 */
export function checkReleaseTag({ tag, objectType, signers, verify, taggerEmail, onBranch, tagName, branchSigners, branchRef, signersPath = DEFAULT_SIGNERS_PATH }) {
  if (objectType !== 'tag') {
    throw new Error(
      `${tag} is a lightweight tag (it names a ${objectType}); release tags are annotated and signed: git tag -s ${tag} -m "...". ` +
        'In a workflow, check out with fetch-depth: 0 so that the tag object is fetched.',
    );
  }
  if (signers.length === 0) {
    throw new Error(`${signersPath} of the tagged commit lists no maintainer key; add one through a reviewed pull request before tagging.`);
  }
  const problems = [];
  if (tagName !== tag) {
    problems.push(`the tag object of ${tag} names ${tagName ? tagName : 'no tag'}; a signed tag is valid only under the name it was signed with.`);
  }
  const signed = parseVerifyOutput(verify.output);
  const listed = new Set(signers.flatMap((s) => s.principals.map((p) => p.toLowerCase())));
  if (verify.status !== 0 || !signed) {
    problems.push(`the signature of ${tag} does not verify against ${signersPath} of the tagged commit:\n${verify.output.trim() || '(no output)'}`);
  } else if (!listed.has(signed.principal.toLowerCase())) {
    problems.push(`signer ${signed.principal} is not listed in ${signersPath}.`);
  }
  if (signed) {
    const principal = signed.principal.toLowerCase();
    const current = branchSigners.some(
      (s) => s.principals.some((p) => p.toLowerCase() === principal) && keyFingerprint(s.key) === signed.fingerprint,
    );
    if (!current) {
      problems.push(`signer ${signed.principal} with key ${signed.fingerprint} is not listed in ${signersPath} on ${branchRef}; the key was removed there or never added.`);
    }
  }
  if (signed && taggerEmail.toLowerCase() !== signed.principal.toLowerCase()) {
    problems.push(`tagger ${taggerEmail || '(none)'} is not the signer ${signed.principal}; tag with the git user.email listed for your key.`);
  }
  if (!onBranch) problems.push(`the commit of ${tag} is not reachable from ${branchRef}; tag a commit of the default branch.`);
  if (problems.length > 0 || !signed) throw new Error(problems.join('\n'));
  return { principal: signed.principal, fingerprint: signed.fingerprint };
}

/**
 * Collects the facts with git in `cwd` and decides.
 * @param {{ tag: string, branch: string, signersPath?: string, cwd?: string }} input
 */
export function verifyReleaseTag({ tag, branch, signersPath = DEFAULT_SIGNERS_PATH, cwd = process.cwd() }) {
  if (!tag) throw new Error('No tag given.');
  if (!branch) throw new Error('No default branch given.');
  if (!signersPath) throw new Error('No allowed signers path given.');
  const git = (/** @type {string[]} */ args) => spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  const ok = (/** @type {string[]} */ args) => {
    const r = git(args);
    if (r.error) throw r.error;
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed:\n${r.stderr.trim()}`);
    return r.stdout.trim();
  };
  const ref = `refs/tags/${tag}`;
  const branchRef = `origin/${branch}`;
  const branchFullRef = `refs/remotes/${branchRef}`;
  if (git(['check-ref-format', ref]).status !== 0) throw new Error(`${JSON.stringify(tag)} is not a valid tag name.`);
  if (git(['check-ref-format', branchFullRef]).status !== 0) throw new Error(`${JSON.stringify(branch)} is not a valid branch name.`);
  if (git(['rev-parse', '--verify', '--quiet', ref]).status !== 0) throw new Error(`There is no tag ${tag} in the checkout.`);
  if (git(['rev-parse', '--verify', '--quiet', `${branchFullRef}^{commit}`]).status !== 0) {
    throw new Error(`There is no ${branchRef} in the checkout; check out with fetch-depth: 0.`);
  }
  const objectType = ok(['cat-file', '-t', ref]);
  if (objectType !== 'tag') {
    return checkReleaseTag({ tag, objectType, signers: [], verify: { status: null, output: '' }, taggerEmail: '', onBranch: false, branchSigners: [], branchRef, signersPath });
  }
  const object = ok(['cat-file', 'tag', ref]);

  /** @param {string} rev @param {string} where */
  const readSigners = (rev, where) => {
    try {
      const text = ok(['show', `${rev}:${signersPath}`]);
      return { text, entries: parseAllowedSigners(text, signersPath) };
    } catch (error) {
      throw new Error(`${where}: ${/** @type {Error} */ (error).message}`);
    }
  };
  const tagged = readSigners(`${ref}^{commit}`, `the tagged commit of ${tag}`);
  const branchSigners = readSigners(branchFullRef, branchRef).entries;

  const dir = mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), 'allowed-signers-'));
  try {
    const file = join(dir, 'allowed_signers');
    writeFileSync(file, `${tagged.text}\n`);
    const v = git(['-c', 'gpg.format=ssh', '-c', 'gpg.ssh.program=ssh-keygen', '-c', `gpg.ssh.allowedSignersFile=${file}`, 'verify-tag', '--raw', ref]);
    if (v.error) throw v.error;
    const verify = { status: v.status, output: `${v.stdout}${v.stderr}` };
    const ancestor = git(['merge-base', '--is-ancestor', `${ref}^{commit}`, branchFullRef]);
    if (ancestor.status !== 0 && ancestor.status !== 1) throw new Error(`git merge-base failed:\n${ancestor.stderr.trim()}`);
    return checkReleaseTag({
      tag,
      objectType,
      signers: tagged.entries,
      verify,
      taggerEmail: parseTaggerEmail(object),
      onBranch: ancestor.status === 0,
      tagName: parseTagName(object),
      branchSigners,
      branchRef,
      signersPath,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The command line of main.mjs. @param {string[]} argv */
export function main(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      tag: { type: 'string' },
      'default-branch': { type: 'string' },
      'allowed-signers': { type: 'string', default: DEFAULT_SIGNERS_PATH },
    },
    strict: true,
    allowPositionals: false,
  });
  const tag = values.tag ?? '';
  const branch = values['default-branch'] ?? '';
  const signersPath = values['allowed-signers'] ?? '';
  const { principal, fingerprint } = verifyReleaseTag({ tag, branch, signersPath });
  console.log(`${tag}: annotated, signed by ${principal} (${fingerprint}) as listed in ${signersPath} of the tag and of origin/${branch}, on origin/${branch}`);
}
