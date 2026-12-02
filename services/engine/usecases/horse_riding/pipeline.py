"""
Horse Riding Attraction Tracking & Ride Audit Pipeline.
Tracks horses with ByteTrack, maintains persistent tracking IDs and motion trajectories,
and logs ride departure events for revenue reconciliation.
"""

import time
import logging
from typing import Any, Optional, Dict, List, Tuple
import cv2
import numpy as np
import supervision as sv

from contracts.horse_riding.settings import HorseRidingSettings
from core.base_pipeline import BasePipeline, CameraInfo
from core.model_pool import Detector

logger = logging.getLogger("HorseRidingPipeline")


class HorseRidingPipeline(BasePipeline):
    use_case = "horse_riding"
    metric_fields = {"activeHorses": "active_horses"}

    settings: HorseRidingSettings

    def __init__(self, camera: CameraInfo, settings: HorseRidingSettings, model: Detector, **kwargs):
        super().__init__(camera, settings, model, **kwargs)

        self._read_scalars()

        # 2. Resolve class IDs from loaded YOLO model
        self._resolve_class_ids()

        # 3. ByteTrack Tracker tuned for horses (large quadrupeds with deliberate motion)
        self.tracker = self._make_tracker()

        # Trajectory smoother to eliminate bounding box jitter
        self.smoother = self._make_smoother()

        # 4. Supervision Annotators
        # Horse tracking theme: Emerald green / Teal palette
        self.box_color = sv.Color(r=0, g=230, b=118)
        self.box_annotator = sv.BoxAnnotator(
            color=self.box_color,
            thickness=3
        )
        self.label_annotator = sv.LabelAnnotator(
            color=self.box_color,
            text_color=sv.Color(r=10, g=20, b=15),
            text_scale=0.65,
            text_thickness=2,
            text_position=sv.Position.TOP_LEFT
        )
        
        self.trace_annotator = self._make_trace_annotator()

        # 5. Virtual Tripwire & ROI zones
        self.tripwire_enabled = bool(settings.tripwire.enabled)
        self._zones_dirty = False  # set by a geometry change; the zones are rebuilt at the next frame

        self.line_zone: Optional[sv.LineZone] = None
        self.line_zone_annotator: Optional[sv.LineZoneAnnotator] = None
        self.roi_zone: Optional[sv.PolygonZone] = None
        self.roi_pts: Optional[np.ndarray] = None

        # 6. Tracking Statistics & State
        self.active_horse_count: int = 0
        self.total_unique_horses: set = set()
        self.last_seen_times: Dict[int, float] = {}
        self.horse_positions: Dict[int, Tuple[int, int]] = {}
        self.recent_departures: List[Dict[str, Any]] = []

        # Nx Event debouncing
        self.last_alert_time: float = 0.0

    def _read_scalars(self):
        """Caches the settings that need a conversion. Run again after every live change."""
        settings = self.settings
        self.conf_thresh = float(settings.confidence_threshold)
        self.track_horses_only = bool(settings.track_horses_only)

        # Display wording. The COCO class is "horse", but the attraction may be signed otherwise
        # (e.g. "KUDA PONI TUNGGANG" = pony riding), and clients read the overlay, not the class id.
        self.label_singular = str(settings.display_label)
        self.label_plural = str(settings.display_label_plural or self.label_singular + "s")
        self.attraction_title = str(settings.attraction_title or f"{self.label_singular} Riding Attraction")

        # Display flags (can be toggled for clean client demos)
        self.show_boxes = bool(settings.show_boxes)
        self.show_labels = bool(settings.show_labels)
        self.show_traces = bool(settings.show_traces)

        # Nx Event debouncing
        self.debounce_alert_sec = float(settings.debounce_alert_sec)
        self.nx_bookmark_cfg = settings.nx_bookmark

    def _resolve_class_ids(self):
        # Target 'horse' dynamically to support both COCO and custom fine-tuned weights
        self.horse_class_ids = [
            cid for cid, cname in self.model.names.items()
            if "horse" in cname.lower()
        ]
        if not self.horse_class_ids:
            # Fallback to COCO class 17 (horse) if names dictionary lacks it
            self.horse_class_ids = [17]
        logger.info(f"[{self.camera_name}] Target horse class ID(s): {self.horse_class_ids}")

    def _make_tracker(self) -> sv.ByteTrack:
        s = self.settings
        return sv.ByteTrack(
            track_activation_threshold=float(s.track_activation_thresh),
            lost_track_buffer=int(s.lost_track_buffer),
            minimum_matching_threshold=float(s.matching_thresh),
            frame_rate=int(s.frame_rate)
        )

    def _make_smoother(self) -> sv.DetectionsSmoother:
        return sv.DetectionsSmoother(length=int(self.settings.smoothing_frames))

    def _make_trace_annotator(self) -> sv.TraceAnnotator:
        return sv.TraceAnnotator(
            color=self.box_color,
            thickness=3,
            trace_length=int(self.settings.trace_length),
            position=sv.Position.BOTTOM_CENTER
        )

    def _on_model(self):
        self._resolve_class_ids()

    def _on_settings(self, old, new):
        self._read_scalars()
        if self.changed(old, new, "track_activation_thresh", "lost_track_buffer", "matching_thresh", "frame_rate"):
            # Track ids restart, so the smoother and the traces (keyed by track id) start over too
            self.tracker = self._make_tracker()
            self.smoother = self._make_smoother()
            self.trace_annotator = self._make_trace_annotator()
        else:
            if self.changed(old, new, "smoothing_frames"):
                self.smoother = self._make_smoother()
            if self.changed(old, new, "trace_length"):
                self.trace_annotator = self._make_trace_annotator()
        if self.changed(old, new, "tripwire", "roi_polygon"):
            self._zones_dirty = True

    def _init_zones_if_needed(self, frame_shape: Tuple[int, int, int]):
        """Initializes tripwire LineZone and ROI PolygonZone lazily on first frame, and again after a
        geometry change (the line counts are kept)."""
        h, w = frame_shape[:2]

        dirty, self._zones_dirty = self._zones_dirty, False
        if dirty:
            self.roi_zone = None
            self.roi_pts = None
            self.tripwire_enabled = bool(self.settings.tripwire.enabled)
            if not self.tripwire_enabled:
                self.line_zone = None  # a disabled tripwire drops its line and counts

        # Initialize Tripwire if enabled
        if self.tripwire_enabled and (self.line_zone is None or dirty):
            raw_start = self.settings.tripwire.start
            raw_end = self.settings.tripwire.end
            self.set_tripwire(raw_start, raw_end, frame_shape)
            self.line_zone_annotator = sv.LineZoneAnnotator(
                thickness=3,
                text_thickness=2,
                text_scale=0.75,
                color=sv.Color(r=255, g=170, b=0),
                custom_in_text="DEPARTURE",
                custom_out_text="RETURN"
            )

        # Initialize ROI Polygon if provided
        if self.roi_zone is None:
            raw_roi = self.settings.roi_polygon
            if raw_roi and len(raw_roi) >= 3:
                self.roi_pts = np.array(
                    [[int(p[0] * w), int(p[1] * h)] for p in raw_roi],
                    dtype=np.int32
                )
                self.roi_zone = sv.PolygonZone(
                    polygon=self.roi_pts,
                    triggering_anchors=[sv.Position.BOTTOM_CENTER, sv.Position.CENTER]
                )
                logger.info(f"[{self.camera_name}] Activated ROI filter polygon with {len(raw_roi)} points.")

    def set_tripwire(self, start_norm: List[float], end_norm: List[float], frame_shape: Tuple[int, ...]):
        """Dynamically update tripwire coordinates (useful with interactive coordinate picker)."""
        h, w = frame_shape[:2]
        start_pt = sv.Point(x=int(start_norm[0] * w), y=int(start_norm[1] * h))
        end_pt = sv.Point(x=int(end_norm[0] * w), y=int(end_norm[1] * h))

        # Preserve previous counts if available
        old_in = self.line_zone._in_count_per_class.copy() if self.line_zone else None
        old_out = self.line_zone._out_count_per_class.copy() if self.line_zone else None

        self.line_zone = sv.LineZone(
            start=start_pt,
            end=end_pt,
            triggering_anchors=[sv.Position.BOTTOM_CENTER]
        )
        if old_in is not None:
            self.line_zone._in_count_per_class = old_in
        if old_out is not None:
            self.line_zone._out_count_per_class = old_out
        self.tripwire_enabled = True

        if self.line_zone_annotator is None:
            self.line_zone_annotator = sv.LineZoneAnnotator(
                thickness=3,
                text_thickness=2,
                text_scale=0.75,
                color=sv.Color(r=255, g=170, b=0),
                custom_in_text="DEPARTURE",
                custom_out_text="RETURN"
            )

        logger.info(f"[{self.camera_name}] Horse Tripwire updated: ({start_pt.x}, {start_pt.y}) -> ({end_pt.x}, {end_pt.y})")

    def process_frame(self, frame: np.ndarray, timestamp_ms: int) -> np.ndarray:
        """
        Process a single decoded video frame:
        1. Run YOLO detection filtering exclusively for horses.
        2. Filter by ROI if configured.
        3. Track with ByteTrack & smooth trajectories.
        4. Trigger tripwire line-crossing for ride counting if enabled.
        5. Render high-contrast executive HUD and overlays.
        """
        self._init_zones_if_needed(frame.shape)
        now_sec = timestamp_ms / 1000.0 if timestamp_ms > 0 else time.time()

        # 1. Run YOLO inference
        results = self.model(
            frame,
            classes=self.horse_class_ids,
            conf=self.conf_thresh,
            imgsz=self.settings.imgsz,
            verbose=False,
            device=self.device
        )[0]
        detections = sv.Detections.from_ultralytics(results)

        # 2. Filter detections within ROI if active
        if self.roi_zone is not None and len(detections) > 0:
            roi_mask = self.roi_zone.trigger(detections=detections)
            detections = detections[roi_mask]

        # 3. Track with ByteTrack and smooth trajectory
        detections = self.tracker.update_with_detections(detections)
        if len(detections) > 0:
            detections = self.smoother.update_with_detections(detections)
        self.publish_boxes(detections)

        # Update tracking stats
        self.active_horse_count = len(detections)
        if detections.tracker_id is not None and len(detections) > 0:
            for tid, box in zip(detections.tracker_id, detections.xyxy):
                if tid is not None:
                    self.total_unique_horses.add(int(tid))
                    self.last_seen_times[int(tid)] = now_sec
                    center_x = int((box[0] + box[2]) / 2)
                    center_y = int(box[3]) # bottom center
                    self.horse_positions[int(tid)] = (center_x, center_y)

        # 4. Handle Tripwire / Choke Point Line Crossing if enabled
        if self.tripwire_enabled and self.line_zone is not None:
            crossed_in, crossed_out = self.line_zone.trigger(detections=detections)
            if np.any(crossed_in) or np.any(crossed_out):
                for i in range(len(detections)):
                    is_in = crossed_in[i] if i < len(crossed_in) else False
                    is_out = crossed_out[i] if i < len(crossed_out) else False
                    if is_in or is_out:
                        tid = detections.tracker_id[i] if detections.tracker_id is not None else "N/A"
                        direction = "DEPARTURE" if is_in else "RETURN"
                        self._on_horse_crossed(tid, direction, timestamp_ms)

        # 5. Render Visualizations (draw-on-demand)
        if self.should_annotate:
            annotated_frame = frame.copy()

            # Draw ROI polygon if defined
            if self.roi_pts is not None:
                cv2.polylines(annotated_frame, [self.roi_pts], isClosed=True, color=(100, 255, 100), thickness=2)

            # Draw Tripwire
            if self.tripwire_enabled and self.line_zone is not None and self.line_zone_annotator is not None:
                annotated_frame = self.line_zone_annotator.annotate(annotated_frame, line_counter=self.line_zone)

            # Draw Trajectory Traces (motion trails)
            if self.show_traces and len(detections) > 0:
                annotated_frame = self.trace_annotator.annotate(annotated_frame, detections=detections)

            # Draw Bounding Boxes and Labels
            if self.show_boxes and len(detections) > 0:
                annotated_frame = self.box_annotator.annotate(annotated_frame, detections=detections)
                if self.show_labels:
                    if detections.tracker_id is not None:
                        labels = [
                            f"{self.label_singular} #{tid} ({conf:.0%})" if tid is not None
                            else f"{self.label_singular} ({conf:.0%})"
                            for tid, conf in zip(detections.tracker_id, detections.confidence)
                        ]
                    else:
                        labels = [f"{self.label_singular} ({conf:.0%})" for conf in detections.confidence]
                    annotated_frame = self.label_annotator.annotate(annotated_frame, detections=detections, labels=labels)

            # 6. Render Executive Glassmorphic HUD
            annotated_frame = self._render_executive_hud(annotated_frame)
        else:
            annotated_frame = frame

        line = self.line_zone if self.tripwire_enabled else None
        self.emit_status({
            "activeHorses": self.active_horse_count,
            "departures": line.in_count if line else None,
            "returns": line.out_count if line else None,
        })
        return annotated_frame

    def _on_horse_crossed(self, tracker_id: Any, direction: str, timestamp_ms: int):
        """Dispatches an audit bookmark to Nx Meta when a horse crosses the departure line."""
        now = time.time()
        desc = f"{self.label_singular} #{tracker_id} {direction} recorded at {self.camera_name}."
        logger.info(f"[{self.camera_name}] [CHOKE CROSSING] {desc}")

        self.recent_departures.append({
            "tracker_id": tracker_id,
            "direction": direction,
            "time_ms": timestamp_ms
        })
        if len(self.recent_departures) > 10:
            self.recent_departures.pop(0)

        # The dashboard counts every crossing (the Nx bookmark below is debounced).
        self.emit("horse_crossing", {"direction": direction, "trackerId": tracker_id})

        # Debounce alerts sent to Nx Meta
        if self.nx_client and (now - self.last_alert_time >= self.debounce_alert_sec):
            self.last_alert_time = now
            tag = (self.nx_bookmark_cfg and self.nx_bookmark_cfg.tag) or "#horse_audit"
            title = f"[RIDE AUDIT] Horse #{tracker_id} {direction}"
            self.nx_client.create_bookmark(
                camera_id=self.nx_id,
                title=title,
                description=desc,
                tags=[tag, "#riding_attraction"],
                start_time_ms=timestamp_ms,
                duration_ms=10000
            )

    def _render_executive_hud(self, frame: np.ndarray) -> np.ndarray:
        """
        Renders an ultra-clean, executive presentation HUD panel on the upper-left
        displaying active horse tracking metrics, departure stats, and live status.
        """
        h, w = frame.shape[:2]

        card_w = 480
        card_h = 115 if self.tripwire_enabled else 95
        card_x = 20
        card_y = 20

        # Semi-transparent dark glass background
        sub_img = frame[card_y:card_y + card_h, card_x:card_x + card_w]
        dark_overlay = np.full(sub_img.shape, 18, dtype=np.uint8)
        frame[card_y:card_y + card_h, card_x:card_x + card_w] = cv2.addWeighted(
            sub_img, 0.25, dark_overlay, 0.75, 0
        )

        # Elegant border stroke
        cv2.rectangle(
            frame,
            (card_x, card_y),
            (card_x + card_w, card_y + card_h),
            (0, 230, 118),
            2
        )

        # Header Title: Attraction Name & Pipeline Tag
        cv2.putText(
            frame,
            self.attraction_title.upper(),
            (card_x + 15, card_y + 26),
            cv2.FONT_HERSHEY_SIMPLEX,
            0.62,
            (255, 255, 255),
            2
        )

        # Live Status Badge (Upper Right of Card)
        if self.active_horse_count > 0:
            badge_text = "TRACKING ACTIVE"
            badge_color = (0, 230, 118) # Emerald Green
        else:
            badge_text = "STANDBY / CLEAR"
            badge_color = (180, 180, 180) # Gray

        cv2.putText(
            frame,
            f"[{badge_text}]",
            (card_x + 285, card_y + 26),
            cv2.FONT_HERSHEY_SIMPLEX,
            0.50,
            badge_color,
            2
        )

        # Primary Metric: Active Horses currently in view
        active_color = (0, 255, 200) if self.active_horse_count > 0 else (200, 200, 200)
        cv2.putText(
            frame,
            f"ACTIVE {self.label_plural.upper()} IN VIEW:  {self.active_horse_count}",
            (card_x + 15, card_y + 56),
            cv2.FONT_HERSHEY_SIMPLEX,
            0.72,
            active_color,
            2
        )

        # Secondary Metric: model info.
        #
        # NOTE: the count of distinct tracker IDs is deliberately NOT shown as a headline figure.
        # ByteTrack issues a fresh ID whenever a track is lost and reacquired, so one animal making
        # several round trips (and every occlusion along the way) inflates it badly -- 8 IDs for a
        # single pony in 60s during testing. Presenting that next to a ticket count invites exactly
        # the wrong comparison. Line crossings below are the auditable number.
        cv2.putText(
            frame,
            "MODEL: YOLO11 + ByteTrack",
            (card_x + 15, card_y + 80),
            cv2.FONT_HERSHEY_SIMPLEX,
            0.44,
            (200, 200, 200),
            1
        )

        # Primary Audit Metric: Tripwire Departures & Returns. This is the revenue-reconcilable
        # figure -- one crossing per ride, independent of how many track IDs were consumed.
        if self.tripwire_enabled and self.line_zone is not None:
            dep_str = f"RIDE DEPARTURES: {self.line_zone.in_count}   |   RETURNS: {self.line_zone.out_count}"
            cv2.putText(
                frame,
                dep_str,
                (card_x + 15, card_y + 104),
                cv2.FONT_HERSHEY_SIMPLEX,
                0.48,
                (255, 170, 0),
                2
            )

        return frame
