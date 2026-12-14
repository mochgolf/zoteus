"""Small, synthetic checks. No PDFs, model downloads or Zoteus process required."""

import sqlite3
import unittest
from enrich import enrich, number
from evaluate import judge, summarize


class EvidenceTests(unittest.TestCase):
    def test_conflicting_numbers_and_supplements(self):
        self.assertIsNone(number("formula", {"raw": "X (1)", "latex": r"X\tag{2}"}))
        self.assertEqual(number("table", {"caption": "TABLE IV. Results"}), "iv")
        self.assertEqual(number("figure", {"caption": "Fig. S4 Clouds"}), "s4")
        self.assertIsNone(number("figure", {"caption": "See Fig. 3."}))

    def test_unique_references_are_variant_local(self):
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        db.executescript("""
        CREATE TABLE evidence(id,variant,page,kind,payload,attachment);
        CREATE TABLE focus(id,digest,label,refs,lead);
        CREATE TABLE vectors(digest PRIMARY KEY,body,vector);
        INSERT INTO evidence VALUES
            ('a','layout',2,'figure','{"caption":"Figure 5 Cloud height"}','A'),
            ('b','hybrid',2,'figure','{"caption":"Figure 5 Cloud height"}','A'),
            ('c','layout',3,'figure','{"caption":"Figure 5 Other data"}','A'),
            ('d','hybrid',2,'figure','{"caption":"Figure 5 Other article"}','B');
        """)
        location = dict(
            page_no=1, bbox=dict(t=70, b=40, l=20, r=90, coord_origin="BOTTOMLEFT")
        )
        doc = {
            "pages": {"1": {"size": {"height": 100}}},
            "texts": [
                dict(
                    label="text",
                    text="The comparison in Fig. 5 includes lidar estimates.",
                    prov=[location],
                ),
                dict(label="caption", text="Figure 5 Not a reference", prov=[location]),
            ],
        }
        enrich(db, dict(attachment="A"), doc)
        refs = dict(db.execute("SELECT id,refs FROM focus"))
        self.assertNotIn("d", refs)
        self.assertEqual(refs["a"], "[]")
        self.assertEqual(refs["c"], "[]")
        self.assertIn("lidar", refs["b"])
        self.assertNotIn("Not a reference", refs["b"])
        self.assertIn("[20, 30, 90, 60]", refs["b"])

    def test_usable_is_not_page_or_expansion(self):
        target = dict(
            kind="figure",
            answer=True,
            group="semantic",
            a="key",
            p=2,
            oid="match",
            usable=True,
        )
        gold = {
            "a": target,
            "b": dict(target, usable=False),
            "c": dict(target, answer=False),
            "d": dict(target, answer=False),
        }
        hits = [dict(a="key", p=2, id="other", peers=["match"])]
        run = {k: dict(hits=hits, seconds=0.1) for k in gold}
        run["d"]["hits"] = []
        s = summarize(list(judge(gold, run)))
        self.assertEqual(
            (s["yes"], s["no"], s["fp"], s["page1"], s["usable1"], s["expanded1"]),
            (2, 2, 1, 2, 0, 1),
        )
        run["a"]["hits"] = hits * 2
        with self.assertRaises(ValueError):
            list(judge(gold, run))


if __name__ == "__main__":
    unittest.main()
