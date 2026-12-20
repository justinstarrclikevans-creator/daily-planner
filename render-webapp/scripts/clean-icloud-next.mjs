import fs from 'node:fs';
import path from 'node:path';

const nextDir = path.resolve(process.cwd(), '.next');
const CONFLICT_PATTERN = / [2-9](\.|$)/;

if (!fs.existsSync(nextDir)) {
  process.exit(0);
}

const turbopackCacheDir = path.join(nextDir, 'cache', 'turbopack');
const removed = [];
let turbopackConflictFound = false;

function walkAndClean(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (CONFLICT_PATTERN.test(entry.name)) {
      fs.rmSync(fullPath, { recursive: true, force: true });
      removed.push(path.relative(process.cwd(), fullPath));
      if (fullPath.startsWith(turbopackCacheDir + path.sep) || fullPath === turbopackCacheDir) {
        turbopackConflictFound = true;
      }
      continue;
    }

    if (entry.isDirectory()) {
      walkAndClean(fullPath);
    }
  }
}

walkAndClean(nextDir);

if (turbopackConflictFound && fs.existsSync(turbopackCacheDir)) {
  fs.rmSync(turbopackCacheDir, { recursive: true, force: true });
  removed.push('.next/cache/turbopack');
}

if (removed.length > 0) {
  console.log(`[clean-icloud-next] Removed ${removed.length} iCloud conflict artifact(s): ${removed.join(', ')}`);
}
