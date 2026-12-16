"""Unit tests for detect_core (run: python3 -m unittest services/detect/test_detect_core.py)."""
import json
import unittest

import numpy as np

from detect_core import (PATH_POINTS, PATH_RECORDS, Detection, MotionGate, Tracker, TrackPath, black_out, decode, iou, keep_sensitive, line_side, lines_of,
                         mask_grid, masked_fraction, nms, privacy_pixels, sensitive_thresholds, update_crossings, update_dwell,
                         wants_path, zone_bar, zones_for)


def logits_for(entries, queries=300, classes=91):
    """entries: [(query, class_id, prob)] → logits that sigmoid back to prob."""
    lg = np.full((queries, classes), -12.0, dtype=np.float32)
    for q, c, p in entries:
        lg[q, c] = np.log(p / (1 - p))
    return lg


class DecodeTest(unittest.TestCase):
    def test_maps_filters_and_converts_boxes(self):
        boxes = np.zeros((300, 4), dtype=np.float32)
        boxes[0] = [0.5, 0.5, 0.2, 0.4]  # person, centre
        boxes[1] = [0.2, 0.8, 0.1, 0.1]  # dog
        boxes[2] = [0.7, 0.3, 0.1, 0.1]  # car, but not a wanted label
        boxes[3] = [0.3, 0.3, 0.1, 0.1]  # person below threshold
        lg = logits_for([(0, 1, 0.9), (1, 18, 0.8), (2, 3, 0.95), (3, 1, 0.2)])
        out = decode(lg, boxes, {"person", "dog"})
        self.assertEqual([d.label for d in out], ["person", "dog"])
        x0, y0, x1, y1 = out[0].box
        self.assertAlmostEqual(x0, 0.4, places=5)
        self.assertAlmostEqual(y1, 0.7, places=5)
        self.assertAlmostEqual(out[0].score, 0.9, places=4)

    def test_nms_keeps_best_of_overlapping_same_label(self):
        a = Detection("person", 0.9, (0.1, 0.1, 0.5, 0.5))
        b = Detection("person", 0.6, (0.12, 0.1, 0.5, 0.52))
        c = Detection("dog", 0.7, (0.12, 0.1, 0.5, 0.52))
        self.assertEqual(nms([b, a, c]), [a, c])
        self.assertGreater(iou(a.box, b.box), 0.8)


class MotionGateTest(unittest.TestCase):
    def test_static_scene_is_quiet_and_a_change_is_motion(self):
        g = MotionGate()
        frame = np.full((90, 160), 100, dtype=np.uint8)
        self.assertFalse(g.update(frame))
        self.assertFalse(g.update(frame))
        moved = frame.copy()
        moved[30:60, 60:90] = 200
        self.assertTrue(g.update(moved))


def det(label, box, score=0.8):
    return Detection(label, score, box)


class MaskTest(unittest.TestCase):
    GHOST = {"id": "ghost", "kind": "mask", "points": [[0.2, 0.4], [0.3, 0.4], [0.3, 0.8], [0.2, 0.8]]}

    def test_grid_and_fraction(self):
        g = mask_grid([self.GHOST, {"id": "z", "points": [[0, 0], [1, 0], [1, 1]]}])
        self.assertEqual(g.shape, (90, 160))
        self.assertAlmostEqual(g.mean(), 0.1 * 0.4, delta=0.01)  # the plain zone isn't a mask
        self.assertGreater(masked_fraction((0.21, 0.45, 0.29, 0.78), g), 0.95)  # the ghost itself
        self.assertLess(masked_fraction((0.15, 0.3, 0.45, 0.95), g), 0.3)  # a person walking past it
        self.assertIsNone(mask_grid([{"id": "z", "points": [[0, 0], [1, 0], [1, 1]]}]))

    def test_masks_are_not_zones(self):
        self.assertEqual(zones_for((0.21, 0.45, 0.29, 0.78), "person", [self.GHOST]), [])

    def test_motion_inside_mask_is_ignored(self):
        g = MotionGate()
        grid = mask_grid([self.GHOST])
        base = np.full((90, 160), 100, np.uint8)
        g.update(base, grid)
        swaying = base.copy()
        swaying[40:70, 34:46] = 200  # inside the ghost
        self.assertFalse(g.update(swaying, grid))
        walker = base.copy()
        walker[40:70, 60:70] = 200  # elsewhere
        self.assertTrue(g.update(walker, grid))


