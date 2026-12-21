# Uploads

create_upload_link makes a link for one upload, good for 15 minutes, and a curl line that sends the file with PUT. name, size_bytes and content_type must match the bytes sent, and the PUT needs a Content-Length of size_bytes, not a chunked body. In ChatGPT, attach the file as file instead.

## Files

With workspace_id (a workspace the user edits, with topic_id to file it in a topic) or `"none"` (the user's files outside workspaces), the upload is a file Capy processes for search: PDF, Word, PowerPoint, Excel, Markdown, text and code, images, audio and films (`.cmv`). Films are stored for playback without search indexing. See get_guide films for the open-source exporter. list_files shows its processing status; retry_processing retries one whose processing failed. Processing is billed as an upload from the app is.

- An image file is PNG, JPEG, GIF or WebP of at most {{.SourcePixels}} pixels.
- An audio file needs duration_seconds, measured from the local file (for example `ffprobe -v error -show_entries format=duration -of csv=p=0 <file>`), rounded up to whole seconds, at most two hours.

## Cover images

To set or replace a banner, pass `artwork: "cover"` and exactly one of `workspace_id`, `bank_id` or `material_id` (note, quiz or flashcard set). For a workspace icon use `artwork: "icon"` with `workspace_id` and a square image. Supply a PNG, JPEG, GIF or WebP up to 1 MiB, at most {{.ImageSide}} px on each side. Resize before upload. The PUT or attached upload applies the image immediately, cropped around its centre. The uploader pays for storage. Omit artwork for an ordinary file or embedded image.

## Images and audio of a note, quiz or set

With material_id, the upload is an asset of that note, quiz or flashcard set:

- An image: PNG, JPEG, GIF or WebP (SVG, AVIF, HEIC, BMP and TIFF are refused), at most 2 MiB and {{.ImageSide}} px on each side.
- An audio clip, for a note only: MP3, WAV, OGG, FLAC, M4A or AAC, with no duration_seconds, as large as the user's plan allows one file (create_upload_link refuses a larger one).

Then place it: in a note with `![caption](asset:<id>)` (the notes topic), in a quiz as an image block (the quizzes topic), on a card as its image (the flashcards topic).

Capy does not shrink or convert anything as the app does in the browser: resize or re-encode first, for example with sips or ImageMagick for images and ffmpeg for audio.

## Chemical drawings

Use the destination’s editable formula for a chemical equation. Give it ordinary LaTeX such as `2\mathrm{H}_2 + \mathrm{O}_2 \rightarrow 2\mathrm{H}_2\mathrm{O}`. Keep the supplied coefficients.

For structures and reactions, render locally and inspect the picture before uploading. For example, with Python RDKit use `rdMolDraw2D.MolDraw2DCairo(1440, 720)`, set `drawer.drawOptions().includeMetadata = False`, call `DrawMolecule` or `DrawReaction`, then `FinishDrawing()` and encode the resulting PNG as lossless WebP with Pillow, for example `Image.open(io.BytesIO(drawer.GetDrawingText())).save("structure.webp", lossless=True)`. Follow the material image steps above. Use a neutral filename and caption for assessment images and check that neither the picture nor its metadata gives away the answer. Raw structure files and interactive model data are outside this upload path.

## Answers

The PUT answers 201 with `{type: "file", id, name, status}` for a file or `{type: "asset", id, name}` for an image or audio clip, or an error as `{code, message}`:

- 429 `too_many_open_uploads`: the user has 8 uploads open, the app's included. Send it again once one finishes.
- 503 with Retry-After: uploads are arriving faster than Capy takes them. Send it again to the same link after that wait.
- 404: Capy no longer holds the link (it forgets them when it restarts). Ask for a new one.
- 411: the body was chunked. Send it with a Content-Length.

Uploads count toward the user's storage, which get_account shows; full storage refuses them.
