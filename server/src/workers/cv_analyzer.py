#!/usr/bin/env python3
"""
Local OpenCV sequential frame analyzer for scene-change and motion detection.
Uses multi-threaded FFmpeg downscaled rawvideo pipe for fast CPU/VFR decoding,
with automatic fallback to cv2.VideoCapture if FFmpeg piping is unavailable.
"""
import argparse
import json
import subprocess
import sys
import cv2
import numpy as np


def make_even(n, minimum=64):
    val = max(minimum, int(round(n)))
    return val if val % 2 == 0 else val - 1


def probe_dimensions_with_cv2(video_path):
    cap = cv2.VideoCapture(video_path)
    if not cap.isOpened():
        return 0, 0, 30.0, 0.0
    try:
        w = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH) or 0)
        h = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT) or 0)
        fps = float(cap.get(cv2.CAP_PROP_FPS) or 30.0)
        if fps <= 0.1 or fps > 240:
            fps = 30.0
        frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
        dur = (frames / fps) if frames > 0 else 0.0
        return w, h, fps, dur
    finally:
        cap.release()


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


def iter_frames_ffmpeg(ffmpeg_bin, video_path, sample_fps, target_w, target_h, threads):
    cmd = [
        ffmpeg_bin,
        "-hide_banner",
        "-loglevel", "error",
        "-threads", str(max(1, int(threads or 2))),
        "-i", video_path,
        "-vf", f"fps={sample_fps},scale={target_w}:{target_h}:flags=fast_bilinear",
        "-pix_fmt", "bgr24",
        "-f", "rawvideo",
        "pipe:1",
    ]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    frame_bytes = target_w * target_h * 3
    idx = 0
    dt = 1.0 / max(0.5, float(sample_fps))
    try:
        while True:
            buf = read_exact(proc.stdout, frame_bytes)
            if buf is None:
                break
            frame = np.frombuffer(buf, dtype=np.uint8).reshape((target_h, target_w, 3))
            yield idx * dt, frame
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


def iter_frames_cv2(video_path, sample_fps, target_w, target_h):
    cap = cv2.VideoCapture(video_path)
    if not cap.isOpened():
        raise RuntimeError(f"OpenCV failed to open video: {video_path}")
    try:
        native_fps = float(cap.get(cv2.CAP_PROP_FPS) or 30.0)
        if native_fps <= 0.1 or native_fps > 240:
            native_fps = 30.0
        sample_interval = 1.0 / max(0.5, min(10.0, float(sample_fps)))
        next_sample_t = 0.0
        frame_idx = 0
        last_t = -1.0

        while True:
            if not cap.grab():
                break
            pos_msec = float(cap.get(cv2.CAP_PROP_POS_MSEC) or 0.0)
            t_sec = pos_msec / 1000.0 if pos_msec > 0 else (frame_idx / native_fps)
            frame_idx += 1
            if last_t >= 0 and t_sec <= last_t:
                t_sec = max(t_sec, frame_idx / native_fps)
            if t_sec + 1e-6 < next_sample_t:
                continue
            ret, frame = cap.retrieve()
            if not ret or frame is None:
                continue
            last_t = t_sec
            next_sample_t = t_sec + sample_interval
            small = cv2.resize(frame, (target_w, target_h), interpolation=cv2.INTER_AREA)
            yield t_sec, small
    finally:
        cap.release()


