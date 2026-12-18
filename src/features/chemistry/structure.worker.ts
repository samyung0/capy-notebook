import init from '@rdkit/rdkit';
import wasm from '@rdkit/rdkit/RDKit_minimal.wasm?url';
import { bounded, MAX_DRAWING_ATOMS, singleMol, smilesParts } from './source';

const MOL_END = /^M {2}END/m;

async function draw(input: string) {
  const text = bounded(input);
  const molfile = MOL_END.test(text);
  const parts = molfile ? [singleMol(text)] : smilesParts(text.trim());
  const rd = await init({
    locateFile: () => new URL(wasm, self.location.href).href,
  });
  let count = 0;
  const reaction = parts.length > 1;
  const options = JSON.stringify({
    bondLineWidth: 3,
    height: 400,
    maxFontSize: 44,
    useBWAtomPalette: true,
    useMolBlockWedging: molfile,
    width: 800,
  });
  for (const part of parts) {
    const mol = rd.get_mol(
      part,
      JSON.stringify({ removeHs: false, sanitize: true })
    );
    if (!mol) throw new Error('Invalid molecule');
    try {
      const atoms = mol.get_num_atoms(false);
      count += atoms;
      if (atoms < 1 || count > MAX_DRAWING_ATOMS)
        throw new Error('Invalid atom count');
      if (!reaction) return mol.get_svg_with_highlights(options);
    } finally {
      mol.delete();
    }
  }
  const rxn = rd.get_rxn(text.trim(), JSON.stringify({ useSmiles: true }));
  if (!rxn) throw new Error('Invalid reaction');
  try {
    return rxn.get_svg_with_highlights(options);
  } finally {
    rxn.delete();
  }
}
self.onmessage = ({ data }: MessageEvent<string>) => {
  draw(data).then(
    (svg) => self.postMessage(svg),
    () => self.postMessage(null)
  );
};