class TrackerTest(unittest.TestCase):
    def test_needs_three_hits_then_ends_after_lost(self):
        t = Tracker(confirm_hits=3, lost_after=5)
        box = (0.4, 0.4, 0.5, 0.7)
        self.assertEqual(t.update([det("person", box)], 0), [])
        self.assertEqual(t.update([det("person", box)], 0.5), [])
        ev = t.update([det("person", box, 0.95)], 1.0)
        self.assertEqual([(e.kind, e.at) for e in ev], [("start", 1.0)])
        self.assertTrue(t.active())
        self.assertEqual(t.update([], 3.0), [])
        ev = t.update([], 7.0)
        self.assertEqual([(e.kind, e.at) for e in ev], [("end", 1.0)])
        self.assertEqual(ev[0].track.best_score, 0.95)
        self.assertFalse(t.tracks)

    def test_one_frame_fluke_never_becomes_an_event(self):
        t = Tracker()
        t.update([det("person", (0.1, 0.1, 0.2, 0.3))], 0)
        self.assertEqual(t.update([], 10), [])

    def test_parked_car_goes_quiet_and_restarts_when_it_moves(self):
        t = Tracker(confirm_hits=3, still_after=30, lost_after=600)
        car = (0.6, 0.5, 0.8, 0.6)
        events = []
        for s in range(0, 40, 2):  # drives in, moving 3% per step for the first 3 steps, then parks
            x = min(s, 6) * 0.015
            events += t.update([det("car", (car[0] + x, car[1], car[2] + x, car[3]))], s)
        kinds = [e.kind for e in events]
        self.assertEqual(kinds[:1], ["start"])
        self.assertIn("end", kinds)  # became stationary
        self.assertFalse(t.active())
        quiet = []
        for s in range(40, 120, 5):
            quiet += t.update([det("car", (0.69, 0.5, 0.89, 0.6))], s)
        self.assertEqual(quiet, [])  # parked: silent
        moving = []
        for i, s in enumerate(range(120, 130, 1)):
            moving += t.update([det("car", (0.69 - 0.03 * (i + 1), 0.5, 0.89 - 0.03 * (i + 1), 0.6))], s)
        self.assertEqual([e.kind for e in moving][:1], ["start"])  # drove off: new event

    def test_a_parked_car_that_drives_off_earns_its_zones_and_dwell_again(self):
        """PY-6 / public review 5.5: the departure is a new event that must not inherit the parked car's zones, dwell
        and entry times (a car pulling out of a 10 s dwell driveway was an alert as soon as it was confirmed), nor its
        parked best frame."""
        zs = [{"id": "driveway", "dwellSeconds": 10}, {"id": "porch", "dwellSeconds": 0}]
        t = Tracker(confirm_hits=3, still_after=30, lost_after=600)

        def step(box, now, cur):  # the zone loop porchlight_detect runs after each update
            evs = t.update([det("car", box)], now)
            for tr in t.tracks:
                if tr.last == now:
                    tr.zones.update(cur)
                    tr.dwelled |= update_dwell(tr.entered, cur, zs, now) - tr.dwelled
                    tr.current = frozenset(cur)
            return evs

        parked = (0.6, 0.5, 0.8, 0.6)
        for s in range(0, 60, 2):  # pulls in past the porch, then parks in the driveway
            step(parked, s, {"driveway"} | ({"porch"} if s < 4 else set()))
        car = t.tracks[0]
        self.assertTrue(car.stationary)
        self.assertEqual(car.dwelled, {"driveway", "porch"})
        starts = []
        for i in range(4):  # backs out down the driveway, 0.03 a second
            x = 0.03 * (i + 1)
            starts += [e for e in step((0.6, 0.5 + x, 0.8, 0.6 + x), 60 + i, {"driveway"}) if e.kind == "start"]
        self.assertEqual(len(starts), 1)
        dep = starts[0].track
        self.assertEqual(dep.zones, {"driveway"})  # where it is now, not the porch it passed hours ago
        self.assertEqual(dep.dwelled, set())  # 3 s in the driveway since it moved: under the zone's 10 s
        self.assertEqual(dep.entered, {"driveway": 60})
        self.assertEqual(dep.first, 60)
        self.assertGreater(dep.best_box[1], parked[1])  # its own frames, not the parked one
        self.assertGreater(dep.best_score, 0)

    def test_fast_dog_crossing_the_room_is_one_event(self):
        """Kitchen dogs at 3 detections/s: each box jumps past its own width (IoU 0) but stays one event."""
        t = Tracker(confirm_hits=3, lost_after=6)
        events = []
        for i in range(12):
            x = 0.05 + i * 0.07  # box 0.06 wide, moves 0.07 per detection
            events += t.update([det("dog", (x, 0.6, x + 0.06, 0.75))], i / 3)
        events += t.update([], 20)
        self.assertEqual([e.kind for e in events], ["start", "end"])

    def test_two_things_far_apart_stay_separate(self):
        t = Tracker(confirm_hits=2, lost_after=6)
        events = []
        for i in range(4):
            events += t.update([det("dog", (0.05, 0.6, 0.11, 0.75)), det("dog", (0.8, 0.1, 0.86, 0.25))], i / 3)
        self.assertEqual([e.kind for e in events], ["start", "start"])
        self.assertEqual(len(t.tracks), 2)

    def test_overlap_wins_over_distance(self):
        """A dog standing still next to one that walks off: the still one keeps its track."""
        t = Tracker(confirm_hits=1, lost_after=6)
        t.update([det("dog", (0.40, 0.5, 0.50, 0.7))], 0)
        first = t.tracks[0].id
        t.update([det("dog", (0.52, 0.5, 0.62, 0.7)), det("dog", (0.40, 0.5, 0.50, 0.7))], 0.33)
        self.assertEqual(t.tracks[0].id, first)
        self.assertEqual(t.tracks[0].box, (0.40, 0.5, 0.50, 0.7))

    def test_close_all_ends_open_events_once(self):
        t = Tracker(confirm_hits=2)
        for s in (4, 5):
            t.update([det("person", (0.1, 0.1, 0.2, 0.4)), det("dog", (0.6, 0.6, 0.7, 0.8))], s)
        ev = t.close_all()
        self.assertEqual(sorted((e.kind, e.track.label, e.at) for e in ev), [("end", "dog", 5), ("end", "person", 5)])
        self.assertEqual(t.close_all(), [])
        self.assertFalse(t.tracks)

    def test_parked_car_found_again_stays_parked(self):
        """A parked car hidden by a pillar for minutes, then detected again in the same spot: no new event."""
        t = Tracker(confirm_hits=3, still_after=30, lost_after=6, stationary_lost_after=60)
        car = (0.93, 0.71, 1.0, 0.8)
        events = []
        for s in range(0, 60, 2):  # arrives (moving), then sits
            x = 0.0 if s > 6 else (6 - s) * 0.01
            events += t.update([det("car", (car[0] - x, car[1], car[2] - x, car[3]))], s)
        events += t.update([], 200)  # lost behind the pillar
        self.assertEqual([e.kind for e in events], ["start", "end"])
        later = []
        for s in range(300, 340, 2):  # found again, same place
            later += t.update([det("car", car)], s)
        self.assertEqual(later, [])
        moved = []
        for i, s in enumerate(range(340, 350)):  # drives away: a new event
            moved += t.update([det("car", (car[0] - 0.03 * (i + 1), car[1], car[2] - 0.03 * (i + 1), car[3]))], s)
        self.assertEqual([e.kind for e in moved][:1], ["start"])


    def park(self, t, car):
        events = []
        for s in range(0, 60, 2):  # arrives (moving), then sits
            x = 0.0 if s > 6 else (6 - s) * 0.01
            events += t.update([det("car", (car[0] - x, car[1], car[2] - x, car[3]))], s)
        self.assertEqual([e.kind for e in events], ["start", "end"])
        self.assertTrue(t.tracks[0].stationary)

    def test_decoder_drop_keeps_a_parked_car_parked(self):
        """PY-4: close_all (every decoder drop, i.e. every go2rtc restart) forgot parked cars, so the driveway car was
        a new arrival once the decoder came back: an alert and a push."""
        t = Tracker(confirm_hits=3, still_after=30, lost_after=6, stationary_lost_after=60)
        car = (0.6, 0.71, 0.8, 0.9)
        self.park(t, car)
        self.assertEqual(t.close_all(), [])  # its event had already ended
        later = []
        for s in range(70, 110, 2):  # decoder back, same car
            later += t.update([det("car", car)], s)
        self.assertEqual(later, [])
        self.assertTrue(t.tracks[0].stationary)

    def test_ghosts_survive_a_detector_restart_for_ghost_ttl(self):
        t = Tracker(confirm_hits=3, still_after=30, lost_after=6, stationary_lost_after=60)
        car = (0.6, 0.71, 0.8, 0.9)
        self.park(t, car)
        t.tracks[0].zones, t.tracks[0].dwelled = {"driveway"}, {"driveway"}
        t.close_all()
        state = json.loads(json.dumps(t.ghost_state()))
        fresh = Tracker(confirm_hits=3, still_after=30, lost_after=6, stationary_lost_after=60)
        self.assertEqual(fresh.load_ghosts(state, 100), 1)
        later = []
        for s in range(100, 140, 2):
            later += fresh.update([det("car", car)], s)
        self.assertEqual(later, [])
        self.assertEqual(fresh.tracks[0].dwelled, {"driveway"})
        old = Tracker(ghost_ttl=1800)
        self.assertEqual(old.load_ghosts(state, 58 + 1801), 0)  # too old: a new arrival again
        self.assertEqual(old.load_ghosts([{"label": "car"}, "x", {"label": "car", "box": [1], "last": 50}], 100), 0)
        self.assertEqual(old.load_ghosts(None, 100), 0)

    def test_a_passing_car_never_takes_over_a_parked_cars_track(self):
        """PY-7: on a frame where the parked car is missed, a street car within reach was given the parked track by
        the nearest-box fallback: the parked track 'drove off' (new event) and the parked car came back as new."""
        t = Tracker(confirm_hits=3, still_after=30, lost_after=6, stationary_lost_after=60)
        car = (0.6, 0.71, 0.8, 0.9)
        self.park(t, car)
        parked = t.tracks[0]
        events = t.update([det("car", (0.8, 0.72, 0.98, 0.88))], 62)  # missed the parked one, a car goes by
        events += t.update([det("car", car), det("car", (0.85, 0.72, 1.0, 0.88))], 63)
        events += t.update([det("car", car), det("car", (0.9, 0.72, 1.0, 0.88))], 64)
        self.assertEqual(parked.box, car)
        self.assertTrue(parked.stationary)
        self.assertEqual([e.kind for e in events if e.track is parked], [])
        self.assertEqual(len(t.tracks), 2)


