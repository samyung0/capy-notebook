import type { QuickJSContext, QuickJSHandle } from 'quickjs-emscripten-core';
import { CONSOLE_UNITS, withConsole } from './console';
import { PREVIEW_LIMIT, printedRow } from './output';
import type { RunResult } from './run';

// A Node-shaped layer written over QuickJS (Epo 2026-12-14): a program reads
// the test's input on standard input and what it prints is its answer. The
// modules are the list Epo chose: readline, readline/promises, fs for
// standard input and output only, process, events, util, os and timers.
// Everything runs in the guest, inside its memory and time limits; the host
// only turns the event loop and reads three strings at the end.
function prelude(input: string) {
  return `(() => {
  const OUT = ${2 * PREVIEW_LIMIT + 1}, ERR = ${CONSOLE_UNITS};
  const input = ${JSON.stringify(input)};
  let out = '', err = '', exit = null, crash;
  const stringify = JSON.stringify;
  class Exit extends Error {}
  // QuickJS reports no unhandled rejection. A callback this layer runs
  // (timer, listener, nextTick, question) whose promise rejects is one.
  const watch = (v) => {
    if (v && typeof v.then === 'function') v.then(undefined, (e) => { if (crash === undefined && !(e instanceof Exit)) crash = String(e); });
    return v;
  };
  const put = (fd, s) => {
    if (exit !== null) return;
    s = String(s);
    if (fd === 2) { if (err.length < ERR) err += s.slice(0, ERR - err.length); }
    else if (out.length < OUT) out += s.slice(0, OUT - out.length);
  };

  // console.log as Node prints it, on one line: Node wraps long objects.
  const quote = (s) => "'" + s.replace(/\\\\/g, '\\\\\\\\').replace(/'/g, "\\\\'").replace(/\\n/g, '\\\\n') + "'";
  const inspect = (v, depth, seen, top) => {
    if (typeof v === 'string') return top ? v : quote(v);
    if (Object.is(v, -0)) return '-0';
    if (typeof v === 'bigint') return v + 'n';
    if (typeof v === 'symbol') return v.toString();
    if (typeof v === 'function') return '[Function' + (v.name ? ': ' + v.name : ' (anonymous)') + ']';
    if (v === null || typeof v !== 'object') return String(v);
    if (v instanceof Error) return v.stack ? String(v) + '\\n' + String(v.stack).trimEnd() : String(v);
    if (seen.includes(v)) return '[Circular *1]';
    if (v instanceof Date) return isNaN(v) ? 'Invalid Date' : v.toISOString();
    if (v instanceof RegExp) return String(v);
    const list = Array.isArray(v), map = v instanceof Map, set = v instanceof Set;
    if (depth < 0) return list ? '[Array]' : '[' + (v.constructor && v.constructor.name || 'Object') + ']';
    const next = [...seen, v], more = (x) => inspect(x, depth - 1, next, false);
    const wrap = (open, items, close) => items.length ? open + ' ' + items.join(', ') + ' ' + close : open + close;
    if (list) return wrap('[', v.map(more), ']');
    if (map) return wrap('Map(' + v.size + ') {', [...v].map(([k, x]) => more(k) + ' => ' + more(x)), '}');
    if (set) return wrap('Set(' + v.size + ') {', [...v].map(more), '}');
    const name = v.constructor && v.constructor !== Object ? v.constructor.name + ' ' : '';
    return name + wrap('{', Object.keys(v).map((k) => (/^[A-Za-z_$][\\w$]*$/.test(k) ? k : quote(k)) + ': ' + more(v[k])), '}');
  };
  const show = (v, top) => inspect(v, 2, [], top);
  const format = (...args) => {
    let rest = args, head = '';
    if (typeof args[0] === 'string' && args.length > 1) {
      let i = 1;
      head = args[0].replace(/%[sdifjoO%]/g, (spec) => {
        if (spec === '%%') return '%';
        if (i >= args.length) return spec;
        const v = args[i++];
        if (spec === '%s') return typeof v === 'object' && v !== null ? show(v, false) : String(v);
        if (spec === '%d') return typeof v === 'bigint' ? v + 'n' : String(Number(v));
        if (spec === '%i') return String(parseInt(v, 10));
        if (spec === '%f') return String(parseFloat(v));
        if (spec === '%j') { try { return JSON.stringify(v); } catch { return '[Circular]'; } }
        return show(v, false);
      });
      rest = [head, ...args.slice(i)];
    }
    return rest.map((a) => show(a, true)).join(' ');
  };

  // Timers on a clock of their own: a wait costs no real time.
  let seq = 0, now = 0;
  const timers = new Map();
  const timer = (fn, ms, args, repeat) => {
    const wait = Math.max(repeat ? 1 : 0, Number(ms) || 0), id = ++seq;
    timers.set(id, { args, at: now + wait, fn, id, repeat, wait });
    return id;
  };
  const soon = (fn) => timer(fn, 0, [], false);
  const clear = (id) => { timers.delete(id); };
  const g = globalThis;
  g.setTimeout = (fn, ms, ...a) => timer(fn, ms, a, false);
  g.setInterval = (fn, ms, ...a) => timer(fn, ms, a, true);
  g.setImmediate = (fn, ...a) => timer(fn, 0, a, false);
  g.clearTimeout = g.clearInterval = g.clearImmediate = clear;
  g.queueMicrotask = (fn) => { Promise.resolve().then(() => watch(fn())); };

  class EventEmitter {
    constructor() { this._e = new Map(); }
    on(n, f) { const l = this._e.get(n); if (l) l.push(f); else this._e.set(n, [f]); if (this._listen) this._listen(n); return this; }
    addListener(n, f) { return this.on(n, f); }
    once(n, f) { const g = (...a) => { this.off(n, g); f.apply(this, a); }; return this.on(n, g); }
    off(n, f) { const l = this._e.get(n); if (l) this._e.set(n, l.filter((x) => x !== f)); return this; }
    removeListener(n, f) { return this.off(n, f); }
    removeAllListeners(n) { if (n === undefined) this._e.clear(); else this._e.delete(n); return this; }
    emit(n, ...a) { const l = this._e.get(n); if (!l || !l.length) return false; for (const f of [...l]) watch(f.apply(this, a)); return true; }
    listenerCount(n) { return (this._e.get(n) || []).length; }
  }
  EventEmitter.EventEmitter = EventEmitter;

  // Standard input: the whole of the test's input as one chunk, then the
  // end. A readline interface reads the same input beside it, as in Node.
  class Stdin extends EventEmitter {
    constructor() { super(); this.isTTY = false; this.fd = 0; this._read = false; this._going = false; }
    _listen(n) {
      if (this._going || (n !== 'data' && n !== 'end' && n !== 'readable' && n !== 'close')) return;
      this._going = true;
      soon(() => {
        this.emit('readable');
        if (input && !this._read) this.emit('data', input);
        this._read = true;
        this.emit('readable');
        this.emit('end');
        this.emit('close');
      });
    }
    setEncoding() { return this; }
    resume() { return this; }
    pause() { return this; }
    read() { if (this._read) return null; this._read = true; return input || null; }
    [Symbol.asyncIterator]() {
      let done = this._read || !input;
      this._read = true;
      return { next: async () => done ? { done: true, value: undefined } : ((done = true), { done: false, value: input }) };
    }
  }
  const stream = (fd) => ({ end() {}, fd, isTTY: false, on() { return this; }, once() { return this; }, write: (s) => (put(fd, s), true) });
  const process = Object.assign(new EventEmitter(), {
    argv: ['node', '/app/main.js'], cwd: () => '/app', env: {}, exitCode: undefined,
    exit(code) { exit = Number(code === undefined ? process.exitCode || 0 : code) || 0; throw new Exit('exit'); },
    hrtime: Object.assign(() => [0, 0], { bigint: () => 0n }),
    memoryUsage: () => ({ heapUsed: 0, rss: 0 }),
    nextTick: (fn, ...a) => { Promise.resolve().then(() => watch(fn(...a))); },
    pid: 1, platform: 'linux', stderr: stream(2), stdin: new Stdin(), stdout: stream(1),
    uptime: () => 0, version: 'v20.0.0', versions: { node: '20.0.0' },
  });
  g.process = process;
  g.global = g;
  const line = (fd) => (...a) => put(fd, format(...a) + '\\n');
  g.console = { debug: line(1), error: line(2), info: line(1), log: line(1), table: line(1), trace: line(2), warn: line(2) };

  // readline over the same input, line by line.
  const rows = () => { const l = input.split(/\\r?\\n/); if (l.length && l[l.length - 1] === '') l.pop(); return l; };
  class Interface extends EventEmitter {
    constructor(options) { super(); this._out = options && options.output; this._rows = rows(); this._at = 0; this._closed = false; this._started = false; }
    _listen(n) { if ((n === 'line' || n === 'close') && !this._started) { this._started = true; soon(() => this._pump()); } }
    _pump() {
      while (!this._closed && this._at < this._rows.length && this.listenerCount('line')) this.emit('line', this._rows[this._at++]);
      if (this._at >= this._rows.length) this.close();
    }
    question(query, options, done) {
      if (typeof options === 'function') done = options;
      // The prompt goes to the interface's output, as in Node: none, none.
      if (this._out && typeof this._out.write === 'function') this._out.write(query);
      if (this._at < this._rows.length) { const row = this._rows[this._at++]; soon(() => done(row)); }
      else soon(() => this.close());
    }
    setPrompt() {} prompt() {} write() {}
    pause() { return this; }
    resume() { return this; }
    close() { if (this._closed) return; this._closed = true; this.emit('close'); }
    [Symbol.asyncIterator]() {
      const end = () => (this.close(), { done: true, value: undefined });
      return { next: async () => this._closed || this._at >= this._rows.length ? end() : { done: false, value: this._rows[this._at++] }, return: async () => end() };
    }
  }
  // createInterface(options) or createInterface(input, output).
  const open = (a, b) => new Interface(a && (a.input || a.output) ? a : { input: a, output: b });
  const promised = (a, b) => { const rl = open(a, b); rl.question = (q) => new Promise((done) => Interface.prototype.question.call(rl, q, done)); return rl; };
  const readline = { Interface, createInterface: open, promises: { Interface, createInterface: promised } };
  const refuse = (code, what, path) => { const e = new Error(code + ': ' + what + ", open '" + path + "'"); e.code = code; throw e; };
  const fs = {
    existsSync: (p) => p === '/dev/stdin',
    readFileSync(p, options) {
      if (p !== 0 && p !== '/dev/stdin') refuse('ENOENT', 'no such file or directory', p);
      const encoding = typeof options === 'string' ? options : options && options.encoding;
      return encoding ? input : { length: input.length, toString: () => input };
    },
    writeFileSync(p, s) { if (p === 1 || p === '/dev/stdout') put(1, s); else if (p === 2 || p === '/dev/stderr') put(2, s); else refuse('EACCES', 'permission denied', p); },
    writeSync(fd, s) { put(fd === 2 ? 2 : 1, s); return String(s).length; },
  };
  const util = {
    format,
    inherits(child, parent) { Object.setPrototypeOf(child.prototype, parent.prototype); },
    inspect: (v) => show(v, false),
    promisify: (f) => (...a) => new Promise((yes, no) => f(...a, (e, v) => (e ? no(e) : yes(v)))),
  };
  const os = { EOL: '\\n', cpus: () => [], freemem: () => 0, homedir: () => '/app', hostname: () => 'capy', platform: () => 'linux', tmpdir: () => '/tmp', totalmem: () => 0 };
  const modules = {
    events: EventEmitter, fs, os, process, readline, 'readline/promises': readline.promises,
    timers: { clearImmediate: clear, clearInterval: clear, clearTimeout: clear, setImmediate: g.setImmediate, setInterval: g.setInterval, setTimeout: g.setTimeout },
    util,
  };
  g.require = (name) => {
    const key = String(name).replace(/^node:/, '');
    if (Object.prototype.hasOwnProperty.call(modules, key)) return modules[key];
    const e = new Error("Cannot find module '" + name + "'");
    e.code = 'MODULE_NOT_FOUND';
    throw e;
  };
  g.module = { exports: {} };
  g.exports = g.module.exports;
  return {
    // Whether the program has ended: process.exit, also when caught, or a
    // rejection nothing handled.
    exited: () => exit !== null || crash !== undefined,
    read: () => stringify([out, err, exit === null ? Number(process.exitCode) || 0 : exit, crash === undefined ? null : crash, exit !== null]),
    // Runs the next due timer. False once none is left.
    tick() {
      let next;
      for (const t of timers.values()) if (!next || t.at < next.at || (t.at === next.at && t.id < next.id)) next = t;
      if (!next) return false;
      now = Math.max(now, next.at);
      if (next.repeat) next.at = now + next.wait; else timers.delete(next.id);
      watch(next.fn(...next.args));
      return true;
    },
  };
})()`;
}

