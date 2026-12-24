// Agent identity: which parents are launchers (shells, npm...) to skip, and whether it survives upgrades
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isLauncher, stablePath, identifyAgent, baseOf } from '../connector/agent.js';
const results = [];
const check = (name, ok, extra = '') => { results.push(ok); console.log(ok ? 'PASS' : 'FAIL', name, extra); };
const p = (comm, args = comm) => ({ base: baseOf(comm), args });

check('shell', isLauncher(p('/bin/zsh', '/bin/zsh -c x')) && isLauncher(p('-zsh')));
check('npx executable', isLauncher(p('/usr/local/bin/npx')));
check('node running npm-cli.js', isLauncher(p('node', 'node /opt/homebrew/lib/node_modules/npm/bin/npm-cli.js run x')));
check('npm with a rewritten process title (npm run x)', isLauncher(p('npm run who', 'npm run who')));
check('npx with a rewritten process title (npm exec x)', isLauncher(p('npm exec chrome-bridge', 'npm exec chrome-bridge')));
check('real agents are not launchers', !isLauncher(p('claude', 'claude --x')) && !isLauncher(p('node', 'node /path/to/my-agent.js')));

check('Windows shells are launchers', ['cmd.exe', 'powershell.exe', 'pwsh.exe', 'C:\\Windows\\System32\\CMD.EXE'].every((c) => isLauncher(p(c))));
check('Windows: node running npx-cli.js (path with spaces)', isLauncher(p('node.exe', '"C:\\Program Files\\nodejs\\node.exe" "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npx-cli.js" x')));
check('Windows: real agents are not launchers', !isLauncher(p('claude.exe', '"C:\\Users\\a b\\.local\\bin\\claude.exe"')) && !isLauncher(p('node.exe', 'node "C:\\my agent\\cli.js"')));

const same = (a, b) => stablePath(a) === stablePath(b);
// macOS identifies agents by signature, so paths are left alone there
if (process.platform !== 'darwin') {
  check('path identity survives a Claude upgrade', same('/home/u/.local/share/claude/versions/2.1.355', '/home/u/.local/share/claude/versions/2.2.0'));
  check('also when replaced while running (deleted)', same('/home/u/.local/share/claude/versions/2.1.355 (deleted)', '/home/u/.local/share/claude/versions/2.2.0'));
  check('survives switching Node versions in nvm', same('/home/u/.nvm/versions/node/v24.1.0/lib/node_modules/x/cli.js', '/home/u/.nvm/versions/node/v26.0.1/lib/node_modules/x/cli.js'));
  check('same for Windows paths', same('C:\\Users\\u\\app\\1.2.3\\agent.exe', 'C:\\Users\\u\\app\\1.10.0\\agent.exe'));
}
check('different programs stay different', !same('/opt/a/1.0.0/agent', '/opt/b/1.0.0/agent') && !same('/opt/a/agent', '/opt/a/agent2') && stablePath('/opt/python3.11/x') === '/opt/python3.11/x');

const me = await identifyAgent();
check('identifies the program that started this test', !!me?.id && !!me.label && ['signed', 'path'].includes(me.strength), JSON.stringify(me));

// Real programs around the connector. macOS goes by signature first, so these only apply elsewhere
if (process.platform !== 'darwin') {
  const dir = mkdtempSync(join(tmpdir(), 'cb-'));
  const file = (name, text) => { writeFileSync(join(dir, name), text, { mode: 0o755 }); return join(dir, name); };
  const run = (cmd, ...args) => { try { return execFileSync(cmd, args, { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch { return ''; } };
  const who = file('who.mjs', `import { identifyAgent } from '${new URL('../connector/agent.js', import.meta.url).href}'; console.log((await identifyAgent())?.id);`);
  const isFile = (id, name) => id.toLowerCase().endsWith(name);

  const py = (n) => file(n, `#!/usr/bin/env python3\nimport subprocess\nsubprocess.run([${JSON.stringify(process.execPath)}, ${JSON.stringify(who)}])\n`);
  const python = ['python3', 'python'].find((c) => run(c, '-c', 'print(1)') === '1');
  if (python) {
    const ids = [run(python, py('a.py')), run(python, '-X', 'utf8', py('b.py')), run(python, '-m', 'a')];
    check('Python agents are told apart by their script', isFile(ids[0], 'a.py') && isFile(ids[1], 'b.py') && ids[2] === 'path:a', ids.join(' '));
    if (process.platform === 'linux') check('also when started directly', isFile(run(py('agent')), '/agent'), run(join(dir, 'agent')));
  }
  if (process.platform === 'linux') {
    const titled = (t) => run('node', file(t + '.mjs', `import { execFileSync } from 'node:child_process'; process.title = '${t}'; console.log(execFileSync(process.execPath, ['${who}']).toString());`));
    check('Node agents with their own process title too', titled('one') !== titled('two') && titled('one').endsWith('#one'), titled('one'));
    // A shell script's process is named after the script, but it is still a shell
    const id = run(file('wrapper', `#!/bin/bash\n"${process.execPath}" "${who}"\ntrue\n`));
    check('a shell script around the connector is skipped', id.endsWith('test/agent.test.mjs'), id);
  }
  rmSync(dir, { recursive: true });
}
console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
