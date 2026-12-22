import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

const staged = process.argv.includes('--staged');
const maxBytes = 50 * 1024 * 1024;
const git = (args, options = {}) => execFileSync('git', args, { maxBuffer: 16 * 1024 * 1024, ...options });
const entries = value => value.toString('utf8').split('\0').filter(Boolean);
const root = git(['rev-parse', '--show-toplevel']).toString('utf8').trim();
process.chdir(root);

const indexed = new Map(entries(git(['ls-files', '--stage', '-z'])).map(entry => {
  const tab = entry.indexOf('\t');
  const [, oid, stage] = entry.slice(0, tab).split(' ');
  if (stage !== '0') throw new Error('Resolve Git conflicts before checking the submission.');
  return [entry.slice(tab + 1), oid];
}));
const paths = [...new Set([
  ...indexed.keys(),
  ...(staged ? [] : entries(git(['ls-files', '--others', '--exclude-standard', '-z']))),
])].sort();
const ignoredPaths = () => {
  if (!paths.length) return new Set();
  try {
    return new Set(entries(git(['check-ignore', '--no-index', '-z', '--stdin'], { input: `${paths.join('\0')}\0` })));
  } catch (error) {
    if (error.status === 1) return new Set();
    throw error;
  }
};
const ignored = ignoredPaths();
const privatePath = path => /^(?:data|storage|backups|logs|uploads|blobs|staging|quarantine|tmp|temp|\.tools|docs\/local|release|artifacts)\//i.test(path)
  || /(?:^|\/)(?:node_modules|dist|coverage|test-results|playwright-report|\.windows-runtime)\//i.test(path)
  || /(?:^|\/)\.env(?:\..*)?$/i.test(path) && !/(?:^|\/)\.env\.example$/.test(path)
  || /\.(?:db(?:-wal|-shm|-journal)?|sqlite3?(?:-.*)?|pem|key|pfx|p12|log|part)$/i.test(path)
  || /(?:^|\/)[a-f0-9]{2}\/[a-f0-9]{2}\/[a-f0-9]{64}(?:$|\.)/i.test(path);
const signatures = [
  ['private key', /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/],
  ['GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/],
  ['AWS access key', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ['npm credential', /_authToken\s*=\s*(?:npm_[A-Za-z0-9]{30,}|[A-Za-z0-9_-]{32,})\b/],
];
const problems = [];
let checked = 0;
for (const path of paths) {
  if (ignored.has(path) || privatePath(path)) {
    problems.push(`${path}: local data, credential or ignored artifact`);
    continue;
  }
  const oid = indexed.get(path);
  const absolute = resolve(root, path);
  const size = staged
    ? Number(git(['cat-file', '-s', oid]).toString('utf8').trim())
    : (() => { try { return statSync(absolute).size; } catch (error) { if (error.code === 'ENOENT') return undefined; throw error; } })();
  if (size === undefined) continue;
  if (size > maxBytes) {
    problems.push(`${path}: larger than the repository's 50 MiB source-file limit`);
    continue;
  }
  const bytes = staged ? git(['cat-file', 'blob', oid], { maxBuffer: maxBytes + 1024 }) : readFileSync(absolute);
  checked += 1;
  if (bytes.subarray(0, 16).toString('utf8') === 'SQLite format 3\0') {
    problems.push(`${path}: SQLite database content`);
    continue;
  }
  if (bytes.subarray(0, 8192).includes(0)) continue;
  const content = bytes.toString('utf8');
  for (const [label, pattern] of signatures) {
    if (pattern.test(content)) problems.push(`${path}: possible ${label}`);
  }
}
if (problems.length) {
  console.error(`Submission check failed (${staged ? 'Git index' : 'working tree'}):\n${problems.map(problem => `- ${problem}`).join('\n')}`);
  process.exitCode = 1;
} else {
  console.log(`PASS: ${checked} ${staged ? 'staged' : 'submission candidate'} files; no ignored artifacts or recognized credential signatures.`);
}
