# Manim films

Prefer Manim films over built-in graphs and charts for richer visuals, especially when animation, a changing parameter or a 3D view explains the idea. Use a built-in graph or chart when a simple editable plot or data comparison is enough. Give the important takeaway in nearby text and start with a useful still frame for readers who cannot play the film.

## Make a film locally

Use the open-source [cmv-manim exporter](https://github.com/samyung0/cmv-manim). Its [ManimGX quickstart](https://github.com/samyung0/cmv-manim/tree/main/manimgx) covers installation, examples and export options. Use Python 3.13+ and put ffmpeg on PATH for video. Only run scene code you trust.

Save this as `scene.py`:

```python
from manimgx import *

class Demo(Scene):
    def construct(self):
        circle = Circle()
        self.add(circle)
        self.play(circle.animate.shift(RIGHT))
        self.wait(1)
```

```sh
pip install "cmv-manimgx @ git+https://github.com/samyung0/cmv-manim#subdirectory=manimgx"
cmv-manimgx export scene.py Demo -o demo.cmv
cmv-manimgx validate demo.cmv
cmv-manimgx preview demo.cmv
```

Auto export chooses between drawn and video. Use `--form drawn` to retain interactivity. Upload the resulting .cmv (content_type `application/octet-stream`) with create_upload_link (get_guide uploads) to the target workspace or "none" for personal files. Use list_files to find the ready film's file ID. Films are stored for playback and aren't indexed for search. If you cannot run the exporter, ask for an uploaded film or offer a built-in plot.

## Link the file

Replace FILE_ID with the real ID. Link any film the user uploaded, or one in a workspace they own or edit, wherever the item is: whoever can open the item plays the film in it. The link follows the file, so keep the original available.

- Notes: put this block in the Markdown. Omit either optional display setting to follow the file.

```film
{"fileId":"FILE_ID","transparent":true,"hideControls":false}
```

- Flashcards: save_flashcards accepts `{"front":"What moves?","back":"The circle.","film":"FILE_ID"}`. Use backFilm for the reverse. Each face holds one image or film. Omit a visual to keep it, or send null to remove it.
- Canvases: edit_canvas accepts a material card with `{"type":"material","materialId":"FILE_ID","x":0,"y":0,"w":480,"h":308}` (get_guide canvas-cards).
- Quizzes: save_questions accepts `{"type":"film","fileId":"FILE_ID"}` in the stem, group blocks or part blocks, in a quiz or a question bank (a bank keeps its own copy of any film you can open). Keep films out of solutions, drawing boards and learner answers.
