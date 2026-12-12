import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const exec = promisify(execFile);
const ROOT = path.resolve(__dirname, '../..');
const CLI = [path.join(ROOT, 'node_modules/tsx/dist/cli.mjs'), path.join(ROOT, 'src/cli.ts')];

async function cli(args: string[]): Promise<{ code: number; stdout: string }> {
  try {
    const { stdout } = await exec(process.execPath, [...CLI, ...args], { cwd: ROOT, env: { ...process.env, NO_COLOR: '1' } });
    return { code: 0, stdout };
  } catch (err: any) {
    return { code: err.code ?? 1, stdout: String(err.stdout ?? '') + String(err.stderr ?? '') };
  }
}

const hasOpenssl = (() => {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

/** A tiny RFC 3161 timestamp authority on this machine, with its own test root certificate. */
function makeTsa(dir: string): string {
  writeFileSync(
    path.join(dir, 'tsa.cnf'),
    `[ req ]\ndistinguished_name = dn\nprompt = no\n[ dn ]\nCN = Test\n[ v3_tsa ]\nbasicConstraints = CA:FALSE\nkeyUsage = critical, digitalSignature\nextendedKeyUsage = critical, timeStamping\n[ v3_ca ]\nbasicConstraints = critical, CA:TRUE\nkeyUsage = critical, keyCertSign, cRLSign\n[ tsa ]\ndefault_tsa = t\n[ t ]\nserial = ${dir}/serial\nsigner_cert = ${dir}/tsa.crt\nsigner_key = ${dir}/tsa.key\ndefault_policy = 1.2.3.4.1\ndigests = sha256\naccuracy = secs:1\ness_cert_id_alg = sha256\nsigner_digest = sha256\n`,
  );
  writeFileSync(path.join(dir, 'serial'), '01\n');
  const o = (args: string[]): void => void execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
  o(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-days', '30', '-subj', '/CN=Khara Check Test Root', '-extensions', 'v3_ca', '-config', 'tsa.cnf']);
  o(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'tsa.key', '-out', 'tsa.csr', '-subj', '/CN=Khara Check Test TSA', '-config', 'tsa.cnf']);
  o(['x509', '-req', '-in', 'tsa.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'tsa.crt', '-days', '30', '-extfile', 'tsa.cnf', '-extensions', 'v3_tsa']);
  return path.join(dir, 'ca.crt');
}

let tmp: string;
let ca: string;
let server: http.Server;
let tsaUrl: string;
let bundle: string;

describe.skipIf(!hasOpenssl)('timestamp: the seal signed with the time (RFC 3161)', () => {
  beforeAll(async () => {
    tmp = mkdtempSync(path.join(os.tmpdir(), 'khara-check-ts-'));
    ca = makeTsa(tmp);
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const q = path.join(tmp, `q-${Date.now()}.tsq`);
        writeFileSync(q, Buffer.concat(chunks));
        const reply = execFileSync('openssl', ['ts', '-reply', '-queryfile', q, '-config', path.join(tmp, 'tsa.cnf')], { stdio: ['ignore', 'pipe', 'ignore'] });
        res.writeHead(200, { 'content-type': 'application/timestamp-reply' }).end(reply);
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    tsaUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/tsr`;
    bundle = path.join(tmp, 'run');
    expect((await cli(['run', 'journeys/examples/report-1-patterns.yaml', '--out', bundle, '--seed', 'ts'])).code).toBe(0);
  }, 120_000);
  afterAll(() => server?.close());

  it('timestamps the seal, and verify checks the signature and the signed hash', async () => {
    const res = await cli(['timestamp', bundle, '--tsa', tsaUrl]);
    expect(res.code, res.stdout).toBe(0);
    const seal = (JSON.parse(readFileSync(path.join(bundle, 'manifest.json'), 'utf8')) as { seal: string }).seal;
    const saved = JSON.parse(readFileSync(path.join(bundle, 'timestamp/timestamps.json'), 'utf8')) as { seal: string; entries: { imprint: string }[] };
    expect(saved.seal).toBe(seal);
    expect(saved.entries[0]!.imprint).toBe(seal);

    const ok = await cli(['verify', bundle, '--tsa-ca', ca]);
    expect(ok.code, ok.stdout).toBe(0);
    expect(ok.stdout).toMatch(/Timestamp \(127\.0\.0\.1\).*the seal existed by/);

    // A test authority is not trusted by this computer: without its certificate, verify says so.
    const untrusted = await cli(['verify', bundle]);
    expect(untrusted.code).toBe(1);
    expect(untrusted.stdout).toMatch(/--tsa-ca/);
  }, 120_000);

  it('rejects a timestamp of some other seal', async () => {
    const other = path.join(tmp, 'other');
    expect((await cli(['run', 'journeys/examples/report-1-patterns.yaml', '--out', other, '--seed', 'ts-other'])).code).toBe(0);
    expect((await cli(['timestamp', other, '--tsa', tsaUrl])).code).toBe(0);
    // Move the other run's timestamp into the first folder.
    writeFileSync(path.join(bundle, 'timestamp/127.0.0.1.tsr'), readFileSync(path.join(other, 'timestamp/127.0.0.1.tsr')));
    const bad = await cli(['verify', bundle, '--tsa-ca', ca]);
    expect(bad.code).toBe(1);
    expect(bad.stdout).toMatch(/not the seal of this evidence/);
    expect((await cli(['timestamp', bundle, '--tsa', tsaUrl])).code).toBe(0); // put a correct one back
  }, 120_000);

  it('carries the original timestamp into a redacted copy, where it still checks', async () => {
    const copy = path.join(tmp, 'copy');
    const r = await cli(['redact', bundle, '--out', copy, '--canary', 'phone']);
    expect(r.code, r.stdout).toBe(0);
    const v = await cli(['verify', copy, '--tsa-ca', ca]);
    expect(v.code, v.stdout).toBe(0);
    expect(v.stdout).toMatch(/Timestamp \(127\.0\.0\.1\)/);
  }, 120_000);
});
