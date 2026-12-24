// Identifies the agent that started this connector, and reads/writes its long-term credentials.
//
// Identity (macOS): walk up the parent processes, skipping layers like shell/npx, to the agent process and verify
// the signature of that running process with codesign: team ID + identifier. It survives agent upgrades. If other
// software starts the connector, that software is the parent, its signature differs and it gets no paired credentials.
// Agents without a signature (e.g. CLIs running on node) fall back to the path of the executable / script.
// Identity (Windows): same idea, from the executable's Authenticode signature: publisher + program name.
// Identity (Linux): no code signing, so always the path, ignoring version numbers in it.
// When identification fails (e.g. the parent is gone): returns null and the caller uses an identity for this process only.
//
// Credentials: in the Keychain on macOS (written through `security -i` on stdin, so not in the process arguments),
// elsewhere in .config/chrome-bridge/agents/*.json in the home folder, readable only by the user.

import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const run = (cmd, args, opts) =>
  new Promise((resolve) =>
    execFile(cmd, args, { timeout: 5000, ...opts }, (e, stdout, stderr) => resolve({ ok: !e, stdout: String(stdout), stderr: String(stderr) }))
  );

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'fish', 'env', 'timeout', 'nohup', 'cmd', 'powershell', 'pwsh']);
const NODE_LIKE = new Set(['node', 'bun', 'deno']);
const INTERPRETER = /^(node|bun|deno|python[\d.]*w?)$/i;
const NODE_WRAPPERS = /(^|[\\/])(npx|npm|pnpm|yarn|bunx|npx-cli\.js|npm-cli\.js)$/;
const SERVICE = 'chrome-bridge';

// Program name without its folder, a login shell's "-" prefix or Windows' .exe
export const baseOf = (comm) => comm.replace(/^.*[\\/]/, '').replace(/^-/, '').replace(/^(.*)\.exe$/i, (_, n) => n.toLowerCase());

async function proc(pid) {
  const r = await run('ps', ['-o', 'ppid=,comm=', '-p', String(pid)]);
  const m = r.stdout.trim().match(/^(\d+)\s+(.*)$/);
  if (!m) return null;
  const args = (await run('ps', ['-o', 'args=', '-p', String(pid)])).stdout.trim();
  // On Linux, recent Node versions report the thread name "MainThread"; the real name starts the command line
  const comm = m[2] === 'MainThread' ? args.split(/\s+/)[0] : m[2];
  // The process of a shell or Python script is named after the script: go by the program running it
  const exe = process.platform === 'linux' ? baseOf((await exePath(pid)) || '') : '';
  return { pid, ppid: Number(m[1]), base: SHELLS.has(exe) || exe.startsWith('python') ? exe : baseOf(comm), args };
}

// Windows has no ps and PowerShell starts slowly, so fetch the whole parent chain in one go.
// Pids get reused after a parent exits: one that started later than its child is not the real parent.
const WIN_CHAIN = `
$p = Get-CimInstance Win32_Process -Filter "ProcessId=$env:CB_PID"
$out = @()
for ($i = 0; $i -lt 8 -and $p; $i++) {
  $born = $p.CreationDate
  $p = Get-CimInstance Win32_Process -Filter "ProcessId=$($p.ParentProcessId)"
  if (-not $p -or $p.CreationDate -gt $born) { break }
  $out += @{ pid = $p.ProcessId; name = $p.Name; exe = $p.ExecutablePath; args = $p.CommandLine }
}
ConvertTo-Json -Compress @($out)`;

const WIN_SIGNER = `
$s = Get-AuthenticodeSignature -LiteralPath $env:CB_EXE
if ($s.Status -eq 'Valid') { $s.SignerCertificate.GetNameInfo('SimpleName', $false) }`;

async function powershell(script, vars) {
  // Under PowerShell 7, the inherited PSModulePath keeps the built-in 5.1 from finding its modules
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toLowerCase() !== 'psmodulepath'));
  const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const utf8 = '[Console]::OutputEncoding = [Text.Encoding]::UTF8\n';
  const r = await run(exe, ['-NoProfile', '-NonInteractive', '-Command', utf8 + script], { timeout: 30000, windowsHide: true, env: { ...env, ...vars } });
  return r.stdout.trim();
}

// From the parent process upwards
async function* ancestors() {
  if (process.platform === 'win32') {
    const chain = JSON.parse((await powershell(WIN_CHAIN, { CB_PID: String(process.pid) })) || '[]');
    for (const p of chain) yield { ...p, args: p.args || '', base: baseOf(p.name) };
    return;
  }
  for (let p = await proc(process.ppid); p; p = p.ppid > 1 ? await proc(p.ppid) : null) yield p;
}

