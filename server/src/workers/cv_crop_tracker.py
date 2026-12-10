#!/usr/bin/env python3
"""
OpenCV subject-aware vertical crop tracker for generated clips.
Supports single-clip mode and multi-clip batch mode (loading cascades once).
Uses fast FFmpeg keyframe seeking when possible with cv2.VideoCapture fallback.
"""
import argparse
import json
import os
import subprocess
import sys
import cv2
import numpy as np


def make_even(n, minimum=64):
    val = max(minimum, int(round(n)))
    return val if val % 2 == 0 else val - 1


def read_exact(stream, size):
    chunks = []
    remaining = size
    while remaining > 0:
        chunk = stream.read(remaining)
        if not chunk:
            break
        chunks.append(chunk)
        remaining -= len(chunk)
    if remaining > 0:
        return None
    return b"".join(chunks)


def rdp_simplify(points, epsilon=0.025):
    if len(points) <= 2:
        return points
    start = points[0]
    end = points[-1]
    dx = end["t"] - start["t"]
    dy = end["xNorm"] - start["xNorm"]
    dz = end["yNorm"] - start["yNorm"]

    max_dist = 0.0
    max_idx = 0
    norm = (dx * dx + dy * dy + dz * dz) ** 0.5
    for i in range(1, len(points) - 1):
        p = points[i]
        if norm < 1e-9:
            dist = ((p["xNorm"] - start["xNorm"]) ** 2 + (p["yNorm"] - start["yNorm"]) ** 2) ** 0.5
        else:
            t_proj = ((p["t"] - start["t"]) / max(1e-6, dx)) if abs(dx) > 1e-6 else 0.0
            t_proj = max(0.0, min(1.0, t_proj))
            interp_x = start["xNorm"] + t_proj * dy
            interp_y = start["yNorm"] + t_proj * dz
            dist = ((p["xNorm"] - interp_x) ** 2 + (p["yNorm"] - interp_y) ** 2) ** 0.5
        if dist > max_dist:
            max_dist = dist
            max_idx = i

    if max_dist > epsilon:
        left = rdp_simplify(points[: max_idx + 1], epsilon)
        right = rdp_simplify(points[max_idx:], epsilon)
        return left[:-1] + right
    return [start, end]


def load_cascades():
    cascades_dir = cv2.data.haarcascades
    return (
        cv2.CascadeClassifier(os.path.join(cascades_dir, "haarcascade_frontalface_default.xml")),
        cv2.CascadeClassifier(os.path.join(cascades_dir, "haarcascade_profileface.xml")),
        cv2.CascadeClassifier(os.path.join(cascades_dir, "haarcascade_upperbody.xml")),
    )


def iter_clip_frames_ffmpeg(ffmpeg_bin, video_path, start_sec, end_sec, sample_fps, proc_w, proc_h):
    dur = max(0.2, float(end_sec) - float(start_sec))
    cmd = [
        ffmpeg_bin,
        "-hide_banner",
        "-loglevel", "error",
        "-ss", f"{max(0.0, float(start_sec)):.3f}",
        "-t", f"{dur:.3f}",
        "-i", video_path,
        "-vf", f"fps={sample_fps},scale={proc_w}:{proc_h}:flags=fast_bilinear",
        "-pix_fmt", "bgr24",
        "-f", "rawvideo",
        "pipe:1",
    ]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    frame_bytes = proc_w * proc_h * 3
    dt = 1.0 / max(1.0, float(sample_fps))
    idx = 0
    try:
        while True:
            buf = read_exact(proc.stdout, frame_bytes)
            if buf is None:
                break
            frame = np.frombuffer(buf, dtype=np.uint8).reshape((proc_h, proc_w, 3))
            t_rel = idx * dt
            yield t_rel, start_sec + t_rel, frame
            idx += 1
    finally:
        try:
            if proc.stdout:
                proc.stdout.close()
        except Exception:
            pass
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=3)
            except Exception:
                proc.kill()
        else:
            proc.wait()


