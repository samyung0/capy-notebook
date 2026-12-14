// The pinned TeaVM build leaves out `unreachable` after a loop that never
// exits and changes nothing, such as `while (true) {}`. The function then ends
// without its return value and the browser refuses the whole module, so the
// program could neither run nor time out. Find those functions and end them
// with a trap that is never reached; every case then runs to its own result.

type Span = { from: number; to: number };
const CODE = 10;
// A body of no locals that only traps: valid for any signature.
const TRAP = Uint8Array.of(0x00, 0x00, 0x0b);

function read(bytes: Uint8Array, at: number): [value: number, next: number] {
  let value = 0;
  let next = at;
  for (let shift = 1; ; shift *= 128) {
    const byte = bytes[next++];
    value += (byte & 127) * shift;
    if (byte < 128) return [value, next];
  }
}
function write(value: number) {
  const out: number[] = [];
  let rest = value;
  for (; rest > 127; rest = Math.floor(rest / 128))
    out.push((rest % 128) | 128);
  return [...out, rest];
}

function codeSection(bytes: Uint8Array) {
  let at = 8;
  while (at < bytes.length) {
    const [size, start] = read(bytes, at + 1);
    if (bytes[at] === CODE) {
      const bodies: Span[] = [];
      let [count, next] = read(bytes, start);
      for (; count > 0; count--) {
        const [length, from] = read(bytes, next);
        next = from + length;
        bodies.push({ from, to: next });
      }
      return { bodies, from: at, to: start + size };
    }
    at = start + size;
  }
  throw new Error('Java module has no code');
}

export async function compileJava(bytes: Uint8Array<ArrayBuffer>) {
  const compile = (module: Uint8Array<ArrayBuffer>) =>
    WebAssembly.compile(module, { builtins: ['js-string'] });
  try {
    return await compile(bytes);
  } catch (error) {
    if (!(error instanceof WebAssembly.CompileError)) throw error;
  }
  const code = codeSection(bytes);
  const swap = (body: (index: number, original: Uint8Array) => Uint8Array) => {
    const parts = code.bodies.flatMap(({ from, to }, index) => {
      const next = body(index, bytes.subarray(from, to));
      return [Uint8Array.from(write(next.length)), next];
    });
    parts.unshift(Uint8Array.from(write(code.bodies.length)));
    const size = parts.reduce((sum, part) => sum + part.length, 0);
    parts.unshift(
      bytes.subarray(0, code.from),
      Uint8Array.from([CODE, ...write(size)])
    );
    parts.push(bytes.subarray(code.to));
    const module = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
    let at = 0;
    for (const part of parts) {
      module.set(part, at);
      at += part.length;
    }
    return module;
  };
  const valid = (module: Uint8Array<ArrayBuffer>) =>
    compile(module).then(
      () => true,
      () => false
    );
  // Functions validate one by one: keep a range, trap the rest, and halve.
  const keeps = (from: number, to: number) =>
    valid(swap((i, body) => (i >= from && i < to ? body : TRAP)));
  if (!(await keeps(0, 0))) throw new Error('Java module is invalid');
  const broken = new Set<number>();
  async function search(from: number, to: number) {
    if (await keeps(from, to)) return;
    if (to - from === 1) {
      broken.add(from);
      return;
    }
    const middle = (from + to) >> 1;
    await search(from, middle);
    await search(middle, to);
  }
  await search(0, code.bodies.length);
  return compile(
    swap((i, body) =>
      broken.has(i)
        ? // `unreachable` before the function's final `end`.
          Uint8Array.of(...body.subarray(0, -1), 0x00, 0x0b)
        : body
    )
  );
}
