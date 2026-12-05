// Entry point of the verify-release-tag action; the checks are in verify-release-tag.mjs.
import { main } from './verify-release-tag.mjs';

try {
  if (Number(process.versions.node.split('.')[0]) < 20) throw new Error(`Node.js ${process.versions.node} is too old; the action needs Node.js 20 or later.`);
  main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
