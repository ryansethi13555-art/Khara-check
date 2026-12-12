import { execFile } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { beforeAll, describe, expect, it } from 'vitest';
import { formsFor } from '../../src/canary/forms.js';
import { decodeRequestLog, writeEvidence } from '../../src/evidence/bundle.js';
import { writeDerived } from '../../src/evidence/derive.js';
import { redactBundle } from '../../src/evidence/redact.js';
import type { Canary, RequestRecord, RunInfo } from '../../src/types.js';
import { sha256Hex } from '../../src/util/hash.js';
import { bundleToHar } from '../support/to-har.js';

const exec = promisify(execFile);
const ROOT = path.resolve(__dirname, '../..');
const CLI = [path.join(ROOT, 'node_modules/tsx/dist/cli.mjs'), path.join(ROOT, 'src/cli.ts')];

async function cli(args: string[], env: Record<string, string> = {}): Promise<{ code: number; stdout: string }> {
  try {
    const { stdout } = await exec(process.execPath, [...CLI, ...args], { cwd: ROOT, env: { ...process.env, NO_COLOR: '1', ...env } });
    return { code: 0, stdout };
  } catch (err: any) {
    return { code: err.code ?? 1, stdout: String(err.stdout ?? '') + String(err.stderr ?? '') };
  }
}

function allFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? allFiles(p) : [p];
  });
}

/** Every form of a value that Khara Check would recognise, as lower-case text to search for. */
function leftovers(dir: string, canary: Canary): string[] {
  const needles = formsFor({ ...canary, unique: true }).filter((f) => f.needle.length >= 6);
  const found: string[] = [];
  for (const file of allFiles(dir)) {
    const text = readFileSync(file).toString('latin1');
    for (const n of needles) {
      const hit = n.caseSensitive ? text.includes(n.needle) : text.toLowerCase().includes(n.needle.toLowerCase());
      if (hit) found.push(`${path.relative(dir, file)}: ${n.id}`);
    }
  }
  return found;
}

let tmp: string;
let imported: string;
let phone: Canary;
let email: Canary;

beforeAll(async () => {
  // A capture with a real-looking supplied phone and email: record the practice pharmacy, then import it as a person's HAR.
  tmp = mkdtempSync(path.join(os.tmpdir(), 'khara-check-redact-'));
  const watched = path.join(tmp, 'watched');
  expect((await cli(['run', 'journeys/examples/report-1-patterns.yaml', '--out', watched, '--seed', 'redact'])).code).toBe(0);
  const harFile = path.join(tmp, 'recorded.har');
  writeFileSync(harFile, bundleToHar(watched));
  const canaries = JSON.parse(readFileSync(path.join(watched, 'canaries.json'), 'utf8')) as Canary[];
  const value = (n: string): string => canaries.find((c) => c.name === n)!.value;
  const origin = (JSON.parse(readFileSync(path.join(watched, 'run.json'), 'utf8')) as { site: { origin: string } }).site.origin;
  imported = path.join(tmp, 'imported');
  const res = await cli(
    ['import', harFile, '--site', origin, '--name', 'Sample Pharmacy', '--search', value('search'), '--email', value('email'), '--phone-env', 'TEST_PHONE', '--unique', '--out', imported],
    { TEST_PHONE: value('phone') },
  );
  expect(res.code, res.stdout).toBe(0);
  const supplied = JSON.parse(readFileSync(path.join(imported, 'canaries.json'), 'utf8')) as Canary[];
  phone = supplied.find((c) => c.type === 'phone')!;
  email = supplied.find((c) => c.type === 'email')!;
}, 120_000);

