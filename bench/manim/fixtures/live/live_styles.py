"""Mock film for Capy's live styles (Epo 2026-11-30): several style trees on one slide, and a
field coloured by its vectors' lengths as it moves."""

import numpy as np
from manimgx import (
    BLUE,
    DOWN,
    LEFT,
    RED,
    RIGHT,
    TEAL,
    UP,
    YELLOW,
    ArrowVectorField,
    Axes,
    Circle,
    Create,
    DecimalNumber,
    Dot,
    FadeIn,
    ManimColor,
    Scene,
    Text,
    ValueTracker,
    always_redraw,
    interpolate_color,
)

from cmv_manimgx import gradient, live, slider


def titled(scene, text):
    title = Text(text, font_size=30).to_corner(UP + LEFT)
    scene.play(FadeIn(title))
    return title


class LiveStyles(Scene):
    def construct(self):
        # 1. a graph's colour along a gradient and its width, an area's opacity, a ring's
        # width and fill, a dot's colour from three trees, and a number showing the area
        self.next_section("Style trees")
        title = titled(self, "Styles from sliders")
        axes = Axes(x_range=[-0.5, 3.5, 1], y_range=[-2.5, 2.5, 1], x_length=7, y_length=5).shift(0.4 * DOWN + 2.2 * LEFT)
        s = ValueTracker(0.5)
        k = ValueTracker(1.0)
        slider(s, 0, 1, label="style", name="s")
        slider(k, -1, 2, label="k")
        wave = always_redraw(
            lambda: axes.plot(
                lambda x: k.get_value() * np.sin(x),
                x_range=[0, 3],
                color=interpolate_color(BLUE, RED, s.get_value()),
                stroke_width=2 + 6 * s.get_value(),
            )
        )
        shade = always_redraw(lambda: axes.get_area(wave, x_range=(0, 3), color=(TEAL, YELLOW), opacity=0.15 + 0.6 * s.get_value()))
        ring = always_redraw(
            lambda: Circle(radius=0.7, color=YELLOW, stroke_width=2 + 10 * s.get_value(), fill_opacity=s.get_value()).move_to(
                3.6 * RIGHT + 0.6 * UP
            )
        )
        tint = always_redraw(lambda: Dot(5.2 * RIGHT + 0.6 * UP, radius=0.3, color=ManimColor((s.get_value(), 0.4, 1 - s.get_value()))))
        area_name = Text("area =", font_size=32).move_to(3.4 * RIGHT + 1.4 * DOWN)
        total = always_redraw(
            lambda: DecimalNumber(k.get_value() * (1 - np.cos(3)), num_decimal_places=2, font_size=40).next_to(area_name, RIGHT)
        )
        live(wave, axes=axes, y="k*sin(x)", x=(0, 3), label="wave", style={"stroke": gradient((BLUE, RED), "s"), "stroke_width": "2 + 6*s"})
        live(shade, axes=axes, area="k*sin(x)", x=(0, 3), label="shade", style={"fill_opacity": "0.15 + 0.6*s"})
        live(ring, label="ring", style={"stroke_width": "2 + 10*s", "fill_opacity": "s"})
        live(tint, label="tint", style={"fill": ("s", "0.4", "1 - s")})
        live(total, number="area", outputs={"area": (shade, "area")}, label="the area")
        self.play(Create(axes), Create(wave), FadeIn(shade), FadeIn(ring), FadeIn(tint), FadeIn(area_name), FadeIn(total))
        self.wait(0.5)

        # 2. a field coloured by its vectors' lengths (ManimGX's default), kept as it moves
        self.next_section("Field colours")
        # a slide cuts to the next, never fades (Epo 2026-12-01)
        self.remove(title, axes, wave, shade, ring, tint, area_name, total)
        title = titled(self, "Coloured by length")
        w = ValueTracker(1.0)
        slider(w, 0, 2, label="w")
        field = always_redraw(
            lambda: ArrowVectorField(
                lambda p: np.array([-p[1], w.get_value() * p[0], 0]) / 2,
                x_range=[-5.5, 5.5, 1],
                y_range=[-2.5, 2.5, 1],
            )
        )
        live(field, field=("-y/2", "w*x/2"), x=(-5.5, 5.5), y=(-2.5, 2.5), arrows=(12, 6), label="field")
        self.play(Create(field))
        self.wait(0.5)
