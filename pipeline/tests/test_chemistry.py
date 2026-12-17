import io

import pytest
from PIL import Image

from pipeline.retrieval import chemistry, tools


async def test_structure_on_note_is_turn_local():
    ctx = tools.ToolContext(workspace_id="ws", workspace_only=True)
    args = {"smiles": "CC(=O)Oc1ccccc1C(=O)O"}
    result = await tools._draw_chemistry(args, ctx)
    assert len(ctx.chemistry_images) == 1, result.text()
    ref = next(iter(ctx.chemistry_images))
    assert ref in result.text()
    placed = await tools.note_figures(ctx, [f"![Compound A](figure:{ref})"])
    assert isinstance(placed, tools.NoteFigures)
    assert not placed.excerpt_ids
    images = await placed.render()
    with Image.open(io.BytesIO(images[ref])) as image:
        assert image.format == "WEBP" and image.size == (1440, 720)
        assert images[ref][12:16] == b"VP8L"
        assert not {"exif", "icc_profile", "xmp"}.intersection(image.info)
    await tools._draw_chemistry(args, ctx)
    assert ctx.chemistry_calls == 1
    other = await tools.note_figures(
        tools.ToolContext(workspace_id="ws", workspace_only=True), placed.markdown
    )
    assert isinstance(other, tools.ToolResult)


async def test_reaction():
    data = await chemistry.render("CCO.O=O>>CC(=O)O.O")
    with Image.open(io.BytesIO(data)) as image:
        assert image.size == (1440, 720) and data[12:16] == b"VP8L"


@pytest.mark.parametrize(
    "smiles", ["C" * 101, "C" * 60 + ">>" + "O" * 41, "C1C", "CO title"]
)
async def test_invalid_structure(smiles):
    with pytest.raises(ValueError):
        await chemistry.render(smiles)


async def test_question_uses_the_rendered_image_only():
    from unittest.mock import AsyncMock

    ctx = tools.ToolContext(
        workspace_id="ws", workspace_only=True, assistant_message_id="message"
    )
    ref = "chem_" + "a" * 24
    ctx.chemistry_images[ref] = b"webp"
    quiz = tools.QuizStore(
        load=AsyncMock(
            return_value=(
                "Quiz",
                [{"id": "q1", "stem": [{"type": "text", "text": "Identify A."}]}],
            )
        ),
        create=AsyncMock(),
        edit=AsyncMock(return_value=tools.ToolResult()),
    )
    result = await tools.write_media(
        {
            "_tool_call_id": "call",
            "quiz_id": "q",
            "question_id": "q1",
            "media": {"type": "figure", "id": ref, "caption": "Compound A"},
        },
        ctx,
        quiz,
    )
    assert quiz.edit.await_count == 1, result.text()
    _, commands, books, images = quiz.edit.await_args.args
    assert not books and images == {ref: b"webp"}
    assert commands[0]["question"]["stem"][-1] == tools.questions.figure_block(
        ref, (1440, 720), "Compound A", "Compound A"
    )
