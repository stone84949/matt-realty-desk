import json
import urllib.error
import urllib.request
import unittest
from tests import test_contact_import as fixtures


class Desk10xLocalTests(unittest.TestCase):
    setUp = fixtures.ContactImportTests.setUp
    tearDown = fixtures.ContactImportTests.tearDown

    def request(self, path, method="GET", body=None):
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.http.server_port}{path}",
            method=method,
            data=None if body is None else json.dumps(body).encode(),
            headers={"Content-Type": "application/json"},
        )
        try:
            with urllib.request.urlopen(req) as resp:
                return resp.status, json.load(resp), dict(resp.headers)
        except urllib.error.HTTPError as resp:
            return resp.code, json.load(resp), dict(resp.headers)

    def test_desk_deals_timeline_and_task_snooze_parity(self):
        status, contact, _ = self.request(
            "/api/contacts",
            "POST",
            {"first_name": "Hannah", "last_name": "Brooks", "type": "Buyer", "stage": "Active", "birthday": "1990-05-12"},
        )
        self.assertEqual(status, 201)

        status, deal, _ = self.request(
            "/api/deals",
            "POST",
            {
                "contact_id": contact["id"],
                "title": "412 Maple Ridge — Buyer",
                "side": "Buyer",
                "stage": "Under Contract",
                "property_address": "412 Maple Ridge Rd",
                "price": 500000,
                "commission_rate": 3.0,
                "closing_date": "2027-01-10",
            },
        )
        self.assertEqual(status, 201)
        self.assertEqual(deal["contact_name"], "Hannah Brooks")

        status, moved, _ = self.request(f"/api/deals/{deal['id']}", "PATCH", {"stage": "Closing"})
        self.assertEqual(status, 200)
        self.assertEqual(moved["stage"], "Closing")

        status, task, _ = self.request("/api/tasks", "POST", {"contact_id": contact["id"], "title": "Call lender", "due_at": "2026-12-23"})
        self.assertEqual(status, 201)
        status, snoozed, _ = self.request(f"/api/tasks/{task['id']}", "PATCH", {"due_at": "2026-12-26", "priority": "High"})
        self.assertEqual(status, 200)
        self.assertEqual(snoozed["task"]["due_at"], "2026-12-26")
        self.assertEqual(snoozed["task"]["priority"], "High")

        status, desk, _ = self.request("/api/desk")
        self.assertEqual(status, 200)
        self.assertEqual(desk["summary"]["activeDeals"], 1)
        self.assertEqual(desk["summary"]["activeVolume"], 500000)
        self.assertEqual(desk["summary"]["estGci"], 15000)
        self.assertEqual(len(desk["deals"]), 1)

        status, tl, _ = self.request(f"/api/contacts/{contact['id']}/timeline")
        self.assertEqual(status, 200)
        self.assertEqual(len(tl["tasks"]), 1)
        self.assertEqual(len(tl["deals"]), 1)

        status, bad_deal, _ = self.request("/api/deals", "POST", {"title": "Invalid", "stage": "Nope"})
        self.assertEqual(status, 400)


if __name__ == "__main__":
    unittest.main()