// The layer's modules as ES modules (Epo 2026-12-14): each is the object
// `require` gives, as the default export, with these names beside it.
const named: Record<string, string[]> = {
  events: ['EventEmitter'],
  fs: ['existsSync', 'readFileSync', 'writeFileSync', 'writeSync'],
  os: ['EOL', 'homedir', 'hostname', 'platform', 'tmpdir'],
  process: [
    'argv',
    'cwd',
    'env',
    'exit',
    'nextTick',
    'stderr',
    'stdin',
    'stdout',
  ],
  readline: ['Interface', 'createInterface', 'promises'],
  'readline/promises': ['Interface', 'createInterface'],
  timers: [
    'clearImmediate',
    'clearInterval',
    'clearTimeout',
    'setImmediate',
    'setInterval',
    'setTimeout',
  ],
  util: ['format', 'inherits', 'inspect', 'promisify'],
};
function load(name: string) {
  const key = name.startsWith('node:') ? name.slice(5) : name;
  if (!Object.hasOwn(named, key))
    return { error: new Error("Cannot find module '" + name + "'") };
  return `const m = require(${JSON.stringify(key)});
export default m;
export const { ${named[key].join(', ')} } = m;`;
}
// A file with an import or export statement is a module, as Node reads an
// .mjs file; any other stays a script, where sloppy code still runs.
const moduleSyntax =
  /^\s*(?:import\s*[*{'"]|import\s+[\w$]|export\s*[*{]|export\s+[\w$])/m;

/** Runs one program in a fresh context whose limits the caller has set, to
 * the end of its event loop or `deadline`. */
export function runNode(
  vm: QuickJSContext,
  source: string,
  input: string,
  deadline: number,
  debug: boolean
): RunResult {
  const hooks = vm.unwrapResult(vm.evalCode(prelude(input), 'node.js'));
  // Every name as given: a module has no folder to be relative to.
  vm.runtime.setModuleLoader(load, (_, name) => name);
  try {
    const call = (name: 'exited' | 'read' | 'tick') =>
      vm.getProp(hooks, name).consume((fn) => vm.callFunction(fn, hooks));
    const exited = () => {
      const result = call('exited');
      if (!result.error)
        return result.value.consume((value) => vm.dump(value) === true);
      result.error.dispose();
      return false;
    };
    let failure: string | undefined;
    // An error ends the program, as Node ends on an uncaught one. Past the
    // deadline every error is the interrupt.
    const fail = (error: QuickJSHandle) => {
      const text = error.consume((handle) => vm.getString(handle));
      if (Date.now() < deadline && !exited()) failure = text.slice(0, 240);
    };
    const first = vm.evalCode(source, 'main.js', {
      type: moduleSyntax.test(source) ? 'module' : 'global',
    });
    if (first.error) fail(first.error);
    // The loop: promise jobs first, then one timer, until neither is left.
    while (failure === undefined && Date.now() < deadline && !exited()) {
      const jobs = vm.runtime.executePendingJobs(256);
      if (jobs.error) {
        fail(jobs.error);
        break;
      }
      if (vm.runtime.hasPendingJob()) continue;
      const tick = call('tick');
      if (tick.error) fail(tick.error);
      else if (
        !tick.value.consume((value) => vm.dump(value) === true) &&
        !vm.runtime.hasPendingJob()
      )
        break;
    }
    // A file ending in `main();` leaves that call's promise, a module its
    // own: a rejection there is the uncaught error.
    let rejected: string | undefined;
    if (!first.error) {
      const last = first.value.consume((value) => vm.getPromiseState(value));
      if (last.type === 'rejected')
        rejected = last.error
          .consume((handle) => vm.getString(handle))
          .slice(0, 240);
      else if (last.type === 'fulfilled' && !last.notAPromise)
        last.value.dispose();
    }
    // A job that hung to the interrupt leaves no error behind: the clock
    // says so. Nothing in the guest can be read past the deadline.
    if (Date.now() >= deadline) return { error: 'timeout', output: null };
    const read = call('read');
    if (read.error) {
      read.error.dispose();
      return { error: 'exception', output: null };
    }
    const [out, err, code, crash, left]: [
      string,
      string,
      number,
      string | null,
      boolean,
    ] = JSON.parse(read.value.consume((text) => vm.getString(text)));
    // process.exit ends the program whatever was still pending.
    const error = left
      ? undefined
      : (failure ?? crash?.slice(0, 240) ?? rejected);
    const row = printedRow(
      out,
      error ?? (code ? 'exit code ' + code : undefined)
    );
    return debug ? withConsole(row, err) : row;
  } catch {
    // A program that broke the guest's own globals.
    return { error: 'exception', output: null };
  } finally {
    hooks.dispose();
  }
}
