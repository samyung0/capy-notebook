"""Typed SMILES only. Native chemistry and drawing run in a disposable child."""

import asyncio
import os
import subprocess
import sys

import capy_sandbox

WIDTHS = (960, 1440)
MAX_ATOMS = 100
MAX_SOURCE = 128 << 10
MAX_PNG = 1 << 20
# Only one native child per retrieval process. The child owns all RDKit state.
_slot = asyncio.Semaphore(1)


def _render(smiles: str, width: int) -> bytes:
    policy = capy_sandbox.Policy(
        limits={"DATA": 256 << 20, "CPU": 5, "FSIZE": 0, "CORE": 0},
        read=(
            *capy_sandbox.python_paths(),
            "/usr",
            "/lib",
            "/lib64",
            "/etc/ld.so.cache",
        ),
        blocked=frozenset({"setsid", "setpgid", "fork"}),
        env={
            "OPENBLAS_NUM_THREADS": "1",
            "PYTHONDONTWRITEBYTECODE": "1",
            **{k: os.environ[k] for k in ("PYTHONPATH",) if k in os.environ},
        },
        timeout_s=10,
    )
    try:
        proc = capy_sandbox.run(
            [sys.executable, "-m", __name__, str(width)],
            policy,
            input=smiles.encode(),
            max_output=MAX_PNG,
        )
    except (subprocess.TimeoutExpired, capy_sandbox.OutputLimit) as err:
        raise ValueError("The drawing exceeded its time or image limit.") from err
    if proc.returncode or not proc.stdout.startswith(b"\x89PNG\r\n\x1a\n"):
        raise ValueError(
            "Cannot draw this structure. Use valid SMILES with at most 100 atoms in total."
        )
    return proc.stdout


async def render(smiles: str, width: int) -> bytes:
    if (
        not smiles
        or len(smiles) > MAX_SOURCE
        or not smiles.isascii()
        or not smiles.isprintable()
        or " " in smiles
        or "|" in smiles
        or smiles.count(">") not in (0, 2)
        or width not in WIDTHS
    ):
        raise ValueError(
            "Supply one SMILES or reaction SMILES string without titles or metadata, up to 128 KiB."
        )
    async with _slot:
        return await asyncio.to_thread(_render, smiles, width)


def _draw(smiles: str, width: int) -> bytes:
    from rdkit import Chem
    from rdkit.Chem import rdChemReactions, rdDepictor
    from rdkit.Chem.Draw import rdMolDraw2D

    params = Chem.SmilesParserParams()
    params.removeHs = False
    params.parseName = False
    params.allowCXSMILES = False
    parts = smiles.split(">")
    if not parts[0] or not parts[-1]:
        raise ValueError("Incomplete reaction")
    total = 0
    for part in parts:
        if not part:
            continue
        mol = Chem.MolFromSmiles(part, params)
        if mol is None or not mol.GetNumAtoms():
            raise ValueError("Invalid molecule")
        total += mol.GetNumAtoms()
        if total > MAX_ATOMS:
            raise ValueError("Too many atoms")
    drawer = rdMolDraw2D.MolDraw2DCairo(width, width // 2)
    opts = drawer.drawOptions()
    opts.includeMetadata = False
    opts.bondLineWidth = 3 * width / 800
    opts.maxFontSize = round(44 * width / 800)
    opts.useBWAtomPalette()
    if len(parts) == 1:
        rdDepictor.Compute2DCoords(mol)
        drawer.DrawMolecule(mol)
    else:
        reaction = rdChemReactions.ReactionFromSmarts(smiles, useSmiles=True)
        drawer.DrawReaction(reaction)
    drawer.FinishDrawing()
    return drawer.GetDrawingText()


if __name__ == "__main__":
    sys.stdout.buffer.write(_draw(sys.stdin.read(MAX_SOURCE + 1), int(sys.argv[1])))
