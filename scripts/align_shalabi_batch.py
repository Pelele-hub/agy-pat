import argparse
import difflib
import json
import re
import sys
import wave
import numpy as np
from faster_whisper import WhisperModel

MODEL_PATH = (
    "C:/Users/majji/AppData/Local/OmniVoice/hf_cache/"
    "models--deepdml--faster-whisper-large-v3-turbo-ct2/snapshots/"
    "4df90f75321148c3a29a9e2351b7ddf8f5b115a8"
)

DIACRITICS_RE = re.compile(r"[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED\u0640]")
NON_ARABIC_RE = re.compile(r"[^\u0621-\u064A]")


def norm_ar(text: str) -> str:
    if not text:
        return ""
    s = DIACRITICS_RE.sub("", text)
    s = re.sub(r"[أإآٱ]", "ا", s)
    s = s.replace("ى", "ي").replace("ة", "ه").replace("ؤ", "و").replace("ئ", "ي").replace("ء", "")
    s = NON_ARABIC_RE.sub("", s)
    return s


def word_sim(a: str, b: str) -> float:
    na, nb = norm_ar(a), norm_ar(b)
    if not na or not nb:
        return 0.0
    if na == nb:
        return 1.0
    return difflib.SequenceMatcher(None, na, nb).ratio()


def load_wav_rms(wav_path: str, step_ms: float = 10.0, win_ms: float = 25.0):
    with wave.open(wav_path, "rb") as wf:
        sr = wf.getframerate()
        nch = wf.getnchannels()
        raw = wf.readframes(wf.getnframes())
    samples = np.frombuffer(raw, dtype=np.int16).astype(np.float32)
    if nch > 1:
        samples = samples.reshape(-1, nch).mean(axis=1)
    step = max(1, int(sr * step_ms / 1000.0))
    win = max(1, int(sr * win_ms / 1000.0))
    times = []
    rms_vals = []
    for i in range(0, max(1, len(samples) - win), step):
        seg = samples[i : i + win]
        rms_vals.append(float(np.sqrt(np.mean(seg * seg))))
        times.append(i / sr)
    return np.array(times), np.array(rms_vals), len(samples) / sr


def refine_onset(t_est: float, times: np.ndarray, rms: np.ndarray, search_back: float = 0.25, search_fwd: float = 0.15) -> float:
    if len(times) == 0:
        return max(0.0, t_est)
    noise_floor = float(np.percentile(rms, 12))
    speech_thresh = max(noise_floor * 2.8, float(np.percentile(rms, 60)) * 0.14)
    lo = max(0.0, t_est - search_back)
    hi = t_est + search_fwd
    mask = (times >= lo) & (times <= hi)
    idx = np.where(mask)[0]
    if len(idx) == 0:
        return max(0.0, t_est)
    # Look for a quiet -> speech transition near t_est
    for k in idx:
        if rms[k] >= speech_thresh:
            # Make sure it wasn't already speaking continuously before lo
            if k > idx[0] or rms[max(0, k - 2)] < speech_thresh:
                return float(times[k])
    return max(0.0, t_est)


def refine_offset(t_est: float, times: np.ndarray, rms: np.ndarray, search_back: float = 0.15, search_fwd: float = 0.35) -> float:
    if len(times) == 0:
        return max(0.0, t_est)
    noise_floor = float(np.percentile(rms, 12))
    speech_thresh = max(noise_floor * 2.5, float(np.percentile(rms, 60)) * 0.12)
    lo = max(0.0, t_est - search_back)
    hi = t_est + search_fwd
    mask = (times >= lo) & (times <= hi)
    idx = np.where(mask)[0]
    if len(idx) == 0:
        return max(0.0, t_est)
    last_active = t_est
    for k in idx:
        if rms[k] >= speech_thresh:
            last_active = float(times[k]) + 0.025
    return max(t_est - 0.05, last_active)


