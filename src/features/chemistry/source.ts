const SDF_END = /^\$\$\$\$[ \t]*$/m;
const MOL_END = /^M {2}END[ \t]*$/m;
const SERIAL = /^\d{1,5}$/;
const PRINTABLE = /^[\x20-\x7e]+$/;
const ELEMENT = /^[A-Z][a-z]?$/;
const BOND = /^[1-4]$/;
const SMILES = /^[!-~]+$/;
// Only the coordinates and bonds travel with a shared model. Never carry a
// file name, SDF properties or PDB header into the document.
export const SOURCE_LIMIT = 128 * 1024;
export const FORMATS = '.smi,.smiles,.mol,.sdf,.pdb';
export const MAX_DRAWING_ATOMS = 100;
export type Model = { format: 'pdb' | 'sdf'; data: string };
export function singleMol(text: string) {
  const parts = text.split(SDF_END);
  if (parts.length > 2 || parts[1]?.trim())
    throw new Error('Expected one structure');
  const end = MOL_END.exec(parts[0]);
  if (!end) throw new Error('Missing end of MOL');
  return parts[0].slice(0, end.index) + 'M  END\n';
}
export function bounded(text: string) {
  if (
    !text.trim() ||
    text.length > SOURCE_LIMIT ||
    new TextEncoder().encode(text).length > SOURCE_LIMIT ||
    text.includes('\0')
  )
    throw new Error('Invalid structure size or text');
  return text.replace(/\r\n?/g, '\n');
}
function number(s: string) {
  if (!s.trim() || !Number.isFinite(Number(s)) || Math.abs(Number(s)) > 1e5)
    throw new Error('Invalid coordinate or count');
  return Number(s);
}
export function modelSource(raw: string): Model {
  const text = bounded(raw);
  const lines = text.split('\n');
  const pdb = lines.filter(
    (l) => l.startsWith('ATOM  ') || l.startsWith('HETATM')
  );
  if (pdb.length) {
    if (
      pdb.length > 2000 ||
      lines.filter((l) => l.startsWith('MODEL ')).length > 1
    )
      throw new Error('Expected one model within the atom limit');
    const atoms = pdb.map((line) => {
      for (const i of [30, 38, 46]) number(line.slice(i, i + 8));
      if (!SERIAL.test(line.slice(6, 11).trim()) || !PRINTABLE.test(line))
        throw new Error('Invalid atom record');
      return line.slice(0, 78);
    });
    return { data: atoms.join('\n'), format: 'pdb' };
  }
  const mol = singleMol(text).split('\n');
  const counts = mol[3] ?? '';
  if (!counts.trimEnd().endsWith('V2000')) throw new Error('Expected V2000');
  const n = number(counts.slice(0, 3)),
    b = number(counts.slice(3, 6));
  if (
    !Number.isInteger(n) ||
    !Number.isInteger(b) ||
    n < 1 ||
    n > 999 ||
    b < 0 ||
    b > n * 4 ||
    mol.length < 5 + n + b
  )
    throw new Error('Invalid atom or bond count');
  const atoms = mol.slice(4, 4 + n);
  const zs = new Set<number>();
  for (const atom of atoms) {
    number(atom.slice(0, 10));
    number(atom.slice(10, 20));
    zs.add(number(atom.slice(20, 30)));
    if (!ELEMENT.test(atom.slice(31, 34).trim()))
      throw new Error('Invalid element');
  }
  if (zs.size < 2) throw new Error('Missing depth coordinates');
  const bonds = mol.slice(4 + n, 4 + n + b);
  for (const line of bonds) {
    const a = number(line.slice(0, 3)),
      c = number(line.slice(3, 6));
    if (
      !Number.isInteger(a) ||
      !Number.isInteger(c) ||
      a === c ||
      a < 1 ||
      a > n ||
      c < 1 ||
      c > n ||
      !BOND.test(line.slice(6, 9).trim())
    )
      throw new Error('Invalid bond');
  }
  return {
    data: [
      '',
      '  Capy            3D',
      '',
      counts,
      ...atoms,
      ...bonds,
      'M  END',
      '',
    ].join('\n'),
    format: 'sdf',
  };
}
export function smilesParts(text: string) {
  if (!SMILES.test(text) || text.includes('|'))
    throw new Error('Invalid SMILES');
  const parts = text.split('>');
  if ((parts.length !== 1 && parts.length !== 3) || !parts[0] || !parts.at(-1))
    throw new Error('Incomplete reaction');
  return parts.filter(Boolean);
}
