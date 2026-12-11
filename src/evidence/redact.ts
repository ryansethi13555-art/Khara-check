import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { formsFor, type CanaryForm } from '../canary/forms.js';
import { analyze } from '../findings/analyze.js';
import type { Canary, RequestRecord, RunInfo } from '../types.js';
import { prettyCanonicalJson, sha256Hex } from '../util/hash.js';
import {
  decodeRequestLog,
  DERIVED_FILES,
  encodeRequestLog,
  evidenceFiles,
  PATHS,
  writeManifest,
  type Manifest,
} from './bundle.js';
import { verifyBundle } from './derive.js';

const withheldBody = (why: string): NonNullable<RequestRecord['postData']> => {
  const text = `[withheld: ${why}]`;
  return { encoding: 'utf8', text, bytes: Buffer.byteLength(text), sha256: sha256Hex(text) };
};

/**
 * Redaction: a copy of an evidence folder that can be shared without the tester's own
 * identifiers (a real phone number, a real email, a name), while keeping as much of the
 * proof as possible checkable.
 *
 * What the copy keeps: every request, with each removed value replaced by a label that says
 * what was there and in which form ("[redacted: phone number as a SHA-256 hash ...]"), so a
 * reader still sees that a hash of the phone number went to a named company, in which field
 * and when. The original folder's full manifest and seal travel with it in REDACTION.json, so
 * anyone can confirm that the copy was made from a capture whose seal was published earlier.
 *
 * What the copy cannot do: re-run the analysis, because the values it would look for are gone.
 * `verify` says so instead of pretending. The original folder stays private and can be shown
 * to a regulator or the company concerned, who can then check it against the same seal.
 */

export const REDACTION_FILE = 'REDACTION.json';
const COMMITMENT_TAG = 'khara-check redaction v1';
const TEXT_EXT = new Set(['.json', '.jsonl', '.yaml', '.yml', '.md', '.html', '.htm', '.txt', '.har', '.csv']);

export interface RedactOptions {
  /** Canary names to remove. Default: every phone and email the tester supplied. */
  canaries?: string[];
  /** Other private values (a name, an account id), each with a short label. */
  extra?: { label: string; value: string }[];
  /** Copy screenshots and other images. Default false: images can show the values and cannot be blanked here. */
  keepImages?: boolean;
}

export interface RedactionRecord {
  schema: 1;
  tool: RunInfo['tool'];
  createdAt: string;
  note: string;
  original: { seal: string; createdAt: string; requestLog: Manifest['requestLog']; evidence: Manifest['evidence'] };
  removed: { name: string; type: string; label: string; formsRemoved: number; occurrences: number; commitment: string }[];
  withheldFields: { requestId: string; surface: string; name?: string; reason: string }[];
  files: { path: string; originalSha256: string; redactedSha256: string | null; replacements: number; withheld: boolean }[];
}