def iter_clip_frames_cv2(video_path, start_sec, end_sec, sample_fps, proc_w, proc_h):
    cap = cv2.VideoCapture(video_path)
    if not cap.isOpened():
        raise RuntimeError(f"Cannot open video for crop tracking: {video_path}")
    try:
        cap.set(cv2.CAP_PROP_POS_MSEC, max(0.0, start_sec) * 1000.0)
        sample_interval = 1.0 / max(1.0, min(6.0, float(sample_fps)))
        next_t = start_sec
        while True:
            if not cap.grab():
                break
            pos_msec = float(cap.get(cv2.CAP_PROP_POS_MSEC) or 0.0)
            t_abs = pos_msec / 1000.0 if pos_msec > 0 else next_t
            if t_abs > end_sec + 0.05:
                break
            if t_abs + 1e-5 < next_t:
                continue
            ret, frame = cap.retrieve()
            if not ret or frame is None:
                break
            next_t = t_abs + sample_interval
            small = cv2.resize(frame, (proc_w, proc_h), interpolation=cv2.INTER_AREA)
            yield max(0.0, t_abs - start_sec), t_abs, small
    finally:
        cap.release()


def track_subject_crop(
    video_path,
    start_sec,
    end_sec,
    cascades,
    sample_fps=3.0,
    cuts=None,
    margin=0.08,
    width_hint=0,
    height_hint=0,
    ffmpeg_bin="ffmpeg",
):
    face_cascade, profile_cascade, upper_cascade = cascades
    cuts = sorted(float(c) for c in (cuts or []) if start_sec < float(c) < end_sec)
    cut_idx = 0

    src_w = int(width_hint or 0)
    src_h = int(height_hint or 0)
    if src_w <= 0 or src_h <= 0:
        cap = cv2.VideoCapture(video_path)
        if cap.isOpened():
            src_w = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH) or 320)
            src_h = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT) or 180)
            cap.release()
        else:
            src_w, src_h = 320, 180

    proc_w = 320
    proc_h = make_even(src_h * (proc_w / float(max(1, src_w))), minimum=64)

    prev_gray = None
    raw_samples = []

    def consume_frames(frame_iter):
        nonlocal prev_gray
        for t_rel, t_abs, small in frame_iter:
            gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
            gray_eq = cv2.equalizeHist(gray)

            cx = None
            cy = None
            confidence = 0.0
            source = "fallback"

            faces = face_cascade.detectMultiScale(gray_eq, scaleFactor=1.15, minNeighbors=4, minSize=(22, 22))
            if len(faces) == 0:
                faces = profile_cascade.detectMultiScale(gray_eq, scaleFactor=1.15, minNeighbors=4, minSize=(22, 22))

            if len(faces) > 0:
                best = max(faces, key=lambda f: (f[2] * f[3]) * (1.0 - 0.25 * abs(((f[0] + f[2] * 0.5) / proc_w) - 0.5)))
                bx, by, bw, bh = best
                cx = (bx + bw * 0.5) / proc_w
                cy = (by + bh * 0.5) / proc_h
                confidence = 0.95
                source = "face"
            else:
                bodies = upper_cascade.detectMultiScale(gray_eq, scaleFactor=1.15, minNeighbors=3, minSize=(36, 36))
                if len(bodies) > 0:
                    best = max(bodies, key=lambda b: b[2] * b[3])
                    bx, by, bw, bh = best
                    cx = (bx + bw * 0.5) / proc_w
                    cy = (by + bh * 0.35) / proc_h
                    confidence = 0.72
                    source = "upper_body"

            if cx is None and prev_gray is not None:
                diff = cv2.absdiff(cv2.GaussianBlur(prev_gray, (5, 5), 0), cv2.GaussianBlur(gray, (5, 5), 0))
                _, mask = cv2.threshold(diff, 18, 255, cv2.THRESH_BINARY)
                mask_sum = float(np.sum(mask))
                if mask_sum > 255.0 * 12:
                    ys, xs = np.mgrid[0:proc_h, 0:proc_w]
                    cx = float(np.sum(xs * mask) / mask_sum / proc_w)
                    cy = float(np.sum(ys * mask) / mask_sum / proc_h)
                    confidence = 0.55
                    source = "motion"

            prev_gray = gray

            raw_samples.append({
                "t": round(t_rel, 3),
                "tAbs": round(t_abs, 3),
                "cx": cx,
                "cy": cy,
                "confidence": confidence,
                "source": source
            })

    try:
        consume_frames(iter_clip_frames_ffmpeg(ffmpeg_bin, video_path, start_sec, end_sec, sample_fps, proc_w, proc_h))
    except Exception:
        raw_samples.clear()
        prev_gray = None

    if not raw_samples:
        consume_frames(iter_clip_frames_cv2(video_path, start_sec, end_sec, sample_fps, proc_w, proc_h))

    if not raw_samples:
        return [{"t": 0.0, "xNorm": 0.5, "yNorm": 0.5, "source": "center"}]

    smoothed = []
    cur_x = next((s["cx"] for s in raw_samples if s["cx"] is not None), 0.5)
    cur_y = next((s["cy"] for s in raw_samples if s["cy"] is not None), 0.5)
    last_t = raw_samples[0]["t"]
    max_vel = 0.24

    for s in raw_samples:
        dt = max(0.05, s["t"] - last_t)
        last_t = s["t"]

        crossed_cut = False
        while cut_idx < len(cuts) and cuts[cut_idx] <= s["tAbs"]:
            crossed_cut = True
            cut_idx += 1

        target_x = s["cx"] if s["cx"] is not None else cur_x * 0.88 + 0.5 * 0.12
        target_y = s["cy"] if s["cy"] is not None else cur_y * 0.88 + 0.5 * 0.12

        safe_margin = max(0.02, min(0.25, float(margin)))
        target_x = max(safe_margin, min(1.0 - safe_margin, target_x))
        target_y = max(safe_margin, min(1.0 - safe_margin, target_y))

        if crossed_cut and s["confidence"] >= 0.5:
            cur_x = target_x
            cur_y = target_y
        else:
            dx = target_x - cur_x
            dy = target_y - cur_y
            if abs(dx) < 0.045:
                dx = 0.0
            if abs(dy) < 0.045:
                dy = 0.0

            alpha = 0.32 if s["confidence"] >= 0.7 else 0.18
            step_x = max(-max_vel * dt, min(max_vel * dt, dx * alpha))
            step_y = max(-max_vel * dt, min(max_vel * dt, dy * alpha))
            cur_x += step_x
            cur_y += step_y

        smoothed.append({
            "t": s["t"],
            "xNorm": round(float(cur_x), 4),
            "yNorm": round(float(cur_y), 4),
            "source": s["source"]
        })

    simplified = rdp_simplify(smoothed, epsilon=0.022)
    if len(simplified) > 26:
        step = max(1, len(simplified) // 24)
        trimmed = simplified[::step]
        if trimmed[-1] != simplified[-1]:
            trimmed.append(simplified[-1])
        simplified = trimmed

    return simplified


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--video", required=True)
    parser.add_argument("--start", type=float, default=0.0)
    parser.add_argument("--end", type=float, default=0.0)
    parser.add_argument("--batch-json", default="")
    parser.add_argument("--sample-fps", type=float, default=3.0)
    parser.add_argument("--margin", type=float, default=0.08)
    parser.add_argument("--cuts", default="[]")
    parser.add_argument("--width", type=int, default=0)
    parser.add_argument("--height", type=int, default=0)
    parser.add_argument("--ffmpeg", default="ffmpeg")
    args = parser.parse_args()

    try:
        cascades = load_cascades()
        cuts = json.loads(args.cuts)
        if args.batch_json:
            items = json.loads(args.batch_json)
            results = {}
            total = max(1, len(items))
            for idx, item in enumerate(items):
                kfs = track_subject_crop(
                    args.video,
                    float(item["start"]),
                    float(item["end"]),
                    cascades,
                    sample_fps=args.sample_fps,
                    cuts=cuts,
                    margin=float(item.get("margin", args.margin)),
                    width_hint=args.width,
                    height_hint=args.height,
                    ffmpeg_bin=args.ffmpeg,
                )
                results[item["id"]] = kfs
                print(json.dumps({
                    "type": "progress",
                    "completed": idx + 1,
                    "total": total,
                    "percent": round(((idx + 1) / total) * 100.0, 1)
                }), flush=True)
            print(json.dumps({"type": "result", "results": results}), flush=True)
        else:
            keyframes = track_subject_crop(
                args.video,
                args.start,
                args.end,
                cascades,
                sample_fps=args.sample_fps,
                cuts=cuts,
                margin=args.margin,
                width_hint=args.width,
                height_hint=args.height,
                ffmpeg_bin=args.ffmpeg,
            )
            print(json.dumps({"keyframes": keyframes}), flush=True)
    except Exception as exc:
        print(json.dumps({"error": str(exc)}), file=sys.stderr, flush=True)
        sys.exit(1)


if __name__ == "__main__":
    main()
