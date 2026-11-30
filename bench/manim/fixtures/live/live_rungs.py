"""Mock films for Capy's live sliders, rungs 4 and 5: an implicit curve, a vector field and
streamlines (LiveRungs), a surface z = f(x, y) and a parametric surface (LiveSurfaces)."""

import numpy as np
from manimgx import (
    BLUE,
    DEGREES,
    DOWN,
    GREEN,
    LEFT,
    ORANGE,
    TAU,
    TEAL,
    UP,
    YELLOW,
    ArrowVectorField,
    Axes,
    Create,
    FadeIn,
    FadeOut,
    Scene,
    StreamLines,
    Surface,
    Text,
    ThreeDAxes,
    ThreeDScene,
    ValueTracker,
    always_redraw,
)

from cmv_manimgx import live, slider


def titled(scene, text):
    title = Text(text, font_size=30).to_corner(UP + LEFT)
    if isinstance(scene, ThreeDScene):
        scene.add_fixed_in_frame_mobjects(title)
    scene.play(FadeIn(title))
    return title


class LiveRungs(Scene):
    def construct(self):
        # 1. an implicit curve whose level moves: loops part and join
        self.next_section("Implicit curve")
        title = titled(self, "x² + y² + sin 3x sin 3y = a")
        axes = Axes(x_range=[-4, 4, 1], y_range=[-3, 3, 1], x_length=9, y_length=6.2).shift(0.4 * DOWN)
        a = ValueTracker(1.5)
        slider(a, 0.1, 4, label="a")

        def level():
            av = a.get_value()
            return axes.plot_implicit_curve(
                lambda x, y: x**2 + y**2 + np.sin(3 * x) * np.sin(3 * y) - av,
                color=YELLOW,
                min_depth=7,
                max_quads=6000,
            )

        curve = always_redraw(level)
        live(curve, axes=axes, implicit="x^2 + y^2 + sin(3*x)*sin(3*y) - a", x=(-4, 4), y=(-3, 3), grid=(160, 120), label="level curve")
        self.play(Create(axes), Create(curve))
        self.wait(0.5)

        # 2. a vector field turning from a spiral source to a sink
        self.next_section("Vector field")
        self.play(*(FadeOut(m) for m in (axes, curve, title)))
        title = titled(self, "(kx − y, x + ky)")
        k = ValueTracker(0.3)
        slider(k, -1, 1, label="k")
        field = always_redraw(
            lambda: ArrowVectorField(
                lambda p: np.array([k.get_value() * p[0] - p[1], p[0] + k.get_value() * p[1], 0]) / 2,
                color=TEAL,
                x_range=[-5.5, 5.5, 1],
                y_range=[-2.5, 2.5, 1],
            )
        )
        live(field, axes=None, field=("(k*x - y)/2", "(x + k*y)/2"), x=(-5.5, 5.5), y=(-2.5, 2.5), arrows=(12, 6), label="field")
        self.play(FadeIn(field))
        self.wait(0.5)

        # 3. streamlines of a pendulum-like field, damped by c
        self.next_section("Streamlines")
        self.play(*(FadeOut(m) for m in (field, title)))
        title = titled(self, "x′ = y, y′ = −sin x − c y")
        c = ValueTracker(0.2)
        slider(c, 0, 1, label="c")
        lines = always_redraw(
            lambda: StreamLines(
                lambda p: np.array([p[1], -np.sin(p[0]) - c.get_value() * p[1], 0]),
                color=ORANGE,
                x_range=[-5, 5, 2],
                y_range=[-2.5, 2.5, 1.25],
                noise_factor=0,
                padding=1,
                dt=0.05,
                virtual_time=6,
                stroke_width=2,
            )
        )
        live(lines, axes=None, stream=("y", "-sin(x) - c*y"), x=(-5, 5), y=(-2.5, 2.5), lines=(6, 5), dt=0.05, steps=121, box=(-6, 6, -3.5, 3.5), label="streamlines")
        self.play(FadeIn(lines))
        self.wait(0.5)


class LiveSurfaces(ThreeDScene):
    def construct(self):
        self.set_camera_orientation(phi=65 * DEGREES, theta=-50 * DEGREES)
        # 4. z = a sin x cos y, coloured by height
        self.next_section("Surface")
        title = titled(self, "z = a sin x cos y")
        axes = ThreeDAxes(x_range=[-3, 3, 1], y_range=[-3, 3, 1], z_range=[-1.5, 1.5, 0.5], x_length=6, y_length=6, z_length=3)
        a = ValueTracker(1.0)
        slider(a, 0.25, 1.5, label="a")

        def wave():
            av = a.get_value()
            s = Surface(
                lambda u, v: axes.c2p(u, v, av * np.sin(u) * np.cos(v)),
                u_range=[-3, 3],
                v_range=[-3, 3],
                resolution=(48, 48),
                checkerboard_colors=False,
                stroke_width=0,
            )
            return s.set_fill_by_value(axes, colorscale=[(BLUE, -1.5), (GREEN, 0), (YELLOW, 1.5)])

        surface = always_redraw(wave)
        live(surface, axes=axes, z="a*sin(x)*cos(y)", x=(-3, 3), y=(-3, 3), grid=(64, 64), colormap=(-1.5, 1.5), label="surface")
        self.play(Create(axes), FadeIn(surface))
        self.wait(0.5)

        # 5. a strip whose twist a slider sets; its faces' edges go while it is live
        self.next_section("Parametric surface")
        self.play(*(FadeOut(m) for m in (axes, surface, title)))
        title = titled(self, "A strip twisted by w")
        w = ValueTracker(1.0)
        slider(w, 0, 3, label="w")

        def strip():
            tv = w.get_value()
            return Surface(
                lambda u, v: np.array(
                    [
                        (2 + v * np.cos(tv * u / 2)) * np.cos(u),
                        (2 + v * np.cos(tv * u / 2)) * np.sin(u),
                        v * np.sin(tv * u / 2),
                    ]
                ),
                u_range=[0, TAU],
                v_range=[-0.8, 0.8],
                resolution=(48, 6),
                checkerboard_colors=False,
                fill_color=GREEN,
            )

        band = always_redraw(strip)
        live(
            band,
            axes=None,
            xyz=("(2 + v*cos(w*u/2))*cos(u)", "(2 + v*cos(w*u/2))*sin(u)", "v*sin(w*u/2)"),
            u=(0, TAU),
            v=(-0.8, 0.8),
            grid=(96, 12),
            label="strip",
        )
        self.play(FadeIn(band))
        self.wait(0.5)
