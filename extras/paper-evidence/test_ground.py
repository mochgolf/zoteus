"""Deterministic layout checks with synthetic page coordinates."""

import unittest

import pymupdf
from ground import (
    align,
    appendix_start,
    mark_numbering,
    align_tables,
    anchor,
    captions,
    comparison_columns,
    extend_panels,
    formula_context,
    formula_region,
    groups,
    layout_box,
    table_prose,
)



class CaptionIdentityTests(unittest.TestCase):
    def test_native_heading_requires_an_independent_title_at_the_same_location(self):
        block = (10, 2, 95, 24, "Table 2\nComparison of models\n")
        entries = [("text", "Comparison of models", [10, 10, 94, 22])]
        self.assertEqual(captions(entries, [block])[0]["label"], "2")
        for bad in ([], [("text", entries[0][1], [101, 10, 198, 24])]):
            self.assertFalse(captions(bad, [block]))
        self.assertFalse(captions(entries, [(*block[:4], block[4].replace("\n", " "))]))

    def test_section_requires_a_unique_new_page_confirmed_in_the_original(self):
        from unittest.mock import Mock
        page = Mock()
        page.get_text.return_value = "Appendix\nFirst paragraph"
        heading = ("section_header", "Appendix", [12, 54, 63, 68])
        self.assertEqual(appendix_start({2: [heading]}, [page, page]), 2)
        self.assertIsNone(appendix_start({1: [heading], 2: [heading]}, [page, page]))
        self.assertIsNone(appendix_start({1: [("text", "Earlier", [10, 30, 50, 46]), heading]}, [page]))
        page.get_text.return_value = "See Appendix for details."
        self.assertIsNone(appendix_start({1: [heading]}, [page]))

    @staticmethod
    def pair(label, page):
        return [
            dict(kind="table", page=p, label=label,
                 cap=dict(box=[0, 10, 100, 20], source="caption", label=label, text=f"Table {label} case {p}"),
                 obj={"geometry": {"state": "aligned"}})
            for p in (page, page + 10)
        ]

    def test_disjoint_number_series_keep_page_identity(self):
        rows = self.pair("1", 2) + self.pair("3", 4)
        mark_numbering(rows, 10)
        self.assertEqual([x["obj"]["geometry"]["numbering"]["section"] for x in rows],
                         ["main", "appendix"] * 2)

    def test_lone_repetition_continuation_and_shared_claim_do_not_resolve(self):
        for why in ("lone", "continued", "repaired", "shared", "same_side"):
            rows = self.pair("1", 2) + self.pair("2", 4)
            if why == "lone":
                rows = rows[:2]
            elif why == "continued":
                rows[1]["cap"]["text"] += " (continued)"
            elif why == "repaired":
                rows[1]["obj"]["geometry"]["state"] = "repaired"
            elif why == "shared":
                rows[2]["page"] = rows[0]["page"]
            else:
                rows[1]["page"] = 4
            mark_numbering(rows, 10)
            self.assertFalse(any("numbering" in r["obj"]["geometry"] for r in rows), why)


class FormulaContextTests(unittest.TestCase):
    @staticmethod
    def row(name, box, kind="formula"):
        return {"old": name, "kind": kind, "obj": {"box": box}}

    def test_split_definition_and_next_introduction(self):
        rows = [self.row("a", [30, 30, 90, 45]), self.row("b", [30, 80, 90, 98])]
        block = (10, 50, 130, 75, "where x is the radius. The vol-\nume is given by:")
        hints = formula_context(rows, [block])
        self.assertEqual(
            hints, {"a": "where x is the radius.", "b": "The volume is given by:"}
        )
        self.assertEqual(formula_context(rows[::-1], [block]), hints)
        ambiguous = (*block[:4], "where the volume is defined as:")
        self.assertEqual(formula_context(rows, [ambiguous]), {})

    def test_no_borrowing_from_other_columns_ties_or_closer_objects(self):
        row = self.row("a", [30, 90, 90, 115])
        block = (10, 50, 120, 70, "The pressure is defined as:")
        for other in [
            self.row("b", [40, 92, 105, 130]),
            self.row("b", [40, 75, 105, 85], "table"),
        ]:
            self.assertEqual(formula_context([row, other], [block]), {})
        for box in ([170, 80, 205, 101], [35, 155, 105, 175]):
            self.assertEqual(formula_context([self.row("b", box)], [block]), {})
        nearer = self.row("b", [40, 75, 105, 85])
        nearer["lead"] = "Existing introduction"
        self.assertEqual(formula_context([row, nearer], [block]), {"b": block[4]})