describe('redact: a shareable copy without the tester\'s own values', () => {
  it('removes every form of the phone and email, keeps the proof readable, and verifies against the original seal', async () => {
    expect(leftovers(imported, phone).length).toBeGreaterThan(0); // the original really holds them
    const out = path.join(tmp, 'shareable');
    const res = await cli(['redact', imported, '--out', out]);
    expect(res.code, res.stdout).toBe(0);
    expect(res.stdout).toMatch(/Seal of the original/);

    expect(leftovers(out, phone)).toEqual([]);
    expect(leftovers(out, email)).toEqual([]);

    // A reader can still see that a hash of the phone number reached Reddit, and in what form.
    const log = readFileSync(path.join(out, 'capture/requests.jsonl'), 'utf8');
    expect(log).toMatch(/\[redacted: phone number as a SHA-256 hash/);
    expect(log).toContain('reddit');

    const originalSeal = (JSON.parse(readFileSync(path.join(imported, 'manifest.json'), 'utf8')) as { seal: string }).seal;
    const v = await cli(['verify', out, '--seal', originalSeal]);
    expect(v.code, v.stdout).toBe(0);
    expect(v.stdout).toMatch(/Original seal/);
    expect(v.stdout).toMatch(/redacted copy is intact/);
    expect(v.stdout).not.toMatch(/findings reproduce from it/);

    // The original folder is untouched and still verifies on its own.
    expect((await cli(['verify', imported])).code).toBe(0);
  }, 120_000);

  it('withholds images by default, refuses to rebuild or re-redact a copy, and catches tampering', async () => {
    const out = path.join(tmp, 'shareable-2');
    redactBundle(imported, out);
    const record = JSON.parse(readFileSync(path.join(out, 'REDACTION.json'), 'utf8')) as { files: { path: string; withheld: boolean }[] };
    for (const f of record.files.filter((x) => x.path.endsWith('.png'))) {
      expect(f.withheld).toBe(true);
      expect(existsSync(path.join(out, f.path))).toBe(false);
    }
    expect(() => redactBundle(out, path.join(tmp, 'twice'))).toThrow(/already a redacted copy/);
    const rep = await cli(['report', out]);
    expect(rep.code).toBe(1);
    expect(rep.stdout).toMatch(/redacted copy/);

    // Editing the copy breaks its seal; editing the original seal it claims breaks the original check.
    const redactionFile = path.join(out, 'REDACTION.json');
    const original = readFileSync(redactionFile, 'utf8');
    writeFileSync(redactionFile, original.replace(/"seal": "([0-9a-f]{6})/, '"seal": "000000'));
    const bad = await cli(['verify', out]);
    expect(bad.code).toBe(1);
    expect(bad.stdout).toMatch(/has been changed|chains to/);
  }, 120_000);

  it('withholds a whole body when the value is hidden inside compressed data', () => {
    // Re-seal the imported capture with one extra request whose body is gzip, holding the phone number.
    const run = JSON.parse(readFileSync(path.join(imported, 'run.json'), 'utf8')) as RunInfo;
    const canaries = JSON.parse(readFileSync(path.join(imported, 'canaries.json'), 'utf8')) as Canary[];
    const { records } = decodeRequestLog(readFileSync(path.join(imported, 'capture/requests.jsonl'), 'utf8'));
    const body = gzipSync(Buffer.from(JSON.stringify({ event: 'login', mobile: phone.value })));
    const extra: RequestRecord = {
      ...records[records.length - 1]!,
      id: 'r9999',
      seq: records.length + 1,
      method: 'POST',
      url: 'https://api.moengage.com/v2/report/add',
      requestHeaders: { 'content-type': 'application/octet-stream', 'content-encoding': 'gzip' },
      postData: { encoding: 'base64', text: body.toString('base64'), bytes: body.length, sha256: sha256Hex(body) },
    };
    const src = path.join(tmp, 'gzip-original');
    mkdirSync(src, { recursive: true });
    writeEvidence(src, { journeyText: readFileSync(path.join(imported, 'journey.yaml'), 'utf8'), run, canaries, records: [...records, extra], cookies: [] });
    writeDerived(src);
    const findings = JSON.parse(readFileSync(path.join(src, 'findings.json'), 'utf8')) as { leaks: { requestId: string; canary: string }[] };
    expect(findings.leaks.some((l) => l.requestId === 'r9999' && l.canary === phone.name)).toBe(true);

    const out = path.join(tmp, 'gzip-shareable');
    const result = redactBundle(src, out);
    expect(result.record.withheldFields.some((w) => w.requestId === 'r9999' && w.surface === 'body')).toBe(true);
    const after = decodeRequestLog(readFileSync(path.join(out, 'capture/requests.jsonl'), 'utf8')).records.find((r) => r.id === 'r9999')!;
    expect(after.postData?.text).toMatch(/^\[withheld/);
    expect(after.url).toBe('https://api.moengage.com/v2/report/add');
  });

  it('says plainly when there is nothing to remove', async () => {
    const res = await cli(['redact', path.join(tmp, 'watched'), '--out', path.join(tmp, 'nothing')]);
    expect(res.code).toBe(1);
    expect(res.stdout).toMatch(/nothing to redact/);
  }, 60_000);
});
