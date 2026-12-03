"""Mock film for Capy's iterate fractals (format addendum 5): fractals from the film's own complex
formula, each drawn again by the page on the GPU as its slider moves. Burning Ship with a power
slider, a Multicorn (the Tricorn's conj(z)^m), a Phoenix set (which reads the previous z, w) and
a Nova fractal that converges, coloured by its count. Each slide is one still frame, as in
live_fractals.py."""

import numpy as np
from manimgx import LEFT, UP, Scene, Text, ValueTracker, always_redraw, config

from cmv_manimgx import live, slider
from cmv_manimgx.designs import Fractal

BOX = (-4.4, 4.4, -2.2, 2.75)  # 16:9, under the title and above the sliders
PIXELS = (640, 360)
NIGHT = [[0.02, 0.02, 0.1], [0.1, 0.3, 0.75], [0.95, 0.85, 0.45], [0.75, 0.2, 0.15]]
FIRE = [[0.05, 0.0, 0.0], [0.6, 0.1, 0.05], [1.0, 0.6, 0.1], [1.0, 0.95, 0.7]]
SEA = [[0.02, 0.05, 0.12], [0.1, 0.45, 0.55], [0.85, 0.95, 0.9], [0.95, 0.6, 0.3]]
BLACK = [0, 0, 0]


def titled(text):
    return Text(text, font_size=30).to_corner(UP + LEFT)


def still(scene, *mobjects):
    """The slide as one frame: its title and image, no fade in."""
    scene.clear()
    scene.add(*mobjects)
    scene.wait(1 / config.frame_rate)


def window(x: float, y: float, w: float, flip: bool = False) -> tuple[str, ...]:
    """A 16:9 window w wide about (x, y), as the entry's four expressions; `flip` puts the
    imaginary axis downward (as Burning Ship is shown)."""
    lo, hi = y - w * 9 / 32, y + w * 9 / 32
    return tuple(map(str, (x - w / 2, x + w / 2, *((hi, lo) if flip else (lo, hi)))))


def numbers(w: tuple[str, ...]) -> tuple[float, ...]:
    return tuple(map(float, w))


class LiveFractals2(Scene):
    def construct(self):
        # 1. Burning Ship: (|Re z| + i|Im z|)^n + c, its power on a slider
        self.next_section("Burning Ship")
        title = titled("The Burning Ship")
        n = ValueTracker(2)
        slider(n, 2, 4, label="power", name="n", digits=0)
        ship_window = window(-0.45, -0.55, 3.8, flip=True)
        ship = always_redraw(
            lambda: Fractal("iterate", numbers(ship_window), BOX, PIXELS, z0=0, c=lambda p: p,
                            step=lambda z, c, w, p, k=round(n.get_value()):
                                (abs(z.real) + 1j * abs(z.imag)) ** k + c,
                            stop={"escape": 16}, degree=round(n.get_value()), iterations=300,
                            cycle=24, colors=FIRE, inside=BLACK)
        )  # fmt: skip
        live(ship, fractal={"kernel": "iterate", "window": ship_window, "z0": "0", "c": "p",
             "step": "(abs(re(z)) + i*abs(im(z)))^n + c", "stop": {"escape": 16},
             "degree": "n", "iterations": 300, "cycle": 24, "colors": FIRE, "inside": BLACK},
             label="burning ship")  # fmt: skip
        still(self, title, ship)

        # 2. a Multicorn: conj(z)^m + c (the Tricorn at m = 2)
        self.next_section("Multicorn")
        title = titled("The Tricorn and its multicorns")
        m = ValueTracker(2)
        slider(m, 2, 5, label="power", name="m", digits=0)
        corn_window = window(0, 0, 4.4)
        corn = always_redraw(
            lambda: Fractal("iterate", numbers(corn_window), BOX, PIXELS, z0=0, c=lambda p: p,
                            step=lambda z, c, w, p, k=round(m.get_value()): np.conj(z) ** k + c,
                            stop={"escape": 16}, degree=round(m.get_value()), iterations=300,
                            cycle=24, colors=NIGHT, inside=BLACK)
        )  # fmt: skip
        live(corn, fractal={"kernel": "iterate", "window": corn_window, "z0": "0", "c": "p",
             "step": "conj(z)^m + c", "stop": {"escape": 16}, "degree": "m",
             "iterations": 300, "cycle": 24, "colors": NIGHT, "inside": BLACK},
             label="multicorn")  # fmt: skip
        still(self, title, corn)

        # 3. a Phoenix set: z^2 + 0.5667 + k w, w the previous z
        self.next_section("Phoenix")
        title = titled("A Phoenix set")
        k = ValueTracker(-0.5)
        slider(k, -0.8, 0.2, label="k", name="k", digits=2)
        phoenix_window = window(-0.3, 0, 2.8)
        phoenix = always_redraw(
            lambda: Fractal("iterate", numbers(phoenix_window), BOX, PIXELS, z0=lambda p: p,
                            c=0.5667, step=lambda z, c, w, p, k=k.get_value(): z**2 + c + k * w,
                            stop={"escape": 16}, iterations=300, cycle=24, colors=SEA,
                            inside=BLACK)
        )  # fmt: skip
        live(phoenix, fractal={"kernel": "iterate", "window": phoenix_window, "z0": "p",
             "c": "0.5667", "step": "z^2 + c + k*w", "stop": {"escape": 16},
             "iterations": 300, "cycle": 24, "colors": SEA, "inside": BLACK},
             label="phoenix")  # fmt: skip
        still(self, title, phoenix)

        # 4. Nova: Newton's step for z^3 - 1, relaxed by a, plus c; from z = 1, it converges
        self.next_section("Nova")
        title = titled("A Nova fractal")
        a = ValueTracker(1)
        slider(a, 0.5, 1.5, label="relax", name="a", digits=2)
        nova_window = window(-0.3, 0, 3.0)
        nova = always_redraw(
            lambda: Fractal("iterate", numbers(nova_window), BOX, PIXELS, z0=1, c=lambda p: p,
                            step=lambda z, c, w, p, a=a.get_value():
                                z - a * (z**3 - 1) / (3 * z**2) + c,
                            stop={"converge": 1e-6, "color": "count"}, iterations=100,
                            cycle=20, colors=NIGHT, inside=BLACK)
        )  # fmt: skip
        live(nova, fractal={"kernel": "iterate", "window": nova_window, "z0": "1", "c": "p",
             "step": "z - a*(z^3 - 1)/(3*z^2) + c",
             "stop": {"converge": 1e-6, "color": "count"}, "iterations": 100, "cycle": 20,
             "colors": NIGHT, "inside": BLACK}, label="nova")  # fmt: skip
        still(self, title, nova)