class CaptionTests(unittest.TestCase):
    def test_coordinate_origin(self):
        doc = {"pages": {"3": {"size": {"height": 600}}}}
        box = {"l": 10, "t": 480, "r": 50, "b": 455, "coord_origin": "BOTTOMLEFT"}
        self.assertEqual(
            layout_box(doc, {"page_no": 3, "bbox": box}), [10, 120, 50, 145]
        )

    def test_caption_source_preference_and_prose(self):
        box = [10, 101, 120, 113]
        found = captions(
            [
                ("caption", "Fig. 2. Reference", box),
                ("caption", "Fig. 5 shows data", box),
                ("text", "Fig. 1. Not a caption", box),
            ],
            [
                (*box, "Fig. 2. Reference"),
                (*box, "Figure 7 shows more"),
                (12, 150, 97, 162, "TABLE III: scores"),
            ],
        )
        self.assertEqual(
            [(v["label"], v["source"]) for v in found],
            [("2", "caption"), ("iii", "pdf")],
        )

    def test_two_rows_and_different_columns(self):
        caps = captions(
            [
                ("caption", "Fig. 2. First", [10, 61, 120, 73]),
                ("caption", "Fig. 3. Next", [10, 156, 120, 169]),
                ("caption", "Fig. 4. Other column", [140, 144, 260, 157]),
            ],
            [],
        )
        proof, cap = align("figure", [10, 76, 120, 142], "2", caps)
        self.assertEqual(
            (proof["state"], proof["priorLabel"], cap["label"]), ("repaired", "2", "3")
        )
        self.assertEqual(proof["side"], "below")

    def test_close_alternatives_and_weak_evidence(self):
        b = [10, 76, 120, 142]
        caps = captions(
            [
                ("caption", "Fig. 3. First", [10, 151, 120, 161]),
                ("caption", "Fig. 4. Other", [10, 153, 120, 163]),
            ],
            [],
        )
        for options in [caps, captions([], [(10, 151, 120, 161, "Fig. 3. First")])]:
            proof, cap = align("figure", b, "2", options)
            self.assertIsNone(cap)
            self.assertEqual(proof["state"], "ambiguous")
        self.assertEqual(align("figure", b, "2", [])[0]["state"], "unlocated")

    def test_table_title_above_and_kind(self):
        caps = captions([("caption", "Table II. Time", [10, 30, 124, 41])], [])
        bbox = [10, 46, 122, 113]
        self.assertEqual(align("table", bbox, "ii", caps)[0]["side"], "above")
        self.assertEqual(align("figure", bbox, "2", caps)[0]["state"], "unlocated")

    def test_disjoint_tables_claim_physical_titles_in_either_order(self):
        for side, x in [("left", 0), ("right", 240)]:
            for reverse in (True, False):
                upper = {"label": "ii", "obj": {"box": [120, 10, 220, 64]}}
                lower = {"label": "ii", "obj": {"box": [120, 94, 220, 164]}}
                caps = captions(
                    [("caption", "Table II: First", [120, 70, 220, 90])],
                    [(x, 95, x + 100, 152, "Table IX: Other")],
                )
                align_tables([lower, upper] if reverse else [upper, lower], caps)
                self.assertEqual(upper["proof"]["side"], "below")
                self.assertEqual(lower["proof"]["side"], side)
                self.assertEqual(lower["label"], "ix")
                self.assertEqual(lower["obj"]["caption"], "Table IX: Other")
                self.assertEqual(lower["proof"]["priorLabel"], "ii")

    def test_no_title_by_elimination_for_continuations_or_other_columns(self):
        for other in ([], [(155, 112, 240, 124, "Table 2: Unrelated")]):
            rows = [
                {"label": "1", "obj": {"box": [10, t, 135, t + 60]}} for t in [10, 96]
            ]
            caps = captions([("caption", "Table 1: Shared", [10, 74, 135, 90])], other)
            align_tables(rows, caps)
            for r in rows:
                self.assertIsNone(r["cap"])
                self.assertEqual(r["proof"]["state"], "ambiguous")
                self.assertNotIn("updated", r)

    def test_full_width_then_stacked_column(self):
        rows = [
            {"label": str(i), "obj": {"box": [10, t, w, t + 60]}}
            for i, t, w in [(1, 10, 275), (2, 96, 135), (3, 182, 135)]
        ]
        caps = captions(
            [
                ("caption", f"Table {i}: Measurement", [10, t, w, t + 18])
                for i, t, w in [(1, 74, 275), (2, 160, 135), (3, 246, 135)]
            ],
            [],
        )
        align_tables(rows, caps)
        self.assertEqual([r["proof"]["side"] for r in rows], ["below"] * 3)
        self.assertTrue(all(r["cap"]["label"] == r["label"] for r in rows))

    def test_table_context_preserves_explanations_but_excludes_other_tables(self):
        rows = [{"obj": {"box": [10, 20, 210, 80]}}]
        caps = captions([("caption", "Table 2: Values", [10, 85, 208, 98])], [])
        author = (10, 104, 206, 133, "Table 2 shows how the error changes.")
        raw = [
            (11, 22, 207, 71, "Method Score"),
            (11, 84, 207, 98, "Table 2: Values"),
            author,
        ]
        self.assertEqual(table_prose(raw, rows, caps), [author])

    def test_extend_and_group_only_subpanels(self):
        cap = captions([("caption", "Fig. 4. Results", [72, 100, 113, 112])], [])[0]
        rows = [
            {
                "kind": "figure",
                "obj": {"box": [x, 10, x + 54, 80]},
                "page": 1,
                "label": None,
                "proof": {"state": "unlocated"},
            }
            for x in [0, 60, 120]
        ]
        rows[1].update(cap=cap, label="4", proof={"state": "aligned", "side": "below"})
        extend_panels(rows, {1: []})
        self.assertEqual(list(groups(rows)), [])
        extend_panels(rows, {1: [("caption", "(a) Run", [0, 83, 48, 92])]})
        self.assertEqual(
            [r["proof"]["state"] for r in rows], ["panel", "aligned", "panel"]
        )
        self.assertEqual([b for _, b in groups(rows)], [[0, 10, 174, 80]])
        rows[1]["proof"]["state"] = "repaired"
        self.assertEqual(list(groups(rows)), [])


