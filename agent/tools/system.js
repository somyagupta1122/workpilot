'use strict';
// Allow-listed development/terminal tool. No shell, no arbitrary commands.
const { execFile } = require('child_process');

const chk = (name, pass, detail) => ({ name, pass: !!pass, detail: String(detail ?? '') });
const exec = (args, cwd) => new Promise(resolve =>
  execFile(process.execPath, args, { cwd, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, timeout: 15000, windowsHide: true, maxBuffer: 200000 }, (err, stdout, stderr) =>
    resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout), stderr: String(stderr), timedOut: !!(err && err.killed) })));

const tools = [{
  name: 'dev.run', category: 'terminal', risk: 'exec',
  description: 'Run an allow-listed development command with Node (no shell): "node --version" or "node --check <file>" (syntax check of a JS file in a granted folder). Needs separate approval each time.',
  args: { command: { type: 'string', required: true, max: 300 } },
  describe: a => `Run: ${a.command}`,
  async run(a, ctx) {
    const cmd = a.command.trim();
    let r, kind;
    if (cmd === 'node --version') { kind = 'version'; r = await exec(['--version'], ctx.perms.workspace); }
    else if (/^node --check\s+\S.*$/.test(cmd)) { kind = 'check'; const file = ctx.perms.resolve(cmd.replace(/^node --check\s+/, '').replace(/^["']|["']$/g, '')); r = await exec(['--check', file], ctx.perms.workspace); }
    else throw new Error('Command is not on the allow-list (allowed: "node --version", "node --check <file>")');
    return { summary: `exit code ${r.code}${r.stderr ? ' — ' + r.stderr.trim().split('\n')[0].slice(0, 160) : ''}`, data: { command: cmd, kind, ...r } };
  },
  async verify(a, r) {
    if (r.data.kind === 'version') return { status: r.data.stdout.trim() === process.version ? 'VERIFIED' : 'FAILED', checks: [chk('Reported version matches the running Node runtime', r.data.stdout.trim() === process.version, r.data.stdout.trim())] };
    const ok = r.data.code === 0 && !r.data.timedOut;
    return { status: ok ? 'VERIFIED' : 'FAILED', checks: [chk('Syntax check exited with code 0', ok, `exit ${r.data.code}${r.data.stderr ? ': ' + r.data.stderr.trim().split('\n')[0].slice(0, 160) : ''}`)] };
  },
}];
module.exports = { tools };