class StationaryKeepaliveTest(unittest.TestCase):
    def test_poster_seen_only_by_keepalive_reports_once(self):
        """A wall poster: confirmed once, goes stationary, then is only re-detected every 10 s (keepalive).
        It must stay one silent track, not be dropped and re-reported each cycle."""
        t = Tracker(confirm_hits=3, lost_after=6, still_after=45, stationary_lost_after=60)
        poster = (0.12, 0.29, 0.22, 0.48)
        events = []
        s = 0.0
        while s < 60:  # tracked at 2 fps while "active"
            events += t.update([det("person", poster, 0.55)], s)
            s += 0.5
        while s < 600:  # stationary: only keepalive detections every 10 s
            events += t.update([det("person", poster, 0.55)], s)
            s += 10
        self.assertEqual([e.kind for e in events], ["start", "end"])
        self.assertEqual(len(t.tracks), 1)
        self.assertTrue(t.tracks[0].stationary)


class ZoneTest(unittest.TestCase):
    TRAMPOLINE = {"id": "trampoline", "points": [[0.4, 0.4], [0.7, 0.4], [0.7, 0.7], [0.4, 0.7]], "labels": ["person"]}
    DECK = {"id": "deck", "points": [[0, 0], [0.3, 0], [0.3, 1], [0, 1]]}

    def test_feet_decide_the_zone(self):
        # head inside the trampoline square, feet below it: not in the zone
        self.assertEqual(zones_for((0.5, 0.45, 0.55, 0.8), "person", [self.TRAMPOLINE]), [])
        self.assertEqual(zones_for((0.5, 0.3, 0.55, 0.6), "person", [self.TRAMPOLINE]), ["trampoline"])

    def test_feet_cut_off_by_the_frame_are_in_the_edge_zone(self):
        """PY-3: boxes are clipped at 1.0 and the ray cast left a point on the bottom edge outside every polygon, so a
        courier close enough to the porch camera that their feet left the frame was in no zone (no alert, no push)."""
        porch = {"id": "porch", "points": [[0, 0.5], [1, 0.5], [1, 1], [0, 1]]}
        self.assertEqual(zones_for((0.4, 0.6, 0.6, 1.0), "person", [porch]), ["porch"])
        self.assertEqual(zones_for((0.8, 0.6, 1.0, 1.0), "person", [porch]), ["porch"])  # bottom-right corner
        self.assertEqual(zones_for((0.4, 0.6, 0.6, 0.999), "person", [porch]), ["porch"])
        self.assertEqual(zones_for((0.4, 0.1, 0.6, 0.4), "person", [porch]), [])
        hi = {**porch, "sensitivity": "high"}
        faint = det("person", (0.4, 0.6, 0.6, 1.0), 0.35)
        self.assertEqual(keep_sensitive([faint], None, [hi]), [faint])

    def test_zone_labels_filter(self):
        self.assertEqual(zones_for((0.5, 0.3, 0.55, 0.6), "dog", [self.TRAMPOLINE, self.DECK]), [])
        self.assertEqual(zones_for((0.1, 0.3, 0.2, 0.6), "dog", [self.TRAMPOLINE, self.DECK]), ["deck"])

    def test_min_size_separates_driveway_from_street(self):
        drive = {"id": "driveway", "points": [[0.35, 0.7], [0.39, 0.96], [0.71, 0.97], [0.71, 0.69]], "labels": ["car"],
                 "minSize": 0.12}
        self.assertEqual(zones_for((0.45, 0.72, 0.64, 0.88), "car", [drive]), ["driveway"])  # 16% tall: in the driveway
        self.assertEqual(zones_for((0.50, 0.78, 0.60, 0.88), "car", [drive]), [])  # 10% tall: across the street

    def test_dwell(self):
        zs = [{"id": "driveway", "dwellSeconds": 10}, {"id": "deck"}]
        entered = {}
        self.assertEqual(update_dwell(entered, {"driveway", "deck"}, zs, 100), {"deck"})
        self.assertEqual(update_dwell(entered, {"driveway", "deck"}, zs, 109), {"deck"})
        self.assertEqual(update_dwell(entered, {"driveway"}, zs, 110), {"driveway"})
        self.assertEqual(update_dwell(entered, set(), zs, 111), set())  # left: the clock restarts
        self.assertEqual(update_dwell(entered, {"driveway"}, zs, 112), set())

    def test_degenerate_zone_is_ignored(self):
        self.assertEqual(zones_for((0.1, 0.3, 0.2, 0.6), "dog", [{"id": "x", "points": [[0, 0], [1, 1]]}]), [])