// The script an interpreter runs: the first argument that isn't an option or an option's value
function scriptOf(args) {
  const parts = (args.match(/"[^"]*"|\S+/g) || []).slice(1).map((a) => a.replace(/^"(.*)"$/, '$1'));
  return parts.find((a, i) => !a.startsWith('-') && !/^-([XWr]|-require|-import)$/.test(parts[i - 1])) || '';
}

async function codesignOf(pid) {
  const verify = await run('codesign', ['--verify', String(pid)]);
  if (!verify.ok) return null;
  const d = await run('codesign', ['-dv', '--verbose=2', String(pid)]);
  const out = d.stderr;
  const get = (k) => out.match(new RegExp('^' + k + '=(.*)$', 'm'))?.[1];
  const team = get('TeamIdentifier');
  const identifier = get('Identifier');
  if (!team || team === 'not set' || !identifier) return null;
  const org = out.match(/^Authority=Developer ID Application: (.*?) \(/m)?.[1] || out.match(/^Authority=Apple Development: (.*?) \(/m)?.[1];
  return { team, identifier, org };
}

// Launchers: shells, npx/npm etc. npm changes the process title to "npm run x" / "npm exec x", so go by the first word
export function isLauncher(p) {
  const first = p.base.split(/\s+/)[0];
  const viaNodeWrapper = NODE_LIKE.has(first) && NODE_WRAPPERS.test(scriptOf(p.args));
  return SHELLS.has(first) || viaNodeWrapper || NODE_WRAPPERS.test(first);
}

// An upgrade only changes the version and must not look like a new agent: versions in a path become *. macOS relies on signatures.
export function stablePath(f) {
  if (process.platform === 'darwin') return f;
  const s = f.replace(/ \(deleted\)$/, '').replace(/(^|[\\/@])v?\d+(\.\d+)+[^\\/]*(?=[\\/]|$)/g, '$1*');
  return process.platform === 'win32' ? s.toLowerCase() : s;
}

export async function identifyAgent() {
  let p = null;
  let hops = 0;
  for await (const a of ancestors()) {
    p = isLauncher(a) ? null : a;
    if (p || ++hops >= 6) break;
  }
  if (!p || p.pid <= 1) return null;

  if (process.platform === 'darwin') {
    const sig = await codesignOf(p.pid);
    // If the parent exited during verification its pid may have been reused: confirm the chain still holds
    if (process.ppid === 1) return null;
    if (sig) {
      return {
        id: `codesign:${sig.team}:${sig.identifier}`,
        label: sig.org ? `${sig.identifier} · ${sig.org}` : sig.identifier,
        strength: 'signed',
      };
    }
  }

  if (INTERPRETER.test(p.base)) {
    const script = scriptOf(p.args);
    if (script) {
      const real = await fs.realpath(script).catch(() => script);
      return { id: `path:${stablePath(real)}`, label: `${path.basename(real)} (${p.base}, unsigned)`, strength: 'path' };
    }
  }
  const exe = p.exe || (await exePath(p.pid));
  if (!exe) return null;
  if (process.platform === 'win32') {
    const signer = await powershell(WIN_SIGNER, { CB_EXE: exe });
    if (signer) return { id: `authenticode:${signer}:${p.base}`, label: `${p.base} · ${signer}`, strength: 'signed' };
  }
  // Script unknown (e.g. the process changed its title): at least don't share one identity per interpreter
  const title = INTERPRETER.test(baseOf(exe)) ? '#' + p.args.split(/\s+/)[0] : '';
  return { id: `path:${stablePath(exe)}${title}`, label: `${p.base} (unsigned)`, strength: 'path' };
}

async function exePath(pid) {
  if (process.platform === 'linux') return fs.readlink(`/proc/${pid}/exe`).catch(() => null);
  const r = await run('lsof', ['-a', '-p', String(pid), '-d', 'txt', '-Fn']);
  return r.stdout.split('\n').find((l) => l.startsWith('n'))?.slice(1) || null;
}

// ---------------- Credential storage ----------------

const account = (agentId) => createHash('sha256').update(agentId).digest('hex').slice(0, 32);
const fileOf = (agentId) => path.join(os.homedir(), '.config', 'chrome-bridge', 'agents', account(agentId) + '.json');

export async function loadCredential(agentId) {
  try {
    if (process.platform === 'darwin') {
      const r = await run('security', ['find-generic-password', '-s', SERVICE, '-a', account(agentId), '-w']);
      if (!r.ok) return null;
      return JSON.parse(Buffer.from(r.stdout.trim(), 'base64').toString());
    }
    return JSON.parse(await fs.readFile(fileOf(agentId), 'utf8'));
  } catch {
    return null;
  }
}

export async function saveCredential(agentId, cred) {
  const json = JSON.stringify(cred);
  if (process.platform === 'darwin') {
    const value = Buffer.from(json).toString('base64'); // base64 has no spaces or quotes, so nothing to escape
    const label = 'Chrome Bridge agent key';
    const cmd = `add-generic-password -U -s ${SERVICE} -a ${account(agentId)} -l "${label}" -j "${agentId.replace(/"/g, '')}" -w ${value}\n`;
    await new Promise((resolve, reject) => {
      const p = spawn('security', ['-i'], { stdio: ['pipe', 'ignore', 'pipe'] });
      let err = '';
      p.stderr.on('data', (d) => (err += d));
      p.on('exit', (code) => (code === 0 && !err.trim() ? resolve() : reject(new Error('Could not write to the Keychain: ' + err.trim()))));
      p.stdin.end(cmd);
    });
    return;
  }
  const f = fileOf(agentId);
  await fs.mkdir(path.dirname(f), { recursive: true, mode: 0o700 });
  await fs.writeFile(f, json, { mode: 0o600 });
}
