// For tests: starts the connector as "another agent" (its parent is this script, not the main test process)
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const p = spawn('node', [fileURLToPath(new URL('../connector/index.js', import.meta.url))], { stdio: 'inherit' });
p.on('exit', (c) => process.exit(c ?? 0));
process.stdin.on('end', () => p.kill());
