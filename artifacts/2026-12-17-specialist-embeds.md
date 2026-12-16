# Specialist illustrations in Capy

Feasibility study, 17 December 2026. Tested against the image checker from `0ed7a31ab`. The native chemistry editor is shelved separately. The following design is a proposal.

## Updated scope

Start with editable reaction equations using existing formula records and import chemical structures as approved images. See the [Linux cost comparison](../bench/editor/reports/2026-12-17-chemistry.md) before deciding where to render. Biology remains an option for interactive viewing.

## First image feature worth shipping

Let a teacher drop one small molecule file or paste a SMILES string into an image picker, inspect a preview and insert a PNG. Use the same importer in notes, quiz images and canvases. A teacher can place annotations, blank out parts or add arrows using a canvas. Students can keep drawing freehand. Importing a picture this way loses the ability to change bonds inside Capy.

The client reads the source locally, loads the renderer on demand, renders once and re-encodes the pixels to PNG. Give the teacher an explicit confirmation step and an editable, neutral text alternative. Use the destination's existing image upload and ownership path. No specialist source file enters the search index, collaboration history or server drawing process in this version.

| Where | What a reader sees | How to deliver it |
| --- | --- | --- |
| Notes, flashcards, direct quiz images | Approved picture | Existing material image asset and corresponding block or card image |
| Workspace canvas | Image with usual board interactions | Existing image record. A future 3D viewer could open on demand |
| Teacher question and sample-answer boards | The same approved view, including camera orientation | Existing board image, then Capy renders the board as usual. Use a direct quiz image when no other marks are needed |
| External MCP author | Same options today for ready-made pictures | Render locally, upload the PNG via `create_upload_link` for the destination, place the asset and preview. Keep the original in the author's files |
| Capy chat | Could offer a source draft that the browser renders for confirmation | A fully unattended job would need a trusted rendering worker or a supplied picture. The local experiment adds neither |

See the [material uploads guide](../server/internal/mcpserver/guides/uploads.md), [canvas guide](../server/internal/mcpserver/guides/canvas.md), [question board guide](../server/internal/mcpserver/guides/question-canvases.md) and [image checker](../server/internal/imagecheck/imagecheck.go). The usual material upload allows 2 MiB and 2400 px per side. A question board picture must fit 1 MiB. Placement and total byte limits still apply. A direct SVG upload is outside the current image formats.

## Browser trials

These are small examples from a standalone local Chromium page. Libraries came from local files and were loaded per renderer. No external requests occurred during the test. The 3D test used WebGL 2 with software rendering. A 360 px wide chemistry example fit without horizontal overflow.

| Example | Library tested | Result |
| --- | --- | --- |
| Aspirin from SMILES, butan-2-ol from 2D MOL | [RDKit.js](https://github.com/rdkit/rdkit-js) 2026.9.3 and [OpenChemLib](https://github.com/cheminfo/openchemlib-js) 9.26.0 | Both rendered. RDKit also accepted a single SDF record after stripping its property section. Use a MOL with 2D coordinates when placement matters |
| Ethanol oxidation | RDKit.js | Reaction SMILES with `useSmiles` showed OH and H₂O. The example RXN produced bare O labels in those positions. Hold RXN back pending more testing |
| Methane from 3D MOL and [crambin 1CRN](https://www.rcsb.org/structure/1CRN) from PDB | [3Dmol.js](https://3dmol.csb.pitt.edu/doc/) 3.0.0 | Interactive models. Verified that rotating the protein changed its exported image. The experiment used existing 3D coordinates |

The 11 chemistry and biology PNGs, including the two renderer variants, a rotated protein and the phone view, passed Go `imagecheck.CheckEditorImage`, PNG decoding and the 1 MiB check. They ranged from 38.7 to 175.4 KiB. Only IHDR, IDAT and IEND chunks were present. The test rejected invalid SMILES and a multi-record SDF. This checks file compatibility. It does not establish chemical correctness, UAT acceptance, print quality, production performance or safety for arbitrary inputs.

RDKit.js is my first choice for an import trial because it covered molecules and reaction SMILES together. Its local WASM file was about 7.1 MiB before compression. OpenChemLib's JS file was about 1 MiB and is a good alternative for molecules alone. Choose one for the product. Keep it out of ordinary readers' downloads.

## Fidelity and scope

- RDKit's default drawing moved a hashed wedge to another bond in the test MOL. `useMolBlockWedging` preserved the marked bond. OpenChemLib added stereochemical text by default. Suppressing the extra text avoided supplying a possible answer. Always preview the intended image and freeze it on publish.
- [ChemDraw Skill](https://github.com/ZiChenWang114514/chemdraw-skill) could produce an editable file on the author's machine. For finished multi-part ChemDraw pages, keep the author's exported picture. [RDKit documents partial CDXML support](https://rdkit.org/docs/source/rdkit.Chem.rdmolfiles.html#rdkit.Chem.rdmolfiles.MolsFromCDXML). Extracting molecules cannot guarantee that arrows, labels and page composition survive. No ChemDraw files were tested.
- Limit work before running a parser, including source size, records, atom and bond counts, output pixels and processing time. Isolate conversion from the editor and cancel expensive work. Accept specific data formats only. Never run uploaded scripts. Re-encode the picture and avoid copying source-derived titles, hidden answers or [chemical PNG metadata](https://rdkit.org/docs/source/rdkit.Chem.rdmolfiles.html#rdkit.Chem.rdmolfiles.MolFromPNGString) into student content.
- For the first release, verify representative school examples, especially charged ions, wedge bonds, aromatic rings, groups, incomplete structures and labels at phone and printed sizes. Verify the full path through upload, clone, question publication, grading and saved canvas images. Count a chemically wrong rendering as a failure even when the PNG is valid.

## When to add a live embed

Rotation offers a clear benefit for molecules and proteins. In a second phase, consider a saved still plus explicit **Open 3D** in notes and workspace canvases, with the still available on unsupported devices and for exports. A reader allowed to open an interactive model can inspect its underlying data. Use only a deliberately shareable source there. For assessed content, publish only the approved picture. Any private author original needs its own permission checks and separate storage, outside student-visible records, links and copies.

A new live type needs work across the [note catalog](../openwiki/embeds.md), board catalog, preview generation, access checks, quota, copy and deletion rules. [Films](../openwiki/films.md) are the closest current precedent. A generic embedded file would change the current note policy. Avoid committing to that design until a specific interaction warrants it.

[SeqViz](https://github.com/Lattice-Automation/seqviz) is another possibility for annotated biological sequences. It was surveyed only.
