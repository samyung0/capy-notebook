"""Mock film for Capy's live fractals (format addendum 4): a Julia set whose c the viewer moves,
a Mandelbrot zoom, Newton's basins of a cubic and a colour field, each drawn again by the page
on the GPU."""

import numpy as np
from manimgx import LEFT, UP, FadeIn, FadeOut, Scene, Text, ValueTracker, always_redraw

from cmv_manimgx import live, slider
from cmv_manimgx.designs import Fractal

BOX = (-4.4, 4.4, -2.2, 2.75)  # 16:9, under the title and above the sliders
PIXELS = (640, 360)
NIGHT = [[0.02, 0.02, 0.1], [0.1, 0.3, 0.75], [0.95, 0.85, 0.45], [0.75, 0.2, 0.15]]
BASINS = [[0.85, 0.3, 0.3], [0.95, 0.8, 0.3], [0.3, 0.75, 0.45], [0.3, 0.5, 0.9]]
FIELD = [[0.15, 0.25, 0.75], [0.97, 0.97, 0.97], [0.8, 0.2, 0.2]]
BLACK = [0, 0, 0]


def titled(scene, text):
    title = Text(text, font_size=30).to_corner(UP + LEFT)
    scene.play(FadeIn(title))
    return title


def zoomed(z: float) -> tuple[float, float, float, float]:
    """The Mandelbrot window 3.5 / 2^z wide about (-0.7436439, 0.1318259), 16:9."""
    w = 3.5 / 2**z
    x, y = -0.7436439, 0.1318259
    return (x - w / 2, x + w / 2, y - w * 9 / 32, y + w * 9 / 32)


class LiveFractals(Scene):
    def construct(self):
        # 1. a Julia set: c = a + bi
        self.next_section("Julia set")
        title = titled(self, "A Julia set")
        a, b = ValueTracker(-0.8), ValueTracker(0.156)
        slider(a, -1.0, 0.4, label="Re c", name="a", digits=3)
        slider(b, -0.8, 0.8, label="Im c", name="b", digits=3)
        julia = always_redraw(
            lambda: Fractal("julia", (-1.6, 1.6, -0.9, 0.9), BOX, PIXELS, c=(a.get_value(), b.get_value()),
                            iterations=300, cycle=24, colors=NIGHT, inside=BLACK)
        )  # fmt: skip
        live(julia, fractal={"kernel": "julia", "window": ("-1.6", "1.6", "-0.9", "0.9"),
             "c": ("a", "b"), "iterations": 300, "cycle": 24, "colors": NIGHT, "inside": BLACK},
             label="julia")  # fmt: skip
        self.play(FadeIn(julia))
        self.wait(0.5)

        # 2. the Mandelbrot set, zoomed 2^z times into the seahorse valley
        self.next_section("Mandelbrot zoom")
        self.play(FadeOut(title), FadeOut(julia))
        title = titled(self, "Into the Mandelbrot set")
        z = ValueTracker(1)
        slider(z, 0, 12, label="zoom", name="z", digits=1)
        mandelbrot = always_redraw(
            lambda: Fractal("mandelbrot", zoomed(z.get_value()), BOX, PIXELS, iterations=600,
                            cycle=40, colors=NIGHT, inside=BLACK)
        )  # fmt: skip
        live(mandelbrot, fractal={"kernel": "mandelbrot", "window": (
             "-0.7436439-3.5/2^z/2", "-0.7436439+3.5/2^z/2", "0.1318259-3.5/2^z*9/32",
             "0.1318259+3.5/2^z*9/32"),
             "iterations": 600, "cycle": 40, "colors": NIGHT, "inside": BLACK},
             label="mandelbrot")  # fmt: skip
        self.play(FadeIn(mandelbrot))
        self.wait(0.5)

        # 3. Newton's method on z^3 + (p + qi) z - 1: each root's basin in its own colour
        self.next_section("Newton basins")
        self.play(FadeOut(title), FadeOut(mandelbrot))
        title = titled(self, "Newton's basins")
        p, q = ValueTracker(0), ValueTracker(0)
        slider(p, -1.5, 1.5, label="p", name="p", digits=2)
        slider(q, -1.5, 1.5, label="q", name="q", digits=2)
        newton = always_redraw(
            lambda: Fractal("newton", (-2.4, 2.4, -1.35, 1.35), BOX, PIXELS, iterations=40,
                            coefficients=[(1, 0), (0, 0), (p.get_value(), q.get_value()), (-1, 0)],
                            colors=BASINS, inside=BLACK)
        )  # fmt: skip
        live(newton, fractal={"kernel": "newton", "window": ("-2.4", "2.4", "-1.35", "1.35"),
             "iterations": 40, "coefficients": [("1", "0"), ("0", "0"), ("p", "q"), ("-1", "0")],
             "colors": BASINS, "inside": BLACK}, label="newton")  # fmt: skip
        self.play(FadeIn(newton))
        self.wait(0.5)

        # 4. a colour field: sin(k x) cos(k y) + x / 4
        self.next_section("Colour field")
        self.play(FadeOut(title), FadeOut(newton))
        title = titled(self, "A colour field")
        k = ValueTracker(2)
        slider(k, 0.5, 6, label="k", name="k", digits=1)
        field = always_redraw(
            lambda: Fractal("field", (-4, 4, -2.25, 2.25), BOX, PIXELS, colors=FIELD, inside=BLACK,
                            f=lambda x, y, k=k.get_value(): np.sin(k * x) * np.cos(k * y) + x / 4,
                            range=(-2, 2))
        )  # fmt: skip
        live(field, fractal={"kernel": "field", "window": ("-4", "4", "-2.25", "2.25"),
             "f": "sin(k*x)*cos(k*y)+x/4", "range": (-2, 2), "colors": FIELD, "inside": BLACK},
             label="field")  # fmt: skip
        self.play(FadeIn(field))
        self.wait(0.5)

