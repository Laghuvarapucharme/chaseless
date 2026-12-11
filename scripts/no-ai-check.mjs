/**
 * Proof that there is no AI inside this app.
 *
 * Scans the whole production dependency tree and every source file for AI
 * provider SDKs, model identifiers and API keys. Exits non-zero if it finds
 * any, so it can run in CI.
 *
 *   npm run check:no-ai
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const PROVIDER_PACKAGES = [
  'openai', 'anthropic', '@anthropic-ai', '@google/generative-ai', 'cohere', 'replicate',
  'langchain', '@langchain', 'llamaindex', 'huggingface', '@huggingface', 'transformers',
  'mistralai', 'groq-sdk', 'together-ai', 'ollama', 'ai-sdk', 'vercel/ai', 'tiktoken'
];

const SOURCE_PATTERNS = [
  [/\bsk-[A-Za-z0-9_-]{16,}/, 'an API-key-shaped string'],
  [/\b(OPENAI|ANTHROPIC|GEMINI|COHERE|MISTRAL|GROQ|HUGGINGFACE)_[A-Z_]*KEY\b/, 'an AI provider key variable'],
  [/api\.(openai|anthropic|cohere|mistral)\.com/, 'a call to an AI provider endpoint'],
  [/\b(gpt-[0-9]|claude-[0-9]|gemini-[0-9]|llama-?[0-9])/i, 'a model identifier'],
  [/\/v1\/(chat\/)?completions/, 'a completions endpoint']
];

let problems = 0;
const note = (ok, msg) => {
  if (!ok) problems += 1;
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${msg}`);
};

console.log('\nChaseless: no-AI check\n');

/* 1. Declared dependencies ------------------------------------------------ */
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const deps = Object.keys(pkg.dependencies || {});
const badDirect = deps.filter((d) => PROVIDER_PACKAGES.some((p) => d.toLowerCase().includes(p)));
note(badDirect.length === 0, `direct dependencies clean (${deps.length}): ${deps.join(', ')}`);

/* 2. The whole resolved tree, not just the top level ---------------------- */
const lockPath = path.join(ROOT, 'package-lock.json');
if (fs.existsSync(lockPath)) {
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  const all = Object.keys(lock.packages || {}).filter(Boolean);
  const bad = all.filter((name) => PROVIDER_PACKAGES.some((p) => name.toLowerCase().includes(p)));
  note(bad.length === 0, `full dependency tree clean (${all.length} packages)${bad.length ? `: found ${bad.join(', ')}` : ''}`);
} else {
  note(false, 'package-lock.json missing, cannot verify the full tree');
}

/* 3. Every source file ----------------------------------------------------- */
const files = [];
const walk = (dir) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '.git', 'data'].includes(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (/\.(js|mjs|cjs|ejs|json|css|html|yaml|yml)$/.test(entry.name) && entry.name !== 'package-lock.json') files.push(full);
  }
};
walk(ROOT);

const hits = [];
for (const file of files) {
  const text = fs.readFileSync(file, 'utf8');
  for (const [re, what] of SOURCE_PATTERNS) {
    if (re.test(text)) hits.push(`${path.relative(ROOT, file)}: ${what}`);
  }
}
note(hits.length === 0, `${files.length} source files clean${hits.length ? `:\n      ${hits.join('\n      ')}` : ''}`);

/* 4. Environment ----------------------------------------------------------- */
const envKeys = Object.keys(process.env).filter((k) =>
  /(OPENAI|ANTHROPIC|GEMINI|COHERE|MISTRAL|GROQ|HUGGINGFACE|REPLICATE)[A-Z_]*(KEY|TOKEN|SECRET)/.test(k)
);
note(envKeys.length === 0, `no AI keys in the environment${envKeys.length ? `: ${envKeys.join(', ')}` : ''}`);

console.log(
  problems === 0
    ? '\nNo AI inside. Every word a client receives was written by the customer\'s own Claude and stored here as a template.\n'
    : `\n${problems} problem(s) found.\n`
);
process.exit(problems === 0 ? 0 : 1);
