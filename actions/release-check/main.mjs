// Entry point of the release-check action; the checks are in release-check.mjs.
import { main } from './release-check.mjs';

try {
  if (Number(process.versions.node.split('.')[0]) < 20) throw new Error(`Node.js ${process.versions.node} is too old; the action needs Node.js 20 or later.`);
  main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
