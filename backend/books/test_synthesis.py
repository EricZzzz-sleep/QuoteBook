from django.test import TestCase

from .models import ManualQuote, SynthesisCluster


class SynthesisClusterApiTests(TestCase):
    def make_manual_quote(self, text, source_title, author):
        resp = self.client.post(
            "/api/manual-quotes/",
            {"quote": text, "sourceTitle": source_title, "author": author, "tags": ["memory"], "page": 10},
            content_type="application/json",
        )
        self.assertEqual(resp.status_code, 201)
        return resp.json()["quote"]

    def make_item(self, quote_dict, relation="supports"):
        key = f"manual:{quote_dict['id']}"
        return {
            "quoteKey": key,
            "relation": relation,
            "snapshot": {
                "key": key,
                "quoteId": quote_dict["id"],
                "bookId": "",
                "kind": "manual",
                "quote": quote_dict["quote"],
                "note": quote_dict.get("note", ""),
                "sourceTitle": quote_dict["sourceTitle"],
                "author": quote_dict["author"],
                "page": quote_dict["page"],
                "color": quote_dict.get("color", "cover-teal"),
                "year": quote_dict.get("year", ""),
                "missing": False,
            },
        }

    def test_cluster_crud_optimistic_lock_and_missing_source_snapshot(self):
        q1 = self.make_manual_quote("Memory fades gently.", "Never Let Me Go", "Kazuo Ishiguro")
        q2 = self.make_manual_quote("Public remembrance is political.", "The Human Condition", "Hannah Arendt")

        create = self.client.post(
            "/api/clusters/",
            {
                "title": "Private vs Public Memory",
                "claimNote": "Ishiguro emphasizes intimate loss while Arendt centers public action.",
                "tags": ["memory", "politics"],
                "items": [self.make_item(q1, "supports"), self.make_item(q2, "contrasts")],
            },
            content_type="application/json",
        )
        self.assertEqual(create.status_code, 201)
        cluster = create.json()["cluster"]
        self.assertEqual(cluster["revision"], 1)
        self.assertEqual(len(cluster["items"]), 2)
        self.assertFalse(cluster["items"][0]["snapshot"]["missing"])

        url = f"/api/clusters/{cluster['id']}/"
        updated = self.client.patch(url, {"title": "Memory Tensions", "revision": 1}, content_type="application/json")
        self.assertEqual(updated.status_code, 200)
        self.assertEqual(updated.json()["cluster"]["revision"], 2)

        # Stale revision returns 409 Conflict
        stale = self.client.patch(url, {"title": "Stale Edit", "revision": 1}, content_type="application/json")
        self.assertEqual(stale.status_code, 409)

        # Deleting original quote keeps snapshot intact and flags missing=True
        self.assertEqual(self.client.delete(f"/api/manual-quotes/{q1['id']}/").status_code, 200)
        after_del = self.client.get(url).json()["cluster"]
        self.assertEqual(after_del["items"][0]["snapshot"]["quote"], "Memory fades gently.")
        self.assertTrue(after_del["items"][0]["snapshot"]["missing"])
        self.assertFalse(after_del["items"][1]["snapshot"]["missing"])

        # Backup v3 round-trip includes synthesisClusters
        backup = self.client.get("/api/backup/").json()
        self.assertEqual(len(backup["synthesisClusters"]), 1)
        SynthesisCluster.objects.all().delete()
        restored = self.client.post("/api/backup/restore/", data=backup, content_type="application/json")
        self.assertEqual(restored.status_code, 200)
        self.assertEqual(SynthesisCluster.objects.count(), 1)

        # Delete cluster
        self.assertEqual(self.client.delete(url).status_code, 200)
        self.assertEqual(self.client.get(url).status_code, 404)

    def test_cluster_validation_rejects_bad_item_count_and_relations(self):
        q1 = self.make_manual_quote("Only one.", "Book A", "Author A")
        # Too few items (< 2)
        r_few = self.client.post(
            "/api/clusters/",
            {"title": "Too small", "items": [self.make_item(q1, "supports")]},
            content_type="application/json",
        )
        self.assertEqual(r_few.status_code, 400)

        # Too many items (> 5)
        qs = [self.make_manual_quote(f"Quote {i}", f"Book {i}", "Author") for i in range(6)]
        r_many = self.client.post(
            "/api/clusters/",
            {"title": "Too big", "items": [self.make_item(q, "theme") for q in qs]},
            content_type="application/json",
        )
        self.assertEqual(r_many.status_code, 400)

        # Invalid relation
        r_rel = self.client.post(
            "/api/clusters/",
            {"title": "Bad rel", "items": [self.make_item(qs[0], "invalid"), self.make_item(qs[1], "supports")]},
            content_type="application/json",
        )
        self.assertEqual(r_rel.status_code, 400)
        self.assertEqual(ManualQuote.objects.count(), 7)
