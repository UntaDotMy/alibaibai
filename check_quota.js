// Quota Checker — parallel, in-place status, reads keys from file(s)
// Usage: node check_quota.js <api-key>
//        node check_quota.js                (auto reads results/keys.txt + accounts.json)
//        node check_quota.js keys.txt        (read from any file)

import { readFile } from 'node:fs/promises';
import chalk from 'chalk';

const DASHSCOPE = 'https://dashscope-intl.aliyuncs.com';
const CONCURRENCY = 5;
let _currentSlot = 0;

const slots = {};   // slotId → { key, status, pct, result }
let done = 0, total = 0, active = 0, noCred = 0, invalid = 0, err = 0;

function bar(pct) {
  const w = 12;
  const f = Math.round(pct * w / 100);
  return '[' + '#'.repeat(f) + '-'.repeat(w - f) + ']';
}

function icon(r) {
  if (!r) return chalk.gray('·');
  if (r === 'active') return chalk.green('✓');
  if (r === 'no-cred') return chalk.yellow('o');
  if (r === 'invalid') return chalk.red('✕');
  if (r === 'error') return chalk.red('!');
  return chalk.cyan('>');
}

function draw() {
  const pct = total > 0 ? Math.round(done * 100 / total) : 0;
  const lines = [];
  // Show overall progress + current key
  const actives = Object.entries(slots).filter(([,s]) => s.result === null);
  if (actives.length > 0) {
    const [id, s] = actives[0];
    const key = (s.key || '').slice(0, 24);
    const st = s.status || 'queued';
    lines.push(`  #${id}/${total}  >  ${String(pct).padStart(3)}% ${bar(pct)}  ${key.padEnd(26)} ${st}`);
  } else if (done === total) {
    lines.push(chalk.green('  All done!'));
  } else {
    lines.push(chalk.gray('  starting...'));
  }
  lines.push(chalk.gray(`  ${'─'.repeat(66)}`));
  const rem = total - done;
  lines.push(`  Σ ${done}/${total}  ${chalk.green(`${active} cred`)}  ${chalk.yellow(`${noCred} none`)}  ${chalk.red(`${invalid} bad`)}  ${chalk.red(`${err} err`)}  ${rem > 0 ? chalk.gray(`${rem} remain`) : chalk.green('done')}`);

  if (_last > 0) process.stdout.write(`\x1b[${_last}A`);
  process.stdout.write(lines.join('\r\n\x1b[K') + '\r\n\x1b[K');
  process.stdout.write('\x1b[J');
  _last = lines.length;
}
let _last = 0;

async function checkOne(key, id) {
  slots[id] = { key, status: 'connecting' };
  draw();

  try {
    const ctrl1 = new AbortController();
    const t1 = setTimeout(() => ctrl1.abort(), 10000);
    const mRes = await fetch(`${DASHSCOPE}/compatible-mode/v1/models`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: ctrl1.signal,
    });
    clearTimeout(t1);
    const mData = await mRes.json().catch(() => ({}));
    const modelCount = mData?.data?.length || 0;
    slots[id].status = `${modelCount} models`;
    draw();

    if (modelCount === 0) {
      slots[id].result = 'invalid';
      slots[id].status = 'no models';
      invalid++; done++;
      draw();
      return;
    }

    slots[id].status = 'test chat...';
    draw();
    const chatStart = Date.now();
    const hb = setInterval(() => {
      slots[id].status = `test chat ${Math.round((Date.now()-chatStart)/1000)}s`;
      draw();
    }, 1000);

    const ctrl2 = new AbortController();
    const t2 = setTimeout(() => ctrl2.abort(), 10000);
    const cRes = await fetch(`${DASHSCOPE}/compatible-mode/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'qwen-turbo', messages: [{ role: 'user', content: '1' }], max_tokens: 1 }),
      signal: ctrl2.signal,
    });
    clearTimeout(t2);
    clearInterval(hb);
    const cData = await cRes.json().catch(() => ({}));

    done++;

    if (cData?.choices) {
      slots[id].result = 'active'; active++;
      slots[id].status = 'has credits';
    } else {
      const code = cData?.error?.code || '';
      if (code === 'invalid_api_key') {
        slots[id].result = 'invalid'; invalid++;
        slots[id].status = 'bad key';
      } else {
        slots[id].result = 'no-cred'; noCred++;
        slots[id].status = 'no credits';
      }
    }
    draw();

  } catch (e) {
    done++;
    slots[id].result = 'error'; err++;
    slots[id].status = e.message.slice(0, 30);
    draw();
  }
}

async function readKeys(file) {
  const raw = await readFile(file, 'utf-8');
  // Try JSON first (accounts.json format)
  try {
    const arr = JSON.parse(raw);
    if (Array.isArray(arr)) return arr.map(a => a.apiKey).filter(k => k?.startsWith?.('sk-'));
  } catch {}
  // Plain text (keys.txt format)
  return raw.split('\n').map(k => k.trim()).filter(k => k.startsWith('sk-'));
}

// ---- main ----
const arg = process.argv[2];
let keys = [];

if (arg && arg.startsWith('sk-')) {
  keys = [arg.trim()];
} else if (arg) {
  console.log(chalk.gray(`\n  Reading keys from ${arg}...`));
  keys = await readKeys(arg);
} else {
  for (const f of ['results/keys.txt', 'results/accounts.json']) {
    try {
      const k = await readKeys(f);
      if (k.length > 0) console.log(chalk.gray(`  ${f}: ${k.length} keys`));
      keys.push(...k);
    } catch {}
  }
  keys = [...new Set(keys)];
}

if (keys.length === 0) {
  console.log(chalk.yellow('\n  No keys found.'));
  console.log(chalk.gray('  Usage: node check_quota.js <key>          — single key'));
  console.log(chalk.gray('         node check_quota.js <file>         — from file'));
  console.log(chalk.gray('         node check_quota.js                — auto-detect\n'));
  process.exit(1);
}

total = keys.length;
console.log(chalk.white(`\n  Checking ${total} keys (${CONCURRENCY} parallel)...\n`));

// Proper concurrency: start N, when one finishes start next
let nextIdx = 0;
const running = [];

function launchNext() {
  if (nextIdx >= total) return null;
  const i = nextIdx++;
  const p = checkOne(keys[i], i + 1).then(() => {
    running.splice(running.indexOf(p), 1);
    launchNext();
  });
  running.push(p);
  return p;
}

// Initial batch
for (let i = 0; i < Math.min(CONCURRENCY, total); i++) launchNext();

// Wait for all
while (running.length > 0) {
  await Promise.race(running);
}
