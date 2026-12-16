"""Synthetic regressions for caption boundaries and explicit panel markers."""

import unittest

from ground import captions
from panels import native_parts, panel_union, split


class PanelLayoutTest(unittest.TestCase):
    def setUp(self):
        self.main = {
            "label": "6",
            "obj": {
                "box": [40, 40, 240, 235],
                "caption": "Fig. 6: lower",
                "geometry": {
                    "side": "below",
                    "state": "aligned",
                    "captionBox": [45, 241, 235, 258],
                },
            },
        }
        self.cap = captions([], [(49, 130, 230, 143, "Fig. 5: upper")])

    def test_split_without_parser_caption(self):
        parts = split(self.main, self.cap, {"6"})
        self.assertEqual([p[1] for p in parts], ["5", "6"])
        self.assertEqual(parts[0][0], [40, 40, 240, 128])
        self.assertEqual(parts[1][0], [40, 145, 240, 235])

    def test_no_cross_column(self):
        caps = captions([], [(285, 120, 478, 135, "Fig. 5: other column")])
        self.assertIsNone(split(self.main, caps, {"6"}))
        prose = captions(
            [], [(45, 130, 210, 156, "Fig. 5 shows the measured quantities.")]
        )
        self.assertIsNone(split(self.main, prose, {"6"}))

    def test_unsafe_split_is_quarantined(self):
        self.assertEqual(split(self.main, self.cap, {"5", "6"}), [])
        self.assertEqual(split(self.main, [{**self.cap[0], "label": "2"}], {"6"}), [])
        self.assertEqual(
            split(self.main, [{**self.cap[0], "box": [45, 55, 223, 64]}], {"6"}), []
        )

    def test_boundaries_estimated_only_from_ordered_labels(self):
        left = (15, 94, 80, 107, "(a) Comparison")
        right = (106, 94, 190, 107, "(b) Comparison")

        def read(blocks):
            return native_parts([10, 20, 200, 90], [10, 111, 200, 130], blocks)

        self.assertEqual([a["name"] for a in read([right, left])], ["a", "b"])
        self.assertEqual(read([left, right, left]), [])
        self.assertEqual(read([left, (106, 94, 190, 107, "(c) Gap")]), [])
        self.assertEqual(read([left, (106, 94, 190, 137, "(b) After the parent")]), [])

    def test_shared_label_union_is_not_allowed_to_cross_another_caption(self):
        upper = {
            "label": None,
            "obj": {"box": [18, 30, 112, 114], "geometry": {"state": "unlocated"}},
        }
        bottom = {
            "label": "5",
            "obj": {
                "box": [18, 118, 112, 205],
                "geometry": {
                    "state": "assigned",
                    "side": "below",
                    "captionBox": [18, 209, 120, 235],
                },
            },
        }
        right = {
            "label": None,
            "obj": {"box": [120, 30, 300, 205], "geometry": {"state": "unlocated"}},
        }
        rows = [bottom, upper, right]
        words = [
            (10, 31, 15, 38, "a)"),
            (10, 117, 15, 122, "b)"),
            (120, 31, 126, 39, "c)"),
        ]
        group = panel_union(bottom, rows, [], words)
        self.assertEqual([part["name"] for _, part in group], list("abc"))
        self.assertEqual(group[0][1]["box"][0], 10)
        self.assertEqual(panel_union(bottom, rows, self.cap, words), [])
        self.assertEqual(panel_union(bottom, rows, [], words[1:]), [])


if __name__ == "__main__":
    unittest.main()
