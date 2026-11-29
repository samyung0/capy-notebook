"""A film whose graph, area, point, Riemann rectangles and curve follow a slider `a`."""

import numpy as np
from manimgx import (
    BLUE,
    GREEN,
    LEFT,
    RED,
    RIGHT,
    TAU,
    TEAL,
    UP,
    YELLOW,
    Axes,
    Create,
    Dot,
    FadeIn,
    ParametricFunction,
    Scene,
    Text,
    ValueTracker,
    always_redraw,
)

from cmv_manimgx import live, slider


class LiveDemo(Scene):
    def construct(self):
        self.next_section("Axes")
        axes = Axes(x_range=[-4, 4, 1], y_range=[-3, 3, 1], x_length=7.6, y_length=5.4)
        axes.shift(LEFT * 2.6 + 0.3 * UP)
        small = Axes(x_range=[-1.5, 1.5, 1], y_range=[-1.5, 1.5, 1], x_length=3.4, y_length=3.4)
        small.shift(RIGHT * 4.5 + 0.3 * UP)
        self.play(Create(axes), Create(small))

        self.next_section("a · sin x")
        a = ValueTracker(1.0)
        slider(a, 0.25, 2.5, label="a")

        def f(x):
            return a.get_value() * np.sin(x)

        def rectangles():
            dx = 4 / (np.floor(4 * a.get_value()) + 2)
            return axes.get_riemann_rectangles(
                graph, x_range=[-2, 2 - dx / 2], dx=dx, fill_opacity=0.45, color=(BLUE, GREEN)
            )

        graph = always_redraw(lambda: axes.plot(f, x_range=[-4, 4], color=YELLOW))
        rects = always_redraw(rectangles)
        area = always_redraw(lambda: axes.get_area(graph, x_range=(-2, 2), color=TEAL, opacity=0.3))
        dot = always_redraw(lambda: Dot(axes.c2p(1, f(1)), color=RED))
        curve = always_redraw(
            lambda: ParametricFunction(
                lambda t: small.c2p(np.cos(3 * t + a.get_value()), np.sin(2 * t)),
                t_range=[0, TAU],
                color=GREEN,
            )
        )
        live(graph, axes=axes, y="a*sin(x)", x=(-4, 4), label="y = a sin x")
        live(rects, axes=axes, riemann="a*sin(x)", x=(-2, 2), n="floor(4*a)+2", label="Riemann sum")
        live(area, axes=axes, area="a*sin(x)", x=(-2, 2), label="Area on [-2, 2]")
        live(dot, axes=axes, at=("1", "a*sin(1)"), label="(1, a sin 1)")
        live(curve, axes=small, xy=("cos(3*t + a)", "sin(2*t)"), t=(0, TAU), label="Lissajous")

        title = Text("Drag a", font_size=30).to_corner(UP + LEFT)
        self.play(Create(graph), Create(curve), FadeIn(title))
        self.play(FadeIn(rects), FadeIn(area))
        self.play(FadeIn(dot))
        self.play(a.animate.set_value(2.0), run_time=1.5)
        self.play(a.animate.set_value(1.0), run_time=1.5)
        self.wait(0.5)
