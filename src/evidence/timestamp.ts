import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PATHS, type Manifest } from './bundle.js';

/**
 * Trusted timestamps (RFC 3161) for the seal.
 *
 * A seal proves the evidence has not changed since it was sealed, but not WHEN it was sealed:
 * the tester could have made it yesterday and said it was last month. A timestamp authority (TSA)
 * signs "this hash existed at this time" without ever seeing the evidence. Khara Check sends the
 * seal (a SHA-256 value) to one or more TSAs and keeps their signed answers in timestamp/, next to
 * the evidence. The answers are outside the seal on purpose: they are made after it, and each one
 * proves itself by its own signature.
 *
 * The work is done by the openssl command line tool, which ships with Linux and macOS, so the
 * format is the standard one that any lawyer, court expert or regulator's lab can check without
 * Khara Check.
 */

export const TIMESTAMP_DIR = 'timestamp';
/** Free, public, long-running timestamp authorities. DigiCert's is used by code signing worldwide. */
export const DEFAULT_TSAS = ['http://timestamp.digicert.com', 'https://freetsa.org/tsr'];

export interface TimestampEntry {
  tsa: string;
  file: string;
  /** The time the authority signed, as it printed it. */
  time: string;
  /** The SHA-256 value the authority signed: the seal. */
  imprint: string;
}

function openssl(args: string[], input?: Buffer): string {
  try {
    return execFileSync('openssl', args, { input, stdio: ['pipe', 'pipe', 'pipe'] }).toString('utf8');
  } catch (err: any) {
    if (err.code === 'ENOENT') throw new Error('the openssl command was not found. Install OpenSSL (it ships with macOS and most Linux systems) to make or check timestamps.');
    throw new Error(String(err.stderr ?? err.message).trim().split('\n').pop() || 'openssl failed');
  }
}