class SensitivityTest(unittest.TestCase):
    GATE = {"id": "gate", "points": [[0, 0.5], [0.3, 0.5], [0.3, 1], [0, 1]], "labels": ["person"], "sensitivity": "high"}
    NORMAL = {"id": "deck", "points": [[0.5, 0.5], [1, 0.5], [1, 1], [0.5, 1]]}

    def test_bar_drops_by_level_with_a_floor(self):
        self.assertAlmostEqual(zone_bar(0.65, {"sensitivity": "high"}), 0.50)
        self.assertAlmostEqual(zone_bar(0.65, {"sensitivity": "highest"}), 0.40)
        self.assertAlmostEqual(zone_bar(0.45, {"sensitivity": "highest"}), 0.30)  # never below the floor
        self.assertEqual(zone_bar(0.65, {}), 0.65)
        self.assertEqual(zone_bar(0.25, {"sensitivity": "high"}), 0.25)  # a bar under the floor is never raised (PY-20)

    def test_decode_bars_only_lowered_for_labels_the_zone_counts(self):
        thr = sensitive_thresholds({"person": 0.65}, {"person", "car"}, [self.GATE, self.NORMAL])
        self.assertAlmostEqual(thr["person"], 0.50)
        self.assertEqual(thr["car"], 0.5)  # the gate zone is person-only
        masked = {**self.GATE, "kind": "mask"}  # an ignore area never makes anything more sensitive
        self.assertEqual(sensitive_thresholds({"person": 0.65}, {"person"}, [masked])["person"], 0.65)

    def test_faint_person_counts_only_inside_the_sensitive_zone(self):
        at_gate = Detection("person", 0.55, (0.1, 0.6, 0.2, 0.9))  # feet in the gate zone
        on_deck = Detection("person", 0.55, (0.6, 0.6, 0.7, 0.9))  # same score, normal zone
        sure = Detection("person", 0.8, (0.6, 0.6, 0.7, 0.9))
        too_faint = Detection("person", 0.45, (0.1, 0.6, 0.2, 0.9))
        out = keep_sensitive([at_gate, on_deck, sure, too_faint], {"person": 0.65}, [self.GATE, self.NORMAL])
        self.assertEqual(out, [at_gate, sure])


