import os
from unittest import mock

from django.test import SimpleTestCase

from reading_tracker.settings import detect_local_timezone


class TimeZoneDetectionTests(SimpleTestCase):
    def test_desktop_supplied_zone_wins(self):
        with mock.patch.dict(os.environ, {"QUOTEBOOK_TIME_ZONE": "America/Toronto", "TZ": "Asia/Tokyo"}):
            self.assertEqual(detect_local_timezone(), "America/Toronto")

    def test_invalid_desktop_zone_falls_through(self):
        with mock.patch.dict(os.environ, {"QUOTEBOOK_TIME_ZONE": "Not/AZone", "TZ": "Europe/Paris"}):
            self.assertEqual(detect_local_timezone(), "Europe/Paris")