export function opensslAvailable(): boolean {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** Reads the signed hash and the time out of a timestamp reply. */
export function readReply(file: string): { imprint: string; time: string } {
  const text = openssl(['ts', '-reply', '-in', file, '-text']);
  if (!/Status:\s*Granted/i.test(text)) throw new Error(`${path.basename(file)}: the authority did not grant the timestamp`);
  const block = text.split(/Message data:\s*\n/)[1]?.split(/\n(?=\S)/)[0] ?? '';
  const imprint = [...block.matchAll(/^\s*[0-9a-f]{4} - ((?:[0-9a-f]{2}[ -]){1,16})/gim)]
    .map((m) => m[1]!.replace(/[ -]/g, ''))
    .join('')
    .toLowerCase();
  const time = /Time stamp:\s*(.+)/.exec(text)?.[1]?.trim() ?? '';
  if (!imprint || !time) throw new Error(`${path.basename(file)}: could not read the signed hash and time`);
  return { imprint, time };
}

const fileFor = (tsa: string): string => `${new URL(tsa).hostname.replace(/[^a-z0-9.-]/gi, '_')}.tsr`;

/** Asks each authority to timestamp the folder's seal and keeps the signed answers in timestamp/. */
export async function timestampBundle(
  dir: string,
  tsas: string[] = DEFAULT_TSAS,
  post: (url: string, body: Buffer) => Promise<Buffer> = defaultPost,
): Promise<{ seal: string; entries: TimestampEntry[]; failures: { tsa: string; error: string }[] }> {
  const manifest = JSON.parse(readFileSync(path.join(dir, PATHS.manifest), 'utf8')) as Manifest;
  const seal = manifest.seal;
  if (!/^[0-9a-f]{64}$/.test(seal)) throw new Error('this folder has no valid seal to timestamp');
  const out = path.join(dir, TIMESTAMP_DIR);
  mkdirSync(out, { recursive: true });
  const query = path.join(out, 'seal.tsq');
  openssl(['ts', '-query', '-digest', seal, '-sha256', '-cert', '-out', query]);
  const body = readFileSync(query);

  const entries: TimestampEntry[] = readExisting(dir);
  const failures: { tsa: string; error: string }[] = [];
  for (const tsa of tsas) {
    try {
      const reply = await post(tsa, body);
      const file = fileFor(tsa);
      const full = path.join(out, file);
      writeFileSync(full, reply);
      const { imprint, time } = readReply(full);
      if (imprint !== seal) throw new Error(`the authority signed ${imprint}, not this folder's seal`);
      const entry = { tsa, file, time, imprint };
      const i = entries.findIndex((e) => e.file === file);
      if (i >= 0) entries[i] = entry;
      else entries.push(entry);
    } catch (err) {
      failures.push({ tsa, error: (err as Error).message });
    }
  }
  writeFileSync(path.join(out, 'timestamps.json'), JSON.stringify({ seal, entries }, null, 2) + '\n');
  return { seal, entries, failures };
}

function readExisting(dir: string): TimestampEntry[] {
  const f = path.join(dir, TIMESTAMP_DIR, 'timestamps.json');
  if (!existsSync(f)) return [];
  try {
    return (JSON.parse(readFileSync(f, 'utf8')) as { entries: TimestampEntry[] }).entries ?? [];
  } catch {
    return [];
  }
}

async function defaultPost(url: string, body: Buffer): Promise<Buffer> {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/timestamp-query' }, body: new Uint8Array(body) });
  if (!res.ok) throw new Error(`${url} answered ${res.status} ${res.statusText}`);
  return Buffer.from(await res.arrayBuffer());
}

export interface TimestampCheck {
  name: string;
  ok: boolean;
  detail: string;
}

/**
 * Checks every reply in timestamp/: the signed hash must be one of `seals` (the folder's seal, or for a
 * redacted copy the original's), and the signature must chain to a trusted certificate.
 */
export function checkTimestamps(dir: string, seals: string[], opts: { caFile?: string } = {}): TimestampCheck[] {
  const tdir = path.join(dir, TIMESTAMP_DIR);
  if (!existsSync(tdir)) return [];
  const files = readdirSync(tdir).filter((f) => f.endsWith('.tsr')).sort();
  if (!files.length) return [];
  if (!opensslAvailable()) {
    return [{ name: 'Timestamps', ok: true, detail: `${files.length} timestamp ${files.length === 1 ? 'reply' : 'replies'} present but not checked: the openssl command was not found` }];
  }
  const caArgs = opts.caFile ? ['-CAfile', opts.caFile] : ['-CApath', systemCertDir()];
  return files.map((file): TimestampCheck => {
    const full = path.join(tdir, file);
    const name = `Timestamp (${file.replace(/\.tsr$/, '')})`;
    let reply: { imprint: string; time: string };
    try {
      reply = readReply(full);
    } catch (err) {
      return { name, ok: false, detail: (err as Error).message };
    }
    if (!seals.includes(reply.imprint)) {
      return { name, ok: false, detail: `it timestamps ${reply.imprint}, which is not the seal of this evidence` };
    }
    try {
      openssl(['ts', '-verify', '-digest', reply.imprint, '-in', full, ...caArgs]);
      return { name, ok: true, detail: `the seal existed by ${reply.time}; signature checked against ${opts.caFile ? path.basename(opts.caFile) : 'this computer\'s trusted certificates'}` };
    } catch (err) {
      return {
        name,
        ok: false,
        detail: `it names the right seal and the time ${reply.time}, but its signature could not be checked (${(err as Error).message}). Give the authority's certificate with --tsa-ca`,
      };
    }
  });
}

function systemCertDir(): string {
  try {
    const dir = /OPENSSLDIR:\s*"([^"]+)"/.exec(openssl(['version', '-d']))?.[1];
    if (dir && existsSync(path.join(dir, 'certs'))) return path.join(dir, 'certs');
  } catch {
    /* fall through */
  }
  return '/etc/ssl/certs';
}