class PrivacyAreaTest(unittest.TestCase):
    WINDOW = {"id": "window", "kind": "privacy", "points": [[0.6, 0.1], [0.9, 0.1], [0.9, 0.4], [0.6, 0.4]]}
    GHOST = {"id": "ghost", "kind": "mask", "points": [[0, 0], [0.2, 0], [0.2, 0.2]]}

    def test_privacy_is_an_ignore_area_too(self):
        g = mask_grid([self.WINDOW])
        self.assertIsNotNone(g)
        self.assertGreater(masked_fraction((0.62, 0.12, 0.88, 0.38), g), 0.95)  # someone in the neighbour's window: dropped
        self.assertEqual(zones_for((0.62, 0.12, 0.88, 0.38), "person", [self.WINDOW]), [])  # never tagged, never alerts
        self.assertEqual(sensitive_thresholds({}, {"person"}, [{**self.WINDOW, "sensitivity": "highest"}]),
                         sensitive_thresholds({}, {"person"}, []))
        moving = MotionGate()
        base = np.full((90, 160), 100, np.uint8)
        moving.update(base, g)
        inside = base.copy()
        inside[12:34, 100:140] = 220  # the neighbour moving about behind the window
        self.assertFalse(moving.update(inside, g))

    def test_privacy_pixels_cover_the_polygon_and_a_pixel_more(self):
        px = privacy_pixels([self.WINDOW, self.GHOST], 100, 50)
        self.assertEqual(px.shape, (50, 100))
        self.assertTrue(px[5:20, 60:90].all())
        self.assertTrue(px[4, 70] and px[20, 70] and px[10, 59] and px[10, 90])  # grown by one
        self.assertFalse(px[22:, :].any() or px[:, :58].any())  # a plain ignore area isn't blacked out
        self.assertIsNone(privacy_pixels([self.GHOST], 100, 50))

    def test_black_out_copies_and_scales_the_grid(self):
        img = np.full((100, 200, 3), 255, np.uint8)
        img.flags.writeable = False  # the decoder's frames are read-only views
        out = black_out(img, privacy_pixels([self.WINDOW], 20, 10))  # a grid of another size
        self.assertEqual(int(img.min()), 255)
        self.assertEqual(int(out[20:35, 125:175].max()), 0)
        self.assertEqual(int(out[60:, :].min()), 255)
        self.assertIs(black_out(img, None), img)


