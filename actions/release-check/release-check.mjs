// Release version and notes, run before anything is built.
//
//   node main.mjs --tag=<tag> [--version-pattern=<regular expression>]
//
// Fails unless the tag is v<version>, the whole version matches the version pattern (by default strict SemVer
// MAJOR.MINOR.PATCH with an optional -PRERELEASE and no build metadata), and CHANGELOG.md in the working directory has
// exactly one "## [<version>] - YYYY-MM-DD" entry with a non-empty body. Then writes the entry's body to a file under
// $RUNNER_TEMP and version, prerelease (true when the version has a "-" part before any "+") and notes-file (the path of
// that file, for gh release create --notes-file) to $GITHUB_OUTPUT, or prints them outside Actions.
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

// SemVer 2.0.0 without build metadata: numeric parts and numeric prerelease identifiers have no leading zeros. Written
// with [0-9] and [.] so that it reads the same in YAML, shell and JavaScript; action.yml repeats it as the input default.
export const SEMVER =
  '(0|[1-9][0-9]*)[.](0|[1-9][0-9]*)[.](0|[1-9][0-9]*)(-(0|[1-9][0-9]*|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*)([.](0|[1-9][0-9]*|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*))*)?';

const CHANGELOG = 'CHANGELOG.md';

/**
 * The version of a release tag, checked against the pattern, which must match the whole version.
 * @param {string} tag @param {string} [pattern]
 * @returns {{ version: string, prerelease: boolean }}
 */
export function parseVersion(tag, pattern = SEMVER) {
  if (!tag.startsWith('v')) throw new Error(`Tag ${JSON.stringify(tag)} does not start with "v"; release tags are v<version>.`);
  if (pattern === '') throw new Error('The version pattern is empty.');
  let grammar;
  try {
    grammar = new RegExp(`^(?:${pattern})$`);
  } catch (error) {
    throw new Error(`The version pattern is not a valid regular expression: ${/** @type {Error} */ (error).message}`);
  }
  const version = tag.slice(1);
  // The whole version, also when the pattern has a top-level alternation that escapes the anchors.
  const match = grammar.exec(version);
  if (version === '' || !match || match.index !== 0 || match[0] !== version) {
    throw new Error(`Version ${JSON.stringify(version)} of tag ${tag} does not match the version pattern ${pattern}`);
  }
  return { version, prerelease: /^[^+]*-/.test(version) };
}

/** Whether text is a calendar date YYYY-MM-DD. @param {string} text */
function isDate(text) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const date = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === text;
}

/**
 * The body of the `## [<version>] - YYYY-MM-DD` entry of a Keep a Changelog file, without its heading. The entry ends at
 * the next `## ` heading outside a fenced code block; the last entry ends at the link reference definitions at the end
 * of the file.
 * @param {string} changelog @param {string} version
 */
export function changelogSection(changelog, version) {
  const lines = changelog.split(/\r?\n/);
  const prefix = `## [${version}]`;
  const starts = lines.flatMap((line, index) => (line.startsWith(prefix) ? [index] : []));
  if (starts.length === 0) throw new Error(`${CHANGELOG} has no "${prefix} - YYYY-MM-DD" entry; add it before tagging.`);
  if (starts.length > 1) throw new Error(`${CHANGELOG} has ${starts.length} "${prefix}" entries; keep one.`);
  const [start] = starts;
  const heading = lines[start].trimEnd();
  const dated = /^ - (\S+)$/.exec(heading.slice(prefix.length));
  if (!dated || !isDate(dated[1])) {
    throw new Error(`The ${CHANGELOG} entry for ${version} reads ${JSON.stringify(heading)}; it must read "${prefix} - YYYY-MM-DD" with the release date.`);
  }
  const rest = lines.slice(start + 1);
  // Fences as in CommonMark: up to three spaces, then three or more backticks or tildes (no backtick in the info string
  // of a backtick fence); the closing fence has the same character, at least as many, and only whitespace after it.
  let fence = '';
  let end = rest.length;
  for (const [index, line] of rest.entries()) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && marker[2].trim() === '') fence = '';
    } else if (marker && !(marker[1][0] === '`' && marker[2].includes('`'))) {
      fence = marker[1];
    } else if (line.startsWith('## ')) {
      end = index;
      break;
    }
  }
  // An open fence would run to the end of the file and take every older entry into the notes.
  if (fence) throw new Error(`The ${CHANGELOG} entry for ${version} opens a fenced code block with ${fence} that is not closed.`);
  let entry = rest.slice(0, end);
  if (end === rest.length) {
    // The last entry: without the link reference definitions at the end of the file.
    let last = entry.length;
    while (last > 0 && (entry[last - 1].trim() === '' || /^\[[^\]]+\]:\s/.test(entry[last - 1]))) last--;
    entry = entry.slice(0, last);
  }
  const body = entry.join('\n').trim();
  if (body === '') throw new Error(`The ${CHANGELOG} entry for ${version} is empty.`);
  return body;
}

/** Appends name=value pairs to $GITHUB_OUTPUT (heredoc form for multi-line values); prints them when not in Actions. @param {Record<string, string>} values */
export function setOutputs(values) {
  const file = process.env.GITHUB_OUTPUT;
  for (const [name, value] of Object.entries(values)) {
    if (!file) {
      console.log(`output ${name}=${value}`);
      continue;
    }
    if (value.includes('\n')) {
      const delimiter = `EOF_${randomUUID()}`;
      appendFileSync(file, `${name}<<${delimiter}\n${value}\n${delimiter}\n`);
    } else {
      appendFileSync(file, `${name}=${value}\n`);
    }
  }
}

/**
 * Checks the tag and CHANGELOG.md in `cwd` and writes the notes file into a new directory under `tempDir`.
 * @param {{ tag: string, pattern?: string, cwd?: string, tempDir?: string }} input
 */
export function releaseCheck({ tag, pattern = SEMVER, cwd = process.cwd(), tempDir = process.env.RUNNER_TEMP || tmpdir() }) {
  const { version, prerelease } = parseVersion(tag, pattern);
  let changelog;
  try {
    changelog = readFileSync(resolve(cwd, CHANGELOG), 'utf8');
  } catch (error) {
    throw new Error(`Cannot read ${CHANGELOG}: ${/** @type {Error} */ (error).message}`);
  }
  const notes = changelogSection(changelog, version);
  const notesFile = join(mkdtempSync(join(tempDir, 'release-notes-')), 'notes.md');
  writeFileSync(notesFile, `${notes}\n`);
  return { version, prerelease, notesFile };
}

/** The command line of main.mjs. @param {string[]} argv */
export function main(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      tag: { type: 'string' },
      'version-pattern': { type: 'string', default: SEMVER },
    },
    strict: true,
    allowPositionals: false,
  });
  const { version, prerelease, notesFile } = releaseCheck({ tag: values.tag ?? '', pattern: values['version-pattern'] ?? '' });
  setOutputs({ version, prerelease: String(prerelease), 'notes-file': notesFile });
  console.log(`release ${version} (${prerelease ? 'prerelease' : 'stable'}), notes in ${notesFile}`);
}