def align_sequences(canon_words, whisper_words):
    """Needleman-Wunsch alignment mapping canonical words to whisper word timestamps."""
    n = len(canon_words)
    m = len(whisper_words)
    if n == 0 or m == 0:
        return []

    dp = [[-1e9] * (m + 1) for _ in range(n + 1)]
    bt = [[None] * (m + 1) for _ in range(n + 1)]
    dp[0][0] = 0.0
    for i in range(1, n + 1):
        dp[i][0] = dp[i - 1][0] - 0.85
        bt[i][0] = "skip_c"
    for j in range(1, m + 1):
        dp[0][j] = dp[0][j - 1] - 0.35
        bt[0][j] = "skip_w"

    for i in range(1, n + 1):
        cw = canon_words[i - 1]["imlaei"]
        for j in range(1, m + 1):
            sim = word_sim(cw, whisper_words[j - 1]["word"])
            match_score = dp[i - 1][j - 1] + (sim * 2.2 - 0.45)
            skip_c = dp[i - 1][j] - 0.85
            skip_w = dp[i][j - 1] - 0.35
            best = max(match_score, skip_c, skip_w)
            dp[i][j] = best
            if best == match_score:
                bt[i][j] = "match"
            elif best == skip_c:
                bt[i][j] = "skip_c"
            else:
                bt[i][j] = "skip_w"

    # Also allow stopping early in canonical list (since canon_words covers ~120-160s buffer)
    best_i = n
    best_j = m
    best_score = dp[n][m]
    for i in range(max(1, n // 3), n + 1):
        if dp[i][m] > best_score:
            best_score = dp[i][m]
            best_i = i
            best_j = m

    # Backtrack
    mapping = [None] * best_i
    i, j = best_i, best_j
    while i > 0 or j > 0:
        move = bt[i][j]
        if move == "match":
            w = whisper_words[j - 1]
            sim = word_sim(canon_words[i - 1]["imlaei"], w["word"])
            mapping[i - 1] = {
                "start": w["start"],
                "end": w["end"],
                "whisper_word": w["word"],
                "sim": round(sim, 3),
            }
            i -= 1
            j -= 1
        elif move == "skip_c":
            i -= 1
        elif move == "skip_w":
            j -= 1
        else:
            break

    # Interpolate any skipped canonical words cleanly between neighbors
    aligned = []
    for idx in range(best_i):
        cw = dict(canon_words[idx])
        m_entry = mapping[idx]
        if m_entry is not None:
            cw["start"] = m_entry["start"]
            cw["end"] = m_entry["end"]
            cw["sim"] = m_entry["sim"]
            cw["matched_word"] = m_entry["whisper_word"]
        else:
            # Find prev and next valid timestamps
            prev_t = 0.0
            for p in range(idx - 1, -1, -1):
                if mapping[p] is not None:
                    prev_t = mapping[p]["end"]
                    break
            next_t = prev_t + 0.45
            next_cnt = 1
            for q in range(idx + 1, best_i):
                if mapping[q] is not None:
                    next_t = mapping[q]["start"]
                    next_cnt = q - idx + 1
                    break
            step_t = max(0.20, (next_t - prev_t) / next_cnt)
            cw["start"] = round(prev_t, 3)
            cw["end"] = round(prev_t + step_t, 3)
            cw["sim"] = 0.0
            cw["matched_word"] = None
        aligned.append(cw)

    # Enforce monotonic timestamps
    for idx in range(len(aligned)):
        if idx > 0 and aligned[idx]["start"] < aligned[idx - 1]["start"]:
            aligned[idx]["start"] = aligned[idx - 1]["end"]
        if aligned[idx]["end"] <= aligned[idx]["start"]:
            aligned[idx]["end"] = round(aligned[idx]["start"] + 0.25, 3)

    return aligned


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True)
    parser.add_argument("--output", required=True)
    args = parser.parse_args()

    with open(args.input, "r", encoding="utf-8") as f:
        spec = json.load(f)

    wav_path = spec["wav_path"]
    canon_words = spec["words"]
    min_sec = float(spec.get("min_sec", 60.0))
    max_sec = float(spec.get("max_sec", 75.0))
    slice_start_sec = float(spec.get("slice_start_sec", 0.0))

    prompt_text = " ".join(w["imlaei"] for w in canon_words[:120])

    print(f"[Al Shalabi Aligner] Loading faster-whisper large-v3-turbo-ct2...", file=sys.stderr)
    model = WhisperModel(MODEL_PATH, device="cpu", compute_type="int8")

    # Decode 16kHz mono PCM directly via wave+numpy to bypass PyAV metadata_errors mismatch
    with wave.open(wav_path, "rb") as wf:
        sr = wf.getframerate()
        nch = wf.getnchannels()
        pcm = np.frombuffer(wf.readframes(wf.getnframes()), dtype=np.int16).astype(np.float32) / 32768.0
    if nch > 1:
        pcm = pcm.reshape(-1, nch).mean(axis=1)
    if sr != 16000:
        raise RuntimeError(f"Expected 16000 Hz WAV for faster-whisper, got {sr} Hz")

    print(f"[Al Shalabi Aligner] Transcribing {wav_path}...", file=sys.stderr)
    segments, _ = model.transcribe(
        pcm,
        language="ar",
        beam_size=5,
        word_timestamps=True,
        vad_filter=False,
        initial_prompt=prompt_text,
    )

    whisper_words = []
    for seg in segments:
        if not seg.words:
            continue
        for w in seg.words:
            txt = w.word.strip()
            if not txt:
                continue
            whisper_words.append({
                "word": txt,
                "start": round(float(w.start), 3),
                "end": round(float(w.end), 3),
            })

    if not whisper_words:
        raise RuntimeError("faster-whisper produced 0 words from the audio slice!")

    times, rms, wav_dur = load_wav_rms(wav_path)
    aligned = align_sequences(canon_words, whisper_words)

    # Trim any leading silence before first word
    raw_first_start = refine_onset(aligned[0]["start"], times, rms, search_back=0.30, search_fwd=0.20)
    trim_start_sec = max(0.0, round(raw_first_start - 0.06, 3))

    # Shift aligned words relative to trim_start_sec
    for w in aligned:
        w["rel_start"] = max(0.0, round(w["start"] - trim_start_sec, 3))
        w["rel_end"] = max(w["rel_start"] + 0.15, round(w["end"] - trim_start_sec, 3))

    # Choose optimal cut index strictly inside [min_sec, max_sec]
    def find_silence_valley(t_from: float, t_to: float) -> float:
        mask = (times >= t_from) & (times <= t_to)
        idx = np.where(mask)[0]
        if len(idx) == 0:
            return (t_from + t_to) / 2.0
        min_k = idx[int(np.argmin(rms[idx]))]
        return float(times[min_k])

    ayah_end_candidates = []
    word_candidates = []
    for idx, w in enumerate(aligned):
        is_ayah_end = (idx == len(aligned) - 1) or (aligned[idx + 1]["ayah"] != w["ayah"])
        next_abs_start = aligned[idx + 1]["start"] if idx + 1 < len(aligned) else wav_dur
        next_start = aligned[idx + 1]["rel_start"] if idx + 1 < len(aligned) else wav_dur - trim_start_sec
        pause_gap = max(0.0, next_start - w["rel_end"])
        max_fwd = max(0.15, min(0.75, next_abs_start - w["end"] - 0.05))
        refined_end = refine_offset(w["end"], times, rms, search_back=0.10, search_fwd=max_fwd) - trim_start_sec
        refined_end = max(w["rel_end"], round(refined_end, 3))
        # Snap cut into the silence valley between refined_end and next_start when a gap exists
        valley_abs = find_silence_valley(
            trim_start_sec + refined_end,
            min(next_abs_start - 0.04, trim_start_sec + refined_end + 0.55)
        )
        valley_rel = max(refined_end, round(valley_abs - trim_start_sec, 3))
        dur = min(next_start - 0.04, valley_rel + 0.05) if next_start > refined_end + 0.12 else refined_end + 0.12

        if min_sec <= dur <= max_sec:
            cand = (idx, dur, pause_gap, is_ayah_end)
            word_candidates.append(cand)
            if is_ayah_end:
                ayah_end_candidates.append(cand)

    if ayah_end_candidates:
        # Prefer full Ayah boundary closest to ~67s inside [60, 75]
        chosen_idx, total_dur, pause_gap, _ = min(ayah_end_candidates, key=lambda c: abs(c[1] - 67.0))
    elif word_candidates:
        # Prefer natural breath pause (>= 0.20s) closest to 67s
        pauses = [c for c in word_candidates if c[2] >= 0.20]
        pool = pauses if pauses else word_candidates
        chosen_idx, total_dur, pause_gap, _ = min(pool, key=lambda c: abs(c[1] - 67.0))
    else:
        # Fallback: pick last word <= max_sec
        under = [(idx, w["rel_end"] + 0.20, 0.2) for idx, w in enumerate(aligned) if w["rel_end"] + 0.20 <= max_sec]
        if not under:
            raise RuntimeError("Could not find any valid batch cut <= max_sec")
        chosen_idx, total_dur, pause_gap = under[-1]

    total_dur = round(min(max_sec, max(min_sec if word_candidates or ayah_end_candidates else total_dur, total_dur)), 3)
    selected_words = aligned[: chosen_idx + 1]

    # Compute exact next pointer & audio offset in full surah MP3 (snap to silence valley before next word)
    if chosen_idx + 1 < len(aligned):
        next_w = aligned[chosen_idx + 1]
        next_ayah = next_w["ayah"]
        next_word = next_w["word_num"]
        cut_abs = trim_start_sec + total_dur
        next_onset_abs = refine_onset(next_w["start"], times, rms, search_back=0.25, search_fwd=0.25)
        valley_abs = find_silence_valley(max(0.0, cut_abs - 0.15), max(cut_abs, next_onset_abs))
        next_audio_offset_sec = round(slice_start_sec + max(cut_abs - 0.05, min(valley_abs, next_onset_abs - 0.04)), 3)
    else:
        last_w = selected_words[-1]
        next_ayah = last_w["ayah"] + 1
        next_word = 1
        next_audio_offset_sec = round(slice_start_sec + trim_start_sec + total_dur, 3)

    # Group selected words into subtitle phrase cards (2-5 words, splitting at breath pauses when possible)
    chunks = []
    cur = []
    for k, w in enumerate(selected_words):
        if cur and w["ayah"] != cur[-1]["ayah"]:
            chunks.append(cur)
            cur = [w]
            continue
        cur.append(w)
        # Check pause to next word in same ayah
        same_ayah_next = (k + 1 < len(selected_words)) and (selected_words[k + 1]["ayah"] == w["ayah"])
        gap_next = (selected_words[k + 1]["rel_start"] - w["rel_end"]) if same_ayah_next else 999.0
        rem_in_ayah = 0
        for r in range(k + 1, len(selected_words)):
            if selected_words[r]["ayah"] == w["ayah"]:
                rem_in_ayah += 1
            else:
                break

        if not same_ayah_next:
            chunks.append(cur)
            cur = []
        elif len(cur) >= 3 and rem_in_ayah >= 2:
            chunks.append(cur)
            cur = []
        elif len(cur) >= 2 and gap_next >= 0.28 and rem_in_ayah >= 2:
            chunks.append(cur)
            cur = []
        elif len(cur) >= 5:
            chunks.append(cur)
            cur = []

    if cur:
        chunks.append(cur)

    # Refine each phrase card's start & end against RMS and avoid overlaps
    phrase_cards = []
    for idx, grp in enumerate(chunks):
        c_start = refine_onset(grp[0]["start"], times, rms, search_back=0.20, search_fwd=0.12) - trim_start_sec
        c_end = refine_offset(grp[-1]["end"], times, rms, search_back=0.08, search_fwd=0.22) - trim_start_sec
        c_start = max(0.0, round(c_start, 3))
        c_end = max(c_start + 0.35, round(c_end, 3))
        if idx > 0 and c_start < phrase_cards[-1]["end"]:
            mid = round((phrase_cards[-1]["end"] + c_start) / 2.0, 3)
            phrase_cards[-1]["end"] = max(phrase_cards[-1]["start"] + 0.3, mid)
            c_start = mid
        c_end = min(total_dur - 0.05, c_end)
        phrase_cards.append({
            "id": f"chunk_{idx + 1}",
            "surah": spec["surah"],
            "ayah": grp[0]["ayah"],
            "arabic": " ".join(x["uthmani"] for x in grp),
            "english": re.sub(r"\s+", " ", " ".join(x.get("english", "") for x in grp)).strip(),
            "start": c_start,
            "end": max(c_start + 0.3, c_end),
        })

    if phrase_cards:
        phrase_cards[-1]["end"] = round(total_dur - 0.05, 3)

    avg_sim = sum(w["sim"] for w in selected_words) / max(1, len(selected_words))
    out = {
        "slice_start_sec": slice_start_sec,
        "trim_start_sec": trim_start_sec,
        "abs_start_sec": round(slice_start_sec + trim_start_sec, 3),
        "abs_end_sec": round(slice_start_sec + trim_start_sec + total_dur, 3),
        "total_duration": total_dur,
        "start_ayah": selected_words[0]["ayah"],
        "start_word": selected_words[0]["word_num"],
        "end_ayah": selected_words[-1]["ayah"],
        "end_word": None if (chosen_idx + 1 >= len(aligned) or aligned[chosen_idx + 1]["ayah"] != selected_words[-1]["ayah"]) else selected_words[-1]["word_num"],
        "next_ayah": next_ayah,
        "next_word": next_word,
        "next_audio_offset_sec": next_audio_offset_sec,
        "avg_word_similarity": round(avg_sim, 3),
        "chunks": phrase_cards,
        "aligned_words": [
            {
                "ayah": w["ayah"],
                "word_num": w["word_num"],
                "uthmani": w["uthmani"],
                "matched": w["matched_word"],
                "sim": w["sim"],
                "rel_start": w["rel_start"],
                "rel_end": w["rel_end"],
            }
            for w in selected_words
        ],
    }

    with open(args.output, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=2)

    print(
        f"[Al Shalabi Aligner] Aligned {len(selected_words)} words "
        f"({out['start_ayah']}:{out['start_word']} -> {out['end_ayah']}:{out['end_word'] or 'end'}), "
        f"duration={total_dur:.2f}s, avg_sim={avg_sim:.3f}, cards={len(phrase_cards)}",
        file=sys.stderr,
    )


if __name__ == "__main__":
    main()