def feet_box(x, y, h=0.2, w=0.06):
    """A box whose feet (bottom-centre) stand at x, y."""
    return (x - w / 2, y - h, x + w / 2, y)


class LineTest(unittest.TestCase):
    # A walk drawn left to right across the picture at y = 0.6: "left" of A → B is the upper side (y down).
    WALK = {"id": "walk", "kind": "line", "points": [[0.2, 0.6], [0.8, 0.6]], "labels": [], "direction": "both"}

    def path(self, line, pts, label="person", h=0.2):
        state, out = {}, []
        for x, y in pts:
            out.append(update_crossings(state, feet_box(x, y, h), label, [line]))
        return out

    def test_side_sign_follows_the_screen(self):
        a, b = (0.2, 0.6), (0.8, 0.6)
        self.assertLess(line_side((0.5, 0.4), a, b), 0)  # above = left of A → B
        self.assertGreater(line_side((0.5, 0.8), a, b), 0)
        self.assertAlmostEqual(line_side((0.5, 0.7), a, b), 0.1)
        self.assertEqual(line_side((0.5, 0.7), a, a), 0.0)  # a degenerate line is never crossed

    def test_crossing_either_way_counts(self):
        # the new side counts on its second clear sighting in a row
        out = self.path(self.WALK, [(0.5, 0.45), (0.5, 0.55), (0.5, 0.7), (0.5, 0.8), (0.5, 0.85)])
        self.assertEqual(out, [set(), set(), set(), {"walk"}, set()])
        self.assertEqual(self.path(self.WALK, [(0.5, 0.8), (0.5, 0.4), (0.5, 0.4)]), [set(), set(), {"walk"}])

    def test_one_frame_past_the_margin_never_counts(self):
        # review 2026-12: standing beside the line (box height 0.2, margin 0.02) with the box bottom jittering ±0.025
        # used to "cross" it on every swing
        jitter = [(0.5, 0.6 + (0.025 if i % 2 else -0.025)) for i in range(40)]
        self.assertTrue(all(not c for c in self.path(self.WALK, jitter)))

    def test_one_way_line_counts_only_toward_its_side(self):
        toward_door = {**self.WALK, "direction": "right"}  # ending below the line (closer to a low camera)
        self.assertEqual(self.path(toward_door, [(0.5, 0.4), (0.5, 0.8), (0.5, 0.8)]), [set(), set(), {"walk"}])
        self.assertEqual(self.path(toward_door, [(0.5, 0.8), (0.5, 0.4), (0.5, 0.4)]), [set(), set(), set()])
        away = {**self.WALK, "direction": "left"}
        self.assertEqual(self.path(away, [(0.5, 0.8), (0.5, 0.4), (0.5, 0.4)]), [set(), set(), {"walk"}])
        self.assertEqual(self.path(away, [(0.5, 0.4), (0.5, 0.8), (0.5, 0.8)]), [set(), set(), set()])

    def test_jitter_on_the_line_never_counts(self):
        # standing on the line, feet wobbling 1.5% either side for a minute: inside the margin, no side, no crossing
        wobble = [(0.5, 0.6 + (0.015 if i % 2 else -0.015)) for i in range(60)]
        self.assertTrue(all(not c for c in self.path(self.WALK, wobble)))
        # from a clear side onto the line and back to the same side: no crossing either
        self.assertTrue(all(not c for c in self.path(self.WALK, [(0.5, 0.5), *wobble, (0.5, 0.5)])))

    def test_a_close_box_needs_a_bigger_step_off_the_line(self):
        # a 60%-tall person's feet jitter more: 2.5% past the line is still "on it" (margin 5% of 0.6 = 3%)
        out = self.path(self.WALK, [(0.5, 0.5), (0.5, 0.625), (0.5, 0.575), (0.5, 0.625)], h=0.6)
        self.assertTrue(all(not c for c in out))
        self.assertEqual(self.path(self.WALK, [(0.5, 0.5), (0.5, 0.7), (0.5, 0.7)], h=0.6), [set(), set(), {"walk"}])

    def test_passing_round_the_end_of_the_line_doesnt_count(self):
        # from above to below the line's extension, beyond B (x 0.9): the infinite line is crossed, the segment isn't
        self.assertEqual(self.path(self.WALK, [(0.9, 0.4), (0.9, 0.8), (0.9, 0.8)]), [set(), set(), set()])
        # a slanted step that does pass through the segment counts
        self.assertEqual(self.path(self.WALK, [(0.9, 0.4), (0.7, 0.8), (0.7, 0.8)]), [set(), set(), {"walk"}])

    def test_feet_cut_off_by_the_frame_still_count(self):
        bottom = {**self.WALK, "points": [[0.0, 0.9], [1.0, 0.9]]}
        state = {}
        update_crossings(state, (0.4, 0.5, 0.5, 0.8), "person", [bottom])
        self.assertEqual(update_crossings(state, (0.4, 0.6, 0.5, 1.0), "person", [bottom]), set())
        self.assertEqual(update_crossings(state, (0.4, 0.62, 0.5, 1.0), "person", [bottom]), {"walk"})

    def test_labels_pick_what_counts(self):
        cars = {**self.WALK, "labels": ["car"]}
        self.assertEqual(self.path(cars, [(0.5, 0.4), (0.5, 0.8), (0.5, 0.8)]), [set(), set(), set()])
        self.assertEqual(self.path(cars, [(0.5, 0.4), (0.5, 0.8), (0.5, 0.8)], label="car"), [set(), set(), {"walk"}])

    def test_lines_are_their_own_kind(self):
        """Old detectors (and every other reader) skip lines: zones_for, mask_grid and sensitive_thresholds each take
        only their own kind, and lines_of only well-formed lines."""
        line = {**self.WALK, "alert": True, "sensitivity": "highest", "minSize": 0}
        porch = {"id": "porch", "kind": "zone", "points": [[0, 0.5], [1, 0.5], [1, 1], [0, 1]], "labels": []}
        zones = [porch, line, {"id": "bad", "kind": "line", "points": [[0, 0], [1, 1], [1, 0]]}]
        self.assertEqual(zones_for(feet_box(0.5, 0.6), "person", zones), ["porch"])
        self.assertIsNone(mask_grid([line]))
        self.assertEqual(sensitive_thresholds({}, {"person"}, [line]), sensitive_thresholds({}, {"person"}, []))
        self.assertEqual([z["id"] for z in lines_of(zones)], ["walk"])
        self.assertEqual(update_dwell({}, frozenset(["porch"]), zones, 10.0), {"porch"})

    def test_a_parked_car_that_drives_off_starts_with_no_crossings(self):
        t = Tracker(confirm_hits=3, still_after=30, lost_after=600)
        for s in range(0, 40, 2):
            t.update([det("car", (0.6, 0.5, 0.8, 0.6))], s)
        tr = t.tracks[0]
        self.assertTrue(tr.stationary)
        tr.crossed, tr.sides = {"walk"}, {"walk": ((0.7, 0.6), 1)}
        t.update([det("car", (0.63, 0.5, 0.83, 0.6))], 41)
        self.assertFalse(tr.stationary)
        self.assertEqual(tr.crossed, set())
        self.assertEqual(tr.sides, {"walk": ((0.7, 0.6), 1)})  # where it stood still holds: driving off across counts