class RegionTests(unittest.TestCase):
    tag = (230, 30, 249, 44, "(6b)")

    def setUp(self):
        self.display = [10, 20, 250, 54]
        self.words = [(10, 23, 15, 32, "a"), (21, 40, 85, 51, "b")]
        doc = pymupdf.open()
        self.addCleanup(doc.close)
        self.page = doc.new_page()

    def test_full_display_and_two_line_expression_remain_addressable(self):
        obj = {"box": self.display}
        words = [self.tag, *self.words, (260, 25, 270, 51, "next column")]
        self.page.draw_line((20, 35), (80, 35))
        formula_region(obj, "6b", words, self.page)
        self.assertEqual(obj["box"], self.display)
        self.assertEqual(obj["bodyBox"], [10, 20, 87, 54])
        self.assertEqual(obj["numberBox"], list(self.tag[:4]))

    def test_do_not_cut_through_symbols_or_infer_a_missing_tag(self):
        for extra in [
            [],
            [(*self.tag[:4], "(7)")],
            [self.tag, self.tag],
            [self.tag, (170, 30, 211, 40, "+y")],
        ]:
            obj = {"box": self.display}
            formula_region(obj, "6b", self.words + extra, self.page)
            self.assertEqual(obj, {"box": self.display})
        self.page.draw_line((23, 31), (103, 31))
        formula_region(obj, "6b", self.words + [self.tag], self.page)
        self.assertEqual(obj, {"box": self.display})

    def test_retrieval_descriptor_preserves_matrix_and_does_not_invent_patterns(self):
        grid = [
            ["Setting", "Switch", "Switch", "Cost"],
            ["Setting", "Red", "Blue", "Cost"],
            ["A", "✓", "", "12"],
            ["B", r"\sqrt { }", r"\overline { { \sqrt { } } }", "13"],
        ]
        before = [r.copy() for r in grid]
        text = anchor("table", {"grid": grid, "caption": "Table I: Test"}, "", [])
        self.assertIn("2 Switch options", text)
        self.assertIn("Red Blue", text)
        self.assertEqual(grid, before)
        self.assertEqual(comparison_columns(grid[:3]), "")
        self.assertEqual(comparison_columns(grid + [["ragged"]]), "")
        self.assertEqual(comparison_columns(grid + [["C", "16", "17", "14"]]), "")


if __name__ == "__main__":
    unittest.main()
