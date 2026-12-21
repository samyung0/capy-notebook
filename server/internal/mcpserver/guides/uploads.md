# Uploads

create_upload_link makes a link for one upload, good for 15 minutes, and a curl line that sends the file with PUT. name, size_bytes and content_type must match the bytes sent, and the PUT needs a Content-Length of size_bytes, not a chunked body. In ChatGPT, attach the file as file instead.

## Files

With workspace_id (a workspace the user edits, with topic_id to file it in a topic) or `"none"` (the user's files outside workspaces), the upload is a file Capy processes for search: PDF, Word, PowerPoint, Excel, Markdown, text and code, images, audio and films (`.cmv`). Films are stored for playback without search indexing. See get_guide films for the open-source exporter. list_files shows its processing status; retry_processing retries one whose processing failed. Processing is billed as an upload from the app is.

- An image file is PNG, JPEG, GIF or WebP of at most {{.SourcePixels}} pixels.
- An audio file needs duration_seconds, measured from the local file (for example `ffprobe -v error -show_entries format=duration -of csv=p=0 <file>`), rounded up to whole seconds, at most two hours.

## Cover images

To set or replace a banner, pass `artwork: "cover"` and exactly one of `workspace_id`, `bank_id` or `material_id` (note, quiz or flashcard set). For a workspace icon use `artwork: "icon"` with `workspace_id` and a square image. Supply a PNG, JPEG, GIF or WebP up to 1 MiB, at most {{.ImageSide}} px on each side. Resize before upload. The PUT or attached upload applies the image immediately, cropped around its centre. The uploader pays for storage. Omit artwork for an ordinary file or embedded image.

## Material images and audio

With material_id, the upload belongs to that note, quiz, flashcard set or canvas.

- An image: PNG, JPEG, GIF or WebP (SVG, AVIF, HEIC, BMP and TIFF are refused), at most 2 MiB and {{.ImageSide}} px on each side.
- An audio clip, for a note only: MP3, WAV, OGG, FLAC, M4A or AAC, with no duration_seconds, as large as the user's plan allows one file (create_upload_link refuses a larger one).

Then place it: in a note with `![caption](asset:<id>)` (the notes topic), in a quiz as an image block (the quizzes topic), on a card as its image (the flashcards topic), or on a canvas as an image record (the canvas-cards topic).

Capy does not shrink or convert anything as the app does in the browser: resize or re-encode first, for example with sips or ImageMagick for images and ffmpeg for audio.

## Chemical drawings

Use the destination’s editable formula for a chemical equation. Give it ordinary LaTeX such as `2\mathrm{H}_2 + \mathrm{O}_2 \rightarrow 2\mathrm{H}_2\mathrm{O}`. Keep the supplied coefficients.

For static structures and reactions, render locally and inspect the picture before uploading. For example, with Python RDKit use `rdMolDraw2D.MolDraw2DCairo(1440, 720)`, set `drawer.drawOptions().includeMetadata = False`, call `DrawMolecule` or `DrawReaction`, then `FinishDrawing()` and encode the resulting PNG as lossless WebP with Pillow, for example `Image.open(io.BytesIO(drawer.GetDrawingText())).save("structure.webp", lossless=True)`. Follow the material image steps above. Use a neutral filename and caption for assessment images and check that neither the picture nor its metadata gives away the answer.

## Interactive molecules (Open 3D)

Use `create_upload_link` with the destination's `material_id` and `"model3d": true`. Prepare one picture locally with any tool. Capy shows its still immediately and loads the rotatable model on demand. Anyone who can view it, including students and public visitors, can inspect the coordinates. Strip private metadata and answer clues.

1. Prepare one structure as UTF-8 text with LF line breaks, at most 128 KiB. Send the normalized text as `data`.
   - PDB: retain only the fixed-width `ATOM  ` and `HETATM` lines of one model, up to 2,000 atoms. Keep the first 78 columns of each line, including the serial and XYZ coordinates. The 128 KiB cap binds first: full-width lines fit about 1,650 atoms, so keep fewer for a larger structure.
   - V2000 MOL or single-record SDF: use 1–999 atoms with varying Z coordinates. Keep the counts line, atom lines and bond lines. Prepend the exact three-line header `\n  Capy            3D\n\n` and end with `M  END\n`. Drop SDF properties and the record separator.
2. Render the model locally, for example with 3Dmol.js. Load the same data as `pdb` or `sdf` with `keepH: true`, style it, call `viewer.zoomTo()`, adjust the view and render. Save `viewer.getView()` as `pose` (eight finite numbers) and capture the same view as PNG, JPEG or WebP. Inspect the still. A white 1440 × 720 picture works well.
3. Append UTF-8 JSON containing only `data` and `pose` (up to {{.ModelKiB}} KiB total JSON), then its byte length as four unsigned big-endian bytes, then the eight ASCII bytes `{{.ModelFooter}}`. For example, given the final image bytes, normalized string and camera array, use Node.js:

```js
function packModel(still, data, pose) {
  const json = Buffer.from(JSON.stringify({ data, pose }))
  const length = Buffer.alloc(4)
  length.writeUInt32BE(json.length)
  return Buffer.concat([still, json, length, Buffer.from("{{.ModelFooter}}")])
}
```

4. Keep the combined file within 2 MiB and the still within {{.ImageSide}} px per side. Use the still's extension and MIME type, e.g. `structure.model.webp` and `image/webp`. Set `size_bytes` to the **combined** byte count. PUT those exact bytes using the returned curl command. Re-encoding the image after packing can discard the model.
5. Place the returned asset ID like any image in a note, quiz, flashcard face or canvas. Use the original ID to keep Open 3D. Downloading the image alone gives the still.

## Answers

The PUT answers 201 with `{type: "file", id, name, status}` for a file or `{type: "asset", id, name}` for an image or audio clip, or an error as `{code, message}`:

- 429 `too_many_open_uploads`: the user has 8 uploads open, the app's included. Send it again once one finishes.
- 503 with Retry-After: uploads are arriving faster than Capy takes them. Send it again to the same link after that wait.
- 404: Capy no longer holds the link (it forgets them when it restarts). Ask for a new one.
- 411: the body was chunked. Send it with a Content-Length.

Uploads count toward the user's storage, which get_account shows; full storage refuses them.