export interface RedactResult {
  record: RedactionRecord;
  seal: string;
  /** One random salt per removed value. Shown once to the person; never written to the copy. */
  salts: { name: string; label: string; salt: string }[];
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The text that stands in for a removed value. No quotes or backslashes, so it is safe inside JSON strings. */
function token(canary: Canary, form: CanaryForm): string {
  return `[redacted: ${canary.label} ${form.label}]`.replace(/["\\]/g, '');
}

interface Needle {
  canary: Canary;
  form: CanaryForm;
  re: RegExp;
  token: string;
}

function needlesFor(secrets: Canary[]): Needle[] {
  const out: Needle[] = [];
  for (const c of secrets) {
    for (const f of formsFor({ ...c, unique: true })) {
      if (f.needle.length < 6) continue;
      out.push({ canary: c, form: f, re: new RegExp(escapeRe(f.needle), f.caseSensitive ? 'g' : 'gi'), token: token(c, f) });
    }
  }
  // Longest first, so a full international number is replaced before the national number inside it.
  return out.sort((a, b) => b.form.needle.length - a.form.needle.length);
}

function replaceAll(text: string, needles: Needle[], counts: Map<string, number>): { text: string; n: number } {
  let n = 0;
  for (const nd of needles) {
    text = text.replace(nd.re, () => {
      n++;
      counts.set(nd.canary.name, (counts.get(nd.canary.name) ?? 0) + 1);
      return nd.token;
    });
  }
  return { text, n };
}

/** Picks the values to remove: the named canaries, or by default every phone and email the tester supplied. */
export function selectSecrets(canaries: Canary[], opts: RedactOptions): Canary[] {
  const chosen = opts.canaries?.length
    ? opts.canaries.map((name) => {
        const c = canaries.find((x) => x.name === name);
        if (!c) throw new Error(`there is no planted value called "${name}" in this folder (it has: ${canaries.map((x) => x.name).join(', ')})`);
        return c;
      })
    : canaries.filter((c) => c.origin === 'supplied' && (c.type === 'phone' || c.type === 'email'));
  const extra = (opts.extra ?? []).map((e, i): Canary => {
    if (e.value.trim().length < 6) throw new Error(`the private value labelled "${e.label}" is shorter than 6 characters, which is too short to remove safely`);
    return { name: `private${i + 1}`, type: 'text', label: e.label, value: e.value, unique: true, origin: 'supplied' };
  });
  return [...chosen, ...extra];
}

/** Blanks whole fields that still hold a removed value in a form that cannot be replaced in place (compressed, encrypted). */
function withholdResidue(run: RunInfo, secrets: Canary[], records: RequestRecord[], log: RedactionRecord['withheldFields']): number {
  const names = new Set(secrets.map((s) => s.name));
  const a = analyze(run, secrets, records);
  let changed = 0;
  for (const f of [...a.leaks, ...a.firstParty]) {
    if (!names.has(f.canary)) continue;
    const r = records.find((x) => x.id === f.requestId);
    if (!r) continue;
    for (const s of f.sightings) {
      const reason = `still held the ${secrets.find((x) => x.name === f.canary)?.label} after decoding (${s.formLabel ?? 'encoded'}), so the whole field was withheld`;
      if (s.surface === 'body' && r.postData && !r.postData.text.startsWith('[withheld')) {
        r.postData = withheldBody('this request body held a redacted value in a form that cannot be blanked in place');
        log.push({ requestId: r.id, surface: 'body', reason });
        changed++;
      } else if (s.surface === 'url' && !r.url.endsWith('[withheld]')) {
        let host = '';
        try {
          const u = new URL(r.url);
          host = `${u.protocol}//${u.host}`;
        } catch {
          host = '';
        }
        r.url = `${host}/[withheld]`;
        log.push({ requestId: r.id, surface: 'url', reason });
        changed++;
      } else if (s.surface === 'header' && s.surfaceName && r.requestHeaders[s.surfaceName] !== '[withheld]') {
        r.requestHeaders[s.surfaceName] = '[withheld]';
        log.push({ requestId: r.id, surface: 'header', name: s.surfaceName, reason });
        changed++;
      } else if (s.surface === 'websocket' && r.framesSent?.length) {
        r.framesSent = r.framesSent.map((fr) => ({ wallTime: fr.wallTime, postData: withheldBody('websocket frame held a redacted value') }));
        log.push({ requestId: r.id, surface: 'websocket', reason });
        changed++;
      }
    }
  }
  return changed;
}

export function redactBundle(src: string, out: string, opts: RedactOptions = {}): RedactResult {
  if (existsSync(path.join(src, REDACTION_FILE))) throw new Error(`${src} is already a redacted copy. Redact the original folder instead.`);
  // Integrity is required; whether this computer trusts a timestamp authority is not.
  const failed = verifyBundle(src).checks.filter((c) => !c.ok && !c.name.startsWith('Timestamp'));
  if (failed.length) {
    throw new Error(`${src} does not verify (${failed.map((c) => c.detail).join('; ')}). Only intact evidence can be redacted.`);
  }
  if (existsSync(path.join(out, PATHS.manifest))) throw new Error(`${out} already holds an evidence folder. Choose another --out folder.`);

  const manifest = JSON.parse(readFileSync(path.join(src, PATHS.manifest), 'utf8')) as Manifest;
  const run = JSON.parse(readFileSync(path.join(src, PATHS.run), 'utf8')) as RunInfo;
  const canaries = JSON.parse(readFileSync(path.join(src, PATHS.canaries), 'utf8')) as Canary[];
  const secrets = selectSecrets(canaries, opts);
  if (!secrets.length) {
    throw new Error('nothing to redact: this folder has no phone number or email that the tester supplied. Name one with --canary, or add a value with --value-env.');
  }
  const needles = needlesFor(secrets);
  const counts = new Map<string, number>();
  const files: RedactionRecord['files'] = [];
  const withheldFields: RedactionRecord['withheldFields'] = [];
  mkdirSync(out, { recursive: true });

  const sources = [...evidenceFiles(src), ...DERIVED_FILES.filter((f) => existsSync(path.join(src, f)))];
  for (const rel of sources) {
    const from = path.join(src, rel);
    const to = path.join(out, rel);
    const originalSha256 = sha256Hex(readFileSync(from));
    const isText = TEXT_EXT.has(path.extname(rel).toLowerCase());
    if (!isText && !opts.keepImages) {
      files.push({ path: rel, originalSha256, redactedSha256: null, replacements: 0, withheld: true });
      continue;
    }
    mkdirSync(path.dirname(to), { recursive: true });
    if (!isText) {
      copyFileSync(from, to);
      files.push({ path: rel, originalSha256, redactedSha256: originalSha256, replacements: 0, withheld: false });
      continue;
    }
    if (rel === PATHS.requests) continue; // handled below, record by record, then re-chained
    const { text, n } = replaceAll(readFileSync(from, 'utf8'), needles, counts);
    writeFileSync(to, text);
    files.push({ path: rel, originalSha256, redactedSha256: null, replacements: n, withheld: false });
  }

  // The request log: replace in each record, withhold what cannot be blanked, then chain the lines again.
  const reqOriginal = readFileSync(path.join(src, PATHS.requests), 'utf8');
  let reqReplacements = 0;
  const records = decodeRequestLog(reqOriginal).records.map((original) => {
    const { text, n } = replaceAll(JSON.stringify(original), needles, counts);
    reqReplacements += n;
    const r = JSON.parse(text) as RequestRecord;
    // A body that changed gets a fresh size and fingerprint: the old fingerprint of a short body could be
    // used to guess the value back. A base64 body cannot be edited in place, so it is withheld whole.
    const fix = (pd: RequestRecord['postData'], was: RequestRecord['postData'], where: string): RequestRecord['postData'] => {
      if (!pd || !was || pd.text === was.text) return pd;
      if (pd.encoding === 'base64') {
        withheldFields.push({ requestId: r.id, surface: where, reason: 'an encoded body held a redacted value, so it was withheld whole' });
        return withheldBody('an encoded body held a redacted value');
      }
      return { ...pd, bytes: Buffer.byteLength(pd.text), sha256: sha256Hex(pd.text) };
    };
    if (r.postData) r.postData = fix(r.postData, original.postData, 'body');
    if (r.framesSent) r.framesSent = r.framesSent.map((fr, i) => ({ ...fr, postData: fix(fr.postData, original.framesSent?.[i]?.postData, 'websocket')! }));
    return r;
  });
  for (let pass = 0; pass < 3 && withholdResidue(run, secrets, records, withheldFields) > 0; pass++);
  if (withholdResidue(run, secrets, records, [])) throw new Error('a removed value could still be found in the request log after redaction. Nothing was written as final; please report this.');
  mkdirSync(path.join(out, 'capture'), { recursive: true });
  writeFileSync(path.join(out, PATHS.requests), encodeRequestLog(records).text);
  files.push({ path: PATHS.requests, originalSha256: sha256Hex(reqOriginal), redactedSha256: null, replacements: reqReplacements, withheld: false });

  // Last line of defence: no form of any removed value may remain in any text file of the copy.
  for (const f of files) {
    if (f.withheld) continue;
    if (!TEXT_EXT.has(path.extname(f.path).toLowerCase())) continue;
    const text = readFileSync(path.join(out, f.path), 'utf8');
    const left = needles.find((nd) => new RegExp(nd.re.source, nd.re.flags).test(text));
    if (left) throw new Error(`${f.path} still contains the ${left.canary.label} (${left.form.label}) after redaction. Delete ${out}; please report this.`);
  }

  // Timestamps of the original seal still hold for the copy: they prove when the original was sealed.
  const tdir = path.join(src, 'timestamp');
  if (existsSync(tdir)) {
    mkdirSync(path.join(out, 'timestamp'), { recursive: true });
    for (const f of readdirSync(tdir)) copyFileSync(path.join(tdir, f), path.join(out, 'timestamp', f));
  }

  const salts = secrets.map((s) => ({ name: s.name, label: s.label, salt: randomBytes(16).toString('hex') }));
  const record: RedactionRecord = {
    schema: 1,
    tool: run.tool,
    createdAt: new Date().toISOString(),
    note:
      'Redacted copy of a Khara Check evidence folder. Each removed value is replaced by a label naming it and the form it travelled in. ' +
      '"original" holds the full manifest of the unredacted folder: chaining its fingerprints reproduces its seal. ' +
      'Each commitment is SHA-256 over "khara-check redaction v1", a private salt and the removed value, each on its own line; ' +
      'the tester can reveal the salt later to prove which value was removed. The findings cannot be recomputed from this copy.',
    original: { seal: manifest.seal, createdAt: manifest.createdAt, requestLog: manifest.requestLog, evidence: manifest.evidence },
    removed: secrets.map((s, i) => ({
      name: s.name,
      type: s.type,
      label: s.label,
      formsRemoved: needles.filter((n) => n.canary.name === s.name).length,
      occurrences: counts.get(s.name) ?? 0,
      commitment: sha256Hex(`${COMMITMENT_TAG}\n${salts[i]!.salt}\n${s.value}`),
    })),
    withheldFields,
    files: files
      .map((f) => ({ ...f, redactedSha256: f.withheld ? null : sha256Hex(readFileSync(path.join(out, f.path))) }))
      .sort((a, b) => a.path.localeCompare(b.path)),
  };
  writeFileSync(path.join(out, REDACTION_FILE), prettyCanonicalJson(record));

  const redactedRun = JSON.parse(readFileSync(path.join(out, PATHS.run), 'utf8')) as RunInfo;
  const sealed = writeManifest(out, redactedRun);
  writeFileSync(
    path.join(out, PATHS.seal),
    [
      `khara-check evidence seal (REDACTED COPY)`,
      ``,
      `  ${sealed.seal}`,
      ``,
      `Made from the original folder sealed as`,
      ``,
      `  ${manifest.seal}`,
      ``,
      `Removed: ${record.removed.map((r) => `${r.label} (${r.occurrences} places)`).join(', ')}.`,
      `Withheld: ${record.files.filter((f) => f.withheld).length} image files, ${withheldFields.length} request fields that could not be blanked in place.`,
      ``,
      `The first value seals this copy. The second is the seal of the original capture: if it was published`,
      `or timestamped on the day, it shows the copy comes from evidence that existed then.`,
      ``,
      `Check it:  khara-check verify <this folder> --seal ${manifest.seal}`,
      ``,
    ].join('\n'),
  );
  return { record, seal: sealed.seal, salts };
}

export function isRedacted(dir: string): boolean {
  return existsSync(path.join(dir, REDACTION_FILE));
}

export function readRedaction(dir: string): RedactionRecord {
  return JSON.parse(readFileSync(path.join(dir, REDACTION_FILE), 'utf8')) as RedactionRecord;
}
