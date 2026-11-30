"""Mock films for Capy's live sliders: each kind, and the known limits (Epo 2026-11-29)."""

import numpy as np
from manimgx import (
    BLUE,
    DOWN,
    GREEN,
    LEFT,
    ORANGE,
    PINK,
    RED,
    RIGHT,
    TAU,
    TEAL,
    UP,
    WHITE,
    YELLOW,
    Axes,
    Create,
    DecimalNumber,
    Dot,
    FadeIn,
    ParametricFunction,
    Scene,
    Text,
    ValueTracker,
    always_redraw,
)

from cmv_manimgx import interactive, live, slider


def titled(scene, text):
    title = Text(text, font_size=30).to_corner(UP + LEFT)
    scene.play(FadeIn(title))
    return title


class LiveKinds(Scene):
    def construct(self):
        # 1. two sliders on one graph, its area and a point on it
        self.next_section("Two sliders")
        title = titled(self, "y = a sin(kx)")
        axes = Axes(x_range=[-4, 4, 1], y_range=[-3, 3, 1], x_length=10, y_length=5.6).shift(0.4 * DOWN)
        a = ValueTracker(1.0)
        k = ValueTracker(1.0)
        slider(a, 0.25, 2.5, label="a")
        slider(k, 0.5, 3, label="k")
        graph = always_redraw(lambda: axes.plot(lambda x: a.get_value() * np.sin(k.get_value() * x), x_range=[-4, 4], color=YELLOW))
        area = always_redraw(lambda: axes.get_area(graph, x_range=(-2, 2), color=BLUE, opacity=0.35))
        dot = always_redraw(lambda: Dot(axes.c2p(1, a.get_value() * np.sin(k.get_value())), color=RED))
        live(graph, axes=axes, y="a*sin(k*x)", x=(-4, 4), label="graph")
        live(area, axes=axes, area="a*sin(k*x)", x=(-2, 2), label="area")
        live(dot, axes=axes, at=("1", "a*sin(k)"), label="point")
        self.play(Create(axes), Create(graph))
        self.play(FadeIn(area), FadeIn(dot))
        self.wait(0.5)

        # 2. an asymptote that moves: the line breaks, never drawn across
        self.next_section("Asymptote")
        self.play(*(FadeOut_(m) for m in (axes, graph, area, dot, title)))
        title = titled(self, "y = 1 / (x - c)")
        axes = Axes(x_range=[-4, 4, 1], y_range=[-3, 3, 1], x_length=10, y_length=5.6).shift(0.4 * DOWN)
        c = ValueTracker(0.5)
        slider(c, -2, 2, label="c")

        def hyperbola():
            cv = c.get_value()
            # one curve in two pieces, each running off the frame (|y| up to 12), as Capy draws it
            left = axes.plot(lambda x: 1 / (x - cv), x_range=[-4, cv - 1 / 12], color=ORANGE)
            right = axes.plot(lambda x: 1 / (x - cv), x_range=[cv + 1 / 12, 4], color=ORANGE)
            left.append_vectorized_mobject(right)
            return left

        curve = always_redraw(hyperbola)
        live(curve, axes=axes, y="1/(x-c)", x=(-4, 4), label="hyperbola")
        self.play(Create(axes), Create(curve))
        self.wait(0.5)

        # 3. a Riemann sum of up to 200 rectangles in a gradient, kept as n moves (the exporter
        # records the film's two colours; Capy mixes each rectangle's as color_gradient does)
        self.next_section("Riemann gradient, kept")
        self.play(*(FadeOut_(m) for m in (axes, curve, title)))
        title = titled(self, "Riemann sum, its gradient kept")
        axes = Axes(x_range=[-0.5, 3.5, 1], y_range=[-0.5, 2.5, 1], x_length=10, y_length=5.6).shift(0.4 * DOWN)
        m = ValueTracker(8)
        slider(m, 2, 200, label="n", digits=0, name="m")
        f = axes.plot(lambda x: 1 + np.sin(2 * x) / 2, x_range=[0, 3], color=WHITE)

        def rects():
            dx = 3 / np.floor(m.get_value())
            return axes.get_riemann_rectangles(f, x_range=[0, 3 - dx / 2], dx=dx, fill_opacity=0.6, color=(BLUE, YELLOW))

        bars = always_redraw(rects)
        live(bars, axes=axes, riemann="1 + sin(2*x)/2", x=(0, 3), n="floor(m)", rule="left", label="rectangles")
        self.play(Create(axes), Create(f))
        self.play(FadeIn(bars))
        self.wait(0.5)

        # 4. the film's own number follows the slider (its digits laid out again in its font)
        self.next_section("The number follows")
        self.play(*(FadeOut_(o) for o in (axes, f, bars, title)))
        title = titled(self, "y = b x²")
        axes = Axes(x_range=[-3, 3, 1], y_range=[-1, 5, 1], x_length=9, y_length=5.6).shift(0.4 * DOWN + LEFT)
        b = ValueTracker(0.5)
        slider(b, 0.1, 2, label="b")
        parabola = always_redraw(lambda: axes.plot(lambda x: b.get_value() * x**2, x_range=[-3, 3], color=GREEN))
        name = Text("b =", font_size=36).to_edge(RIGHT, buff=1.6).shift(UP)
        number = always_redraw(lambda: DecimalNumber(b.get_value(), num_decimal_places=2, font_size=40).next_to(name, RIGHT))
        live(parabola, axes=axes, y="b*x^2", x=(-3, 3), label="parabola")
        live(number, number="b", label="b's value")
        self.play(Create(axes), Create(parabola), FadeIn(name), FadeIn(number))
        self.wait(0.5)

        # 5. a filled live area drawn over a dot you can drag: the press goes through the area
        self.next_section("The dot under the area")
        self.play(*(FadeOut_(o) for o in (axes, parabola, name, number, title)))
        title = titled(self, "Drag the dot (under the area)")
        axes = Axes(x_range=[-4, 4, 1], y_range=[-2, 3, 1], x_length=10, y_length=5.2).shift(0.5 * DOWN)
        h = ValueTracker(1.5)
        slider(h, 0.5, 2.5, label="h")
        bump = always_redraw(lambda: axes.plot(lambda x: h.get_value() * np.exp(-(x**2) / 2), x_range=[-4, 4], color=TEAL))
        under = always_redraw(lambda: axes.get_area(bump, x_range=(-3, 3), color=TEAL, opacity=0.45))
        free = Dot(axes.c2p(0.4, 0.4), color=PINK, radius=0.14)
        outside = Dot(axes.c2p(3.4, 1.8), color=PINK, radius=0.14)
        interactive(free, label="dot under the area")
        interactive(outside, label="dot in the open")
        live(bump, axes=axes, y="h*exp(-x^2/2)", x=(-4, 4), label="bump")
        live(under, axes=axes, area="h*exp(-x^2/2)", x=(-3, 3), label="area")
        self.play(Create(axes), FadeIn(free), FadeIn(outside))
        self.play(Create(bump), FadeIn(under))
        self.wait(0.5)

        # 6. curves on two whole-number sliders (digits 0)
        self.next_section("Curves")
        self.play(*(FadeOut_(o) for o in (axes, bump, under, free, outside, title)))
        title = titled(self, "x = sin(pt), y = sin(qt)")
        axes = Axes(x_range=[-1.5, 1.5, 1], y_range=[-1.5, 1.5, 1], x_length=5.6, y_length=5.6).shift(0.4 * DOWN)
        pp = ValueTracker(3)
        qq = ValueTracker(2)
        slider(pp, 1, 7, label="p", digits=0, name="p")
        slider(qq, 1, 7, label="q", digits=0, name="q")
        figure = always_redraw(
            lambda: ParametricFunction(
                lambda t: axes.c2p(np.sin(pp.get_value() * t), np.sin(qq.get_value() * t)), t_range=[0, TAU], color=GREEN
            )
        )
        live(figure, axes=axes, xy=("sin(p*t)", "sin(q*t)"), t=(0, TAU), samples=1200, label="Lissajous")
        self.play(Create(axes), Create(figure))
        self.wait(0.5)


def FadeOut_(mob):
    from manimgx import FadeOut

    return FadeOut(mob)


class LiveNoSlides(Scene):
    """One section: the slider shows at the film's end."""

    def construct(self):
        axes = Axes(x_range=[0, 2, 0.5], y_range=[0, 4, 1], x_length=8, y_length=5.4).shift(0.3 * DOWN)
        p = ValueTracker(1.0)
        slider(p, 0.5, 3, label="power", name="p")
        graph = always_redraw(lambda: axes.plot(lambda x: x ** p.get_value(), x_range=[0, 2], color=YELLOW))
        dot = always_redraw(lambda: Dot(axes.c2p(1.5, 1.5 ** p.get_value()), color=RED))
        live(graph, axes=axes, y="x^p", x=(0, 2), label="x to the p")
        live(dot, axes=axes, at=("1.5", "1.5^p"), label="point")
        title = Text("y = x to the power p", font_size=30).to_corner(UP + LEFT)
        self.play(Create(axes), FadeIn(title))
        self.play(Create(graph), FadeIn(dot))
        self.wait(0.5)
