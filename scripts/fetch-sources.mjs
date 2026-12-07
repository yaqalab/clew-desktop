#!/usr/bin/env node
// `npm run sources [-- <name>…]`: clone or update each app into `.sources/<name>/` at its
// configured ref (shallow). A site with a local override (`<NAME>_PATH`, `sites.local.json`)
// is left exactly as it is: only its commit is reported.
import { existsSync } from 'node:fs';
import { git, loadSites, fail, updateClone } from './lib.mjs';

for (const site of loadSites(process.argv.slice(2))) {
  if (site.local) {
    if (!existsSync(site.dir)) fail(`[${site.name}] local checkout not found: ${site.dir}`);
    const sha = git(['rev-parse', 'HEAD'], site.dir);
    const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], site.dir);
    const dirty = git(['status', '--porcelain'], site.dir) !== '';
    console.log(
      `[${site.name}] using local checkout ${site.dir} (${branch} @ ${sha.slice(0, 12)}${dirty ? ', local changes' : ''})`,
    );
    continue;
  }
  console.log(`[${site.name}] fetching ${site.repo} @ ${site.ref}`);
  try {
    console.log(`[${site.name}] ${updateClone(site).after}`);
  } catch (err) {
    fail(`[${site.name}] ${err.message}`);
  }
}
