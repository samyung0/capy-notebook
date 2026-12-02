"""Mock film for Capy's live designs (format addendum 3): an L-system tree and a Koch snowflake
the viewer reshapes and grows, and a Barnsley fern that bends, drawn again by the page."""

import numpy as np
from manimgx import (
    DOWN,
    GREEN,
    LEFT,
    RIGHT,
    TEAL,
    UP,
    YELLOW,
    Create,
    FadeIn,
    Scene,
    Text,
    ValueTracker,
    always_redraw,
)

from cmv_manimgx import live, slider
from cmv_manimgx.designs import IFS, LSystem

TREE = {"F": "FF-[-F+F+F]+[+F-F-F]"}
SNOWFLAKE = {"F": "F+F--F+F"}


def fern(bend: float) -> list[list[float]]:
    """Barnsley's fern, its main map's shear `bend` (0.04 as Barnsley drew it)."""
    return [
        [0, 0, 0, 0.16, 0, 0],
        [0.85, bend, -bend, 0.85, 0, 1.6],
        [0.2, -0.26, 0.23, 0.22, 0, 1.6],
        [-0.15, 0.28, 0.26, 0.24, 0, 0.44],
    ]


FERN = [
    ["0", "0", "0", "0.16", "0", "0"],
    ["0.85", "b", "-b", "0.85", "0", "1.6"],
    ["0.2", "-0.26", "0.23", "0.22", "0", "1.6"],
    ["-0.15", "0.28", "0.26", "0.24", "0", "0.44"],
]


def titled(scene, text):
    title = Text(text, font_size=30).to_corner(UP + LEFT)
    scene.play(FadeIn(title))
    return title


class LiveDesigns(Scene):
    def construct(self):
        # 1. a branching tree: its angle, and how often its rule is applied
        self.next_section("Branching tree")
        title = titled(self, "An L-system tree")
        a = ValueTracker(22.5)
        n = ValueTracker(3)
        slider(a, 5, 45, label="angle", name="a", digits=1)
        slider(n, 1, 4, label="depth", name="n", digits=0)
        tree = always_redraw(
            lambda: LSystem(
                "F", TREE, angle=a.get_value(), depth=int(np.floor(n.get_value())),
                step=5.5 / 2 ** (np.floor(n.get_value()) + 1.5), start=(0.8, -3.6), color=GREEN,
                stroke_width=2,
            )
        )  # fmt: skip
        live(tree, lsystem={"axiom": "F", "rules": TREE, "angle": "a", "depth": "floor(n)",
             "step": "5.5/2^(d+1.5)", "start": ("0.8", "-3.6")}, label="tree")  # fmt: skip
        self.play(FadeIn(tree))
        self.wait(0.5)

        # 2. a Koch snowflake: grown to depth 5, its corners' angle bent
        self.next_section("Koch snowflake")
        # a slide cuts to the next, never fades (Epo 2026-12-01)
        self.remove(title, tree)
        title = titled(self, "A Koch snowflake")
        k = ValueTracker(2)
        w = ValueTracker(60)
        slider(k, 0, 5, label="depth", name="k", digits=0)
        slider(w, 30, 85, label="angle", name="w", digits=0)

        def snowflake():
            d = int(np.floor(k.get_value()))
            return LSystem(
                "F--F--F", SNOWFLAKE, angle=w.get_value(), depth=d, step=5.4 / 3**d,
                start=(-1.9, 2.0), heading=0, color=TEAL, stroke_width=2,
            )  # fmt: skip

        flake = always_redraw(snowflake)
        live(flake, lsystem={"axiom": "F--F--F", "rules": SNOWFLAKE, "angle": "w",
             "depth": "floor(k)", "step": "5.4/3^d", "start": ("-1.9", "2.0"), "heading": "0"},
             label="snowflake")  # fmt: skip
        self.play(Create(flake))
        self.wait(0.5)

        # 3. Barnsley's fern by the chaos game, its fronds bent by the main map's shear
        self.next_section("Barnsley fern")
        self.remove(title, flake)
        title = titled(self, "An IFS fern")
        b = ValueTracker(0.04)
        slider(b, -0.1, 0.1, label="bend", name="b", digits=2)
        cloud = always_redraw(
            lambda: IFS(fern(b.get_value()), [1, 85, 7, 7], points=30000, color=YELLOW,
                        stroke_width=1.5).scale(0.65, about_point=np.zeros(3)).shift(3.4 * DOWN)
        )  # fmt: skip
        # the fern's maps as the scene shows them: scaled by 0.65 about the origin, moved down 3.4
        live(cloud, ifs={"maps": FERN, "weights": ["1", "85", "7", "7"], "points": 30000},
             axes=Scale(0.65, -3.4), label="fern")  # fmt: skip
        self.play(FadeIn(cloud))
        self.wait(0.5)


class Scale:
    """A stand-in for axes: scene point = k · (x, y) + (0, dy)."""

    def __init__(self, k: float, dy: float):
        self.k, self.dy = k, dy
        self.width = self.height = 8.0

    def c2p(self, x, y, z=0):
        return np.array([self.k * x, self.k * y + self.dy, 0.0])
