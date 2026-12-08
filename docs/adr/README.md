# Architecture Decision Records (ADRs)

This directory documents the key architectural and design decisions made for the **Zoo & Safari Computer Vision Analytics Platform**.

---

## Index of Records

| ADR ID | Title | Status | Date | Key Impact |
| :--- | :--- | :---: | :---: | :--- |
| **[ADR-001](file:///c:/Users/Magnet%20Busdev-2/Documents/temp/zoo-monitor/docs/adr/ADR-001-multi-camera-inline-roi-architecture.md)** | **Multi-Camera Decoupled Pipeline & Inline ROI Architecture** | `Accepted` | 2026-09-23 | Decouples pipeline logic from physical layouts; allows inline `roi:` per camera in `cameras.yaml` with zero code duplication. |
| **[ADR-002](file:///c:/Users/Magnet%20Busdev-2/Documents/temp/zoo-monitor/docs/adr/ADR-002-cashier-dual-zone-presence-and-queue-monitoring.md)** | **Cashier Dual-Zone Presence & Customer Queue Monitoring** | `Accepted` | 2026-09-23 | Replaces single ROI with `clerk_zone` + `visitor_zone`; tracks 4 operational states (`SERVING`, `IDLE`, `UNATTENDED`, `CUSTOMER WAITING`). |
| **[ADR-003](file:///c:/Users/Magnet%20Busdev-2/Documents/temp/zoo-monitor/docs/adr/ADR-003-vision-model-selection-yolo11s-overhead-perspective.md)** | **Vision Model Selection for Overhead Perspective (YOLO11s vs. YOLO26)** | `Accepted` | 2026-09-23 | Empirical benchmark proving YOLO11s (0.88–0.94 conf) vastly outperforms YOLO26 on overhead, seated cashier angles with partial occlusion. |
| **[ADR-004](file:///c:/Users/Magnet%20Busdev-2/Documents/temp/zoo-monitor/docs/adr/ADR-004-queue-depth-and-dwell-time-filtering.md)** | **Queue Depth Segmentation & Dwell-Time Filtering to Reject Pedestrian False Positives** | `Accepted` | 2026-09-23 | Separates foreground queue bay from background walkway behind blue ribbon via refined ROI + `min_waiting_confirm_sec: 3` dwell-time filter. |
| **[ADR-005](file:///c:/Users/Magnet%20Busdev-2/Documents/temp/zoo-monitor/docs/adr/ADR-005-indonesian-license-plate-recognition-anpr-gateway.md)** | **Indonesian License Plate Recognition (ANPR / LPR) for Vehicle Gateway Audit** | `Accepted` | 2026-09-24 | 2-stage YOLO11 ONNX plate detector + OCR with Indonesian TNKB regional code parser & tax stamp filter for vehicle audit. |
| **[ADR-006](file:///c:/Users/Magnet%20Busdev-2/Documents/temp/zoo-monitor/docs/adr/ADR-006-nx-best-shot-ordering-and-inference-clock-track-lifetimes.md)** | **Nx Best Shot Emission Ordering & Inference-Clock Track Lifetimes** | `Accepted` | 2026-09-25 | Fixes intermittent Nx thumbnails: object metadata must precede Best Shots, delayed 3 inference passes, with all track lifetimes counted in inference passes rather than pushed frames. |
| **[ADR-007](file:///c:/Users/Magnet%20Busdev-2/Documents/temp/zoo-monitor/docs/adr/ADR-007-vendored-bytetrack-per-camera-tracker-toggle.md)** | **Vendored ByteTrack with a Per-Camera Tracker Toggle** | `Accepted` | 2026-09-30 | Adds the ByteTrack reference C++ tracker, patched to be safe inside the mediaserver, as a per-camera Nx setting (default off) next to the IoU tracker. It suits slow scenes; fast motion at low pass rates stays on IoU. |
| **[ADR-008](ADR-008-python-analytics-mediamtx-dashboard-nx-optional.md)** | **Python Analytics + MediaMTX + Web Dashboard; Nx Optional** | `Accepted` | 2026-10-02 | ~12 cameras per site: Python runs all rules, MediaMTX records and serves event clips, the dashboard is the only UI (live preview, snapshots, clips, login). The C++ plugin is frozen; Nx is used only where a site already records on it. |
| **[ADR-009](ADR-009-camera-centric-multi-usecase-and-single-stream-fanout.md)** | **Camera-Centric Multi-UseCase Architecture & Single-Stream Fan-Out** | `Accepted` | 2026-12-02 | Evolves 1:1 camera-usecase to 1:N `CameraUseCase`, composite `Metric` PK, single-stream engine fan-out with per-slot FPS throttling & draw-on-demand, clean live view (`PUBLISH_BOXES=false`), and white-label branding. |
| **[ADR-010](ADR-010-public-integration-openapi-and-bullmq-webhooks.md)** | **Public Integration OpenAPI & BullMQ Async Webhook Delivery** | `Accepted` | 2026-12-03 | Adds pruned `/api/integration-docs` (`MANAGER`+), direct BullMQ `webhooks` queue/worker decoupled from ingest with 5-step backoff, HMAC-SHA256 signing, catalog-validated `<useCase>.<type>` filters, `payloadVersion: 1`, SSRF protection, and 7-day append-only delivery logs. |
| **[ADR-011](ADR-011-hybrid-offline-ed25519-license.md)** | **Hybrid Offline Ed25519 License, Non-Root Host Fingerprinting & Deterministic Capping** | `Accepted` | 2026-12-08 | Adds zero-dep `@magnivision/license` (`mv1` raw-bytes Ed25519, `kid` multi-key rotation, 35d trial cap), root `machine-id-init` container, hybrid file + `LicenseState` anti clock-rollback, `MANAGER`+ license install, read-only expiry (live CCTV stays on), and deterministic soft-downgrade capping. |

---

## Format & Governance
These ADRs follow the [MADR](https://adr.github.io/madr/) specification to ensure transparent engineering trade-offs, reproducible benchmarks, and verifiable production criteria.
