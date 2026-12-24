# Cards: notes, images, materials, links and emoji

Cards are blocks standing on the canvas. Each has a box and rotate, like the canvas's other records.

## note

A card of text:

```
{"type": "note", "x": 0, "y": 0, "w": 320, "h": 120, "background": {"light": "#fde68a", "dark": "#704200"},
 "blocks": [{"type": "h2", "text": "Photosynthesis"},
            {"type": "bulleted", "text": "Light reactions", "children": [{"type": "bulleted", "text": "in the thylakoids"}]},
            {"type": "todo", "text": "Learn the equation", "checked": false}]}
```

- blocks, each one of: `paragraph`, `quote` or `h1` to `h6`, with text; `bulleted`, `numbered`, `todo` (with checked) or `toggle`, with text; `image`, with asset (an image uploaded to this canvas) and caption. A text block may hold children, blocks nested under it, up to 8 deep. No other keys.
- In a note's text, `$...$` is an inline formula, as in notes; write `\$` for a dollar sign.
- Its height follows its text in the editor, whatever h says; the editor makes one 498 wide. The background is white unless set, such as yellow `{"light": "#fde68a", "dark": "#704200"}` and blue `{"light": "#ceecff", "dark": "#004b7b"}`.
- edgeless.style sets its border and shadow: borderRadius, borderSize, borderStyle ({{.Enum.strokeStyle}}) and shadowType ({{.Enum.noteShadow}}). displayMode is the editor's: leave it out.
- An edit's blocks replace them all, as new blocks.

Keys: {{.Keys.note}}.

## image

An image uploaded to this canvas (the canvas page says how):

```
{"type": "image", "asset": "<asset id>", "caption": "Leaf cross-section", "x": 0, "y": 0, "w": 400, "h": 300}
```

Give w and h in the image's own proportions; the editor places one at its own size, up to 460 wide. width, height and size are the editor's: leave them out.

Keys: {{.Keys.image}}.

## material

A card showing a quiz, flashcard set or film, which people open from the canvas:

```
{"type": "material", "materialId": "<id>", "x": 0, "y": 0, "w": 440, "h": 500}
```

- materialId is a quiz or flashcard set of its own (not one inside a note, nor a graded quiz's) or a film, from list_files. On a canvas in a workspace a quiz or set is one of that workspace's; a film is any the user uploaded or one in a workspace they own or edit (get_guide films).
- Capy fills in kind (`"quiz"`, `"flashcards"` or `"film"`) and the title from the material. To show another, set materialId.
- The editor makes a quiz 440 × 500, a set 400 × 340 and a film 480 × 308, and none smaller than 240 × 140.

Keys: {{.Keys.material}}.

## link

A link card, up to {{.Limit.LINK_URL_MAX}} characters of http or https address. A YouTube link shows the video, which plays on the canvas:

```
{"type": "link", "url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ", "x": 0, "y": 0, "w": 320, "h": 180}
```

The editor makes a video 320 × 180 and another link 280 × 76.

Keys: {{.Keys.link}}.

## picture

An animated emoji:

```
{"type": "picture", "kind": "emoji", "ref": "1f389", "x": 0, "y": 0, "w": 96, "h": 96}
```

ref is the emoji's code, one of: {{.Emoji}}. Capy fills in its label. The editor makes one 96 × 96.

Keys: {{.Keys.picture}}.