class LineCostTest(unittest.TestCase):
    def test_per_frame_cost_is_tiny(self):
        """The crossing check per inferred frame on a busy camera (8 tracks, 4 lines): measured and printed, and kept
        far below a millisecond (inference is ~30 ms)."""
        import time
        lines = [{"id": f"l{i}", "kind": "line", "points": [[0.1, 0.2 + i * 0.15], [0.9, 0.25 + i * 0.15]],
                  "labels": [], "direction": "right"} for i in range(4)]
        states = [{} for _ in range(8)]
        n = 2000
        t0 = time.perf_counter()
        for f in range(n):
            for k, st in enumerate(states):
                update_crossings(st, feet_box(0.2 + k * 0.08, 0.1 + ((f + k * 37) % 200) / 220), "person", lines)
        per_frame_us = (time.perf_counter() - t0) / n * 1e6
        print(f"\nline crossing check: {per_frame_us:.1f} us per frame (8 tracks x 4 lines)")
        self.assertLess(per_frame_us, 1000)


class TrackPathTest(unittest.TestCase):
    """The approach check's measurements: short, bounded, and only where the app uses them."""

    @staticmethod
    def box(h, x=0.5, y=0.6):
        return (x - 0.05, y - h, x + 0.05, y)

    def test_a_long_track_keeps_few_points_from_first_to_latest(self):
        p = TrackPath()
        written = 0
        for i in range(3 * 3600):  # an hour at 3 detections a second, swaying by a third
            p.add(self.box(0.2 + 0.07 * (i % 2)), 1000 + i / 3)
            if i == 2 or p.due():
                p.tell()
                written += 1
        out = p.out()
        self.assertLessEqual(len(out), PATH_POINTS + 8)  # and the first three, the latest three and the peak's two
        self.assertEqual(out[0], [0, 0.5, 0.6, 0.2])
        self.assertAlmostEqual(out[-1][0], 3600, delta=1)
        self.assertEqual([x[0] for x in out], sorted(x[0] for x in out))
        self.assertLessEqual(written, PATH_RECORDS + 85)  # 19.5 x ln(60 min / 1 min), and a few quarters of age

    def test_a_short_peak_is_kept_whatever_is_thinned(self):
        """3 s at the door in a two-minute track: two detections in a row of it stay, at every timing (the app's
        approach.test.ts reads the same paths)."""
        for k in range(200):
            p, t, at = TrackPath(), 0.0, 20 + k * 0.4
            while t < 120:
                p.add(self.box(0.5 if at <= t < at + 3 else 0.12), 1000 + t)
                t += 0.33 + 0.01 * (k % 7)
            hs = [x[3] for x in p.out()]
            self.assertTrue(any(a == b == 0.5 for a, b in zip(hs, hs[1:])), (k, hs))

    def test_pacing_in_the_street_never_uses_up_the_records_of_a_walk_to_the_door(self):
        """PR 89 second review: after 60 records nothing was written until the track ended, not even a visit."""
        for k in range(40):
            p, pace, last = TrackPath(), 150 + 6 * k, None
            for i in range(3 * (pace + 40)):
                t = i / 3
                p.add(self.box(0.55 if t >= pace else 0.1 if i // 4 % 2 else 0.14), t)
                if i == 2 or p.due():
                    p.tell()
                    last = (t, p.held())
                if t >= pace + 3:
                    self.assertEqual(last[1], 0.55, (k, t))

    def test_the_records_stay_bounded_for_one_who_never_stops_swinging(self):
        p, written = TrackPath(), {}
        for i in range(3 * 86400):
            h = 0.02 * 1.26 ** min(17, i // 30000) if i % 12 < 3 else 0.015  # and a new peak now and then
            p.add(self.box(h), i / 3)
            if i == 2 or p.due():
                p.tell()
            if i in (3 * 7200, 3 * 86400 - 1):
                written[i] = p.records
        self.assertGreater(p.records, PATH_RECORDS)
        self.assertLessEqual(written[3 * 7200], 160)
        self.assertLessEqual(p.records, 225)

    def test_one_bad_box_is_not_a_peak(self):
        p = TrackPath()
        for i in range(300):
            p.add(self.box(0.5 if i == 151 else 0.12), i / 3)
        self.assertEqual(p.held(), 0.12)

    def test_a_new_peak_is_news_even_once_they_are_small_again(self):
        p = TrackPath()
        for i in range(60):
            p.add(self.box(0.12), i)
        p.tell()
        for at, h in ((59.3, 0.5), (59.6, 0.5), (59.9, 0.12)):
            p.add(self.box(h), at)
            self.assertFalse(p.due())
        p.add(self.box(0.12), 60.2)
        self.assertTrue(p.due())

    def test_news_is_a_change_of_size_or_a_quarter_more_time(self):
        p = TrackPath()
        p.add(self.box(0.2), 0)
        self.assertFalse(p.due())  # nothing written yet: the start record comes first
        p.add(self.box(0.2), 10)
        p.tell()
        p.add(self.box(0.4), 10.4)
        self.assertFalse(p.due())  # at most one a second
        p.add(self.box(0.26), 11)
        self.assertTrue(p.due())
        p.tell()
        p.add(self.box(0.22), 12)
        self.assertFalse(p.due())
        p.add(self.box(0.22), 13.8)
        self.assertTrue(p.due())

    def test_the_tracker_follows_a_person_and_a_new_event_starts_a_new_path(self):
        tr = Tracker(still_after=5)
        for i in range(30):
            tr.update([Detection("person", 0.9, self.box(0.3))], 100 + i / 2)
        t = tr.tracks[0]
        self.assertTrue(t.stationary)
        self.assertEqual(t.path.out()[0], [0, 0.5, 0.6, 0.3])
        tr.update([Detection("person", 0.9, self.box(0.3, x=0.55))], 116)
        self.assertEqual(t.path.out(), [[0, 0.55, 0.6, 0.3]])

    def test_on_only_with_an_alert_zone_for_people_that_has_a_min_size(self):
        z = {"id": "porch", "kind": "zone", "points": [[0, 0], [1, 0], [1, 1]], "labels": ["person"], "alert": True, "minSize": 0.3}
        self.assertTrue(wants_path([z]))
        self.assertTrue(wants_path([{**z, "labels": []}]))
        for off in ({"minSize": 0}, {"minSize": None}, {"alert": False}, {"labels": ["car"]}, {"kind": "mask"}):
            self.assertFalse(wants_path([{**z, **off}]), off)
        self.assertFalse(wants_path([]))


if __name__ == "__main__":
    unittest.main()
