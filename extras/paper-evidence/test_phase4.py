"""Synthetic geometry checks. No documents, weights or model server required."""

import unittest

from complete import stacked_parts, table_notes, vertical_labels
from pdf_bridge import attribute


class TestParent(unittest.TestCase):
    def setUp(self):
        self.box = [10, 115, 215, 195]
        self.labels = [
            (90, 95, 128, 102, "(a) upper"),
            (90, 199, 128, 208, "(b) lower"),
        ]
        self.crop = {
            "box": self.box,
            "geometry": {
                "state": "aligned",
                "side": "below",
                "captionBox": [10, 212, 215, 230],
            },
        }
        self.shapes = [[10, 8, 215, 90], self.box, [238, 8, 445, 90]]

    def parts(self, caps=None, neighbors=None):
        labels = vertical_labels(self.crop, self.labels)
        return stacked_parts(labels, self.box, caps or [], self.shapes, neighbors or [])

    def test_missing_top_graphic_recovered_from_native_shapes(self):
        self.assertEqual(
            [p["box"] for p in self.parts()], [[10, 8, 215, 102], [10, 115, 215, 208]]
        )

    def test_refuse_other_caption_competing_box_or_missing_label(self):
        self.assertFalse(self.parts([{"box": [20, 100, 201, 110]}]))
        self.assertFalse(self.parts(neighbors=[self.shapes[0]]))
        self.labels.pop(0)
        self.assertFalse(self.parts())

    def test_nearby_prose_is_not_a_note(self):
        blocks = [
            (10, 199, 220, 210, "Noteworthy change"),
            (280, 199, 400, 212, "Note: other table"),
            (10, 205, 210, 221, "Note: same column"),
        ]
        self.assertEqual(
            [s["text"] for s in table_notes(self.box, blocks)], ["Note: same column"]
        )


class TestAttribution(unittest.TestCase):
    def setUp(self):
        self.box = [5, 10, 205, 180]
        self.target = {"page": 1, "box": self.box, "neighbors": [[250, 10, 450, 180]]}
        self.style = {"color": [0, 1, 0], "dash": None}
        axis = {"scale": "linear", "range": [-1, 1], "r2": 1.0}
        verify = {**axis, "ticks": [{"raw": str(i), "value": i} for i in (-1, 0, 1)]}
        self.chart = {
            "chart_id": "p0",
            "region_bbox": self.box,
            "x_axis": axis,
            "y_axis": axis,
            "verification_card": {
                "x_axis": verify,
                "y_axis": verify,
                "series": [{**self.style, "label": "A"}],
            },
            "series": [
                {
                    "kind": "curve",
                    "axis": "left",
                    "style": self.style,
                    "label": "A",
                    "points": [[-1, -1], [0, 0], [1, 1]],
                }
            ],
        }

    def read(self, status="ok", page=1):
        return attribute(
            {"status": status, "page": page, "charts": [self.chart]},
            self.target,
            [0, 0, 500, 600],
        )

    def test_ok_only_yields_estimates(self):
        r = self.read()
        self.assertEqual(r["state"], "candidate")
        self.assertFalse(r["citable"])
        self.assertEqual(r["origin"], "digitized_vector_geometry")

    def test_never_release_wrong_region_or_wrong_page(self):
        self.assertNotIn("series", self.read(page=2))
        self.chart["region_bbox"] = self.target["neighbors"][0]
        r = self.read()
        self.assertNotIn("series", r)
        self.assertEqual(r["reason"], "wrong_region")
        self.assertEqual(r["regions"][0]["rival"], 1)

    def test_legend_tick_and_dual_axis(self):
        for status in ["declined", "needs_hint"]:
            self.assertEqual(self.read(status)["reason"], status)
        self.chart["verification_card"]["series"][0]["label"] = "B"
        self.assertEqual(self.read()["reason"], "ambiguous_legend")
        self.chart["verification_card"]["x_axis"]["ticks"][0]["raw"] = "1"
        self.assertEqual(self.read()["reason"], "uncertain_ticks")
        self.chart["y_axis_right"] = {"scale": "linear"}
        self.assertEqual(self.read()["reason"], "dual_axis")

    def test_competing_panels(self):
        a = [5, 10, 205, 88]
        b = [5, 90, 205, 180]
        self.target.update(parts=[{"name": "a", "box": a}, {"name": "b", "box": b}])
        self.assertEqual(self.read()["reason"], "choose_panel")
        self.target["panel"] = "a"
        self.chart["region_bbox"] = b
        self.assertNotIn("series", self.read())
        self.chart["region_bbox"] = a
        self.assertEqual(self.read()["state"], "candidate")


if __name__ == "__main__":
    unittest.main()