def compute_bins_and_events(
    video_path,
    sample_fps=2.0,
    bin_size=0.5,
    duration_hint=0.0,
    width_hint=0,
    height_hint=0,
    threads=2,
    ffmpeg_bin="ffmpeg",
):
    if threads and threads > 0:
        cv2.setNumThreads(int(threads))

    src_w = int(width_hint or 0)
    src_h = int(height_hint or 0)
    est_duration = float(duration_hint or 0.0)
    if src_w <= 0 or src_h <= 0 or est_duration <= 0:
        cw, ch, _, cdur = probe_dimensions_with_cv2(video_path)
        if src_w <= 0:
            src_w = cw
        if src_h <= 0:
            src_h = ch
        if est_duration <= 0:
            est_duration = cdur

    if src_w <= 0 or src_h <= 0:
        src_w, src_h = 320, 180
    if est_duration <= 0:
        est_duration = 1.0

    target_w = 320
    target_h = make_even(src_h * (target_w / float(max(1, src_w))), minimum=64)
    flow_w = 160
    flow_h = make_even(src_h * (flow_w / float(max(1, src_w))), minimum=48)

    prev_gray_flow = None
    prev_hist = None
    prev_edges = None
    prev_gray_small = None

    samples = []
    scene_cuts = []
    last_cut_t = -10.0
    last_progress_emit_t = -1.0

    def process_stream(frame_iterator):
        nonlocal prev_gray_flow, prev_hist, prev_edges, prev_gray_small, last_cut_t, last_progress_emit_t
        for t_sec, small in frame_iterator:
            gray_small = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
            gray_blur = cv2.GaussianBlur(gray_small, (5, 5), 0)
            hsv_small = cv2.cvtColor(small, cv2.COLOR_BGR2HSV)

            hist = cv2.calcHist([hsv_small], [0, 1, 2], None, [8, 8, 4], [0, 180, 0, 256, 0, 256])
            cv2.normalize(hist, hist)

            edges = cv2.Canny(gray_blur, 60, 150)
            gray_flow = cv2.resize(gray_blur, (flow_w, flow_h), interpolation=cv2.INTER_AREA)

            hist_diff = 0.0
            edge_diff = 0.0
            mad_diff = 0.0
            scene_score = 0.0
            motion_score = 0.0
            flow_p90 = 0.0
            motion_cx = 0.5
            motion_cy = 0.5

            if prev_hist is not None:
                hist_diff = float(cv2.compareHist(prev_hist, hist, cv2.HISTCMP_BHATTACHARYYA))
                mad_diff = float(np.mean(cv2.absdiff(prev_gray_small, gray_blur)) / 255.0)
                if prev_edges is not None:
                    xor_edges = cv2.bitwise_xor(prev_edges, edges)
                    edge_diff = float(np.mean(xor_edges) / 255.0)

                scene_score = min(1.0, (hist_diff * 0.65) + (mad_diff * 0.85) + (edge_diff * 0.45))

                is_hard_cut = (hist_diff >= 0.36) or (hist_diff >= 0.23 and mad_diff >= 0.14)
                if is_hard_cut and (t_sec - last_cut_t) >= 0.45:
                    last_cut_t = t_sec
                    scene_cuts.append({
                        "timestamp": round(t_sec, 3),
                        "strength": round(min(1.0, max(hist_diff, scene_score)), 4),
                        "histDiff": round(hist_diff, 4),
                        "luminanceDiff": round(mad_diff, 4)
                    })

            if prev_gray_flow is not None:
                flow = cv2.calcOpticalFlowFarneback(
                    prev_gray_flow, gray_flow, None,
                    pyr_scale=0.5, levels=2, winsize=9,
                    iterations=2, poly_n=5, poly_sigma=1.1, flags=0
                )
                mag, _ = cv2.cartToPolar(flow[..., 0], flow[..., 1])
                mean_mag = float(np.mean(mag))
                flow_p90 = float(np.percentile(mag, 90))
                pixel_diff = float(np.mean(cv2.absdiff(prev_gray_flow, gray_flow)) / 255.0)

                motion_raw = (mean_mag * 0.14) + (flow_p90 * 0.06) + (pixel_diff * 1.4)
                motion_score = float(min(1.0, motion_raw))

                mag_sum = float(np.sum(mag))
                if mag_sum > 1e-3:
                    ys, xs = np.mgrid[0:flow_h, 0:flow_w]
                    motion_cx = float(np.sum(xs * mag) / mag_sum / flow_w)
                    motion_cy = float(np.sum(ys * mag) / mag_sum / flow_h)

            samples.append({
                "t": round(t_sec, 3),
                "sceneScore": round(scene_score, 4),
                "motionScore": round(motion_score, 4),
                "flowP90": round(flow_p90, 4),
                "motionCx": round(motion_cx, 4),
                "motionCy": round(motion_cy, 4)
            })

            prev_hist = hist
            prev_edges = edges
            prev_gray_small = gray_blur
            prev_gray_flow = gray_flow

            if t_sec - last_progress_emit_t >= 1.0 or last_progress_emit_t < 0:
                last_progress_emit_t = t_sec
                pct = min(99.0, (t_sec / est_duration) * 100.0)
                print(json.dumps({
                    "type": "progress",
                    "processedSec": round(t_sec, 2),
                    "totalSec": round(est_duration, 2),
                    "percent": round(pct, 1),
                    "sampledFrames": len(samples)
                }), flush=True)

    try:
        process_stream(iter_frames_ffmpeg(ffmpeg_bin, video_path, sample_fps, target_w, target_h, threads))
    except Exception:
        samples.clear()
        scene_cuts.clear()
        prev_gray_flow = prev_hist = prev_edges = prev_gray_small = None
        last_cut_t = -10.0
        last_progress_emit_t = -1.0

    if not samples:
        process_stream(iter_frames_cv2(video_path, sample_fps, target_w, target_h))

    actual_duration = max(est_duration, samples[-1]["t"] if samples else 0.0)
    num_bins = max(1, int(np.ceil(actual_duration / bin_size)))
    bins = []

    sample_idx = 0
    last_motion = 0.0
    last_scene = 0.0
    for b in range(num_bins):
        b_start = b * bin_size
        b_end = (b + 1) * bin_size
        b_motions = []
        b_scenes = []
        b_cx = []
        b_cy = []

        while sample_idx < len(samples) and samples[sample_idx]["t"] < b_end:
            s = samples[sample_idx]
            if s["t"] >= b_start - 1e-6:
                b_motions.append(s["motionScore"])
                b_scenes.append(s["sceneScore"])
                b_cx.append(s["motionCx"])
                b_cy.append(s["motionCy"])
            sample_idx += 1

        if b_motions:
            m_val = float(np.max(b_motions) * 0.65 + np.mean(b_motions) * 0.35)
            s_val = float(np.max(b_scenes))
            cx_val = float(np.mean(b_cx))
            cy_val = float(np.mean(b_cy))
            last_motion = m_val * 0.7
            last_scene = s_val * 0.4
        else:
            m_val = last_motion
            s_val = last_scene
            cx_val = 0.5
            cy_val = 0.5
            last_motion *= 0.85
            last_scene *= 0.5

        bins.append({
            "t": round(b_start, 3),
            "motion": round(m_val, 4),
            "scene": round(s_val, 4),
            "cx": round(cx_val, 4),
            "cy": round(cy_val, 4)
        })

    print(json.dumps({
        "type": "result",
        "duration": round(actual_duration, 3),
        "sampledFrames": len(samples),
        "sceneCuts": scene_cuts,
        "bins": bins
    }), flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--video", required=True)
    parser.add_argument("--sample-fps", type=float, default=2.0)
    parser.add_argument("--bin-size", type=float, default=0.5)
    parser.add_argument("--duration", type=float, default=0.0)
    parser.add_argument("--width", type=int, default=0)
    parser.add_argument("--height", type=int, default=0)
    parser.add_argument("--threads", type=int, default=2)
    parser.add_argument("--ffmpeg", default="ffmpeg")
    args = parser.parse_args()

    try:
        compute_bins_and_events(
            args.video,
            sample_fps=args.sample_fps,
            bin_size=args.bin_size,
            duration_hint=args.duration,
            width_hint=args.width,
            height_hint=args.height,
            threads=args.threads,
            ffmpeg_bin=args.ffmpeg,
        )
    except Exception as exc:
        print(json.dumps({"type": "error", "message": str(exc)}), file=sys.stderr, flush=True)
        sys.exit(1)


if __name__ == "__main__":
    main()
