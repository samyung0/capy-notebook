import { describe, expect, it } from 'vitest';
import {
  bounded,
  modelSource,
  SOURCE_LIMIT,
  singleMol,
  smilesParts,
} from './source';

const PRIVATE_HEADER = /Sensitive|Author notes/;

const atom =
  'ATOM      1  CA  ALA A   1       1.200  -2.100   3.000  1.00 15.41           C  ';
describe('Structure inputs', () => {
  it('keeps one MOL block and removes the title and SDF properties from a shared model', () => {
    const file = [
      'Author notes',
      '',
      '',
      '  2  1  0  0  0  0  0  0  0  0999 V2000',
      '    0.0000    0.0000    0.0000 C   0  0',
      '    0.0000    0.0000    1.5000 O   0  0',
      '  1  2  1  0',
      'M  END',
      '> <title>',
      'Sensitive',
      '$$$$',
      '',
    ].join('\r\n');
    const model = modelSource(file);
    expect(model.format).toBe('sdf');
    expect(model.data).toContain('1.5000 O');
    expect(model.data).not.toMatch(PRIVATE_HEADER);
    expect(modelSource(model.data)).toEqual(model);
    expect(() => singleMol(bounded(file + file))).toThrow();
  });
  it('shares PDB coordinates without the header', () => {
    const pdb = modelSource(['HEADER ANSWER', atom, 'END'].join('\n'));
    expect(pdb).toEqual({ data: atom.slice(0, 78), format: 'pdb' });
    expect(() =>
      modelSource([atom, atom].join('\n').replace('1.200', '  NaN'))
    ).toThrow();
  });
  it('counts bytes and separates reaction agents from products', () => {
    expect(() => bounded('水'.repeat(SOURCE_LIMIT / 2))).toThrow();
    expect(smilesParts('CCO.O=O>>CC(=O)O.O')).toEqual(['CCO.O=O', 'CC(=O)O.O']);
    expect(smilesParts('CCO>O>CC=O')).toEqual(['CCO', 'O', 'CC=O']);
  });
});
