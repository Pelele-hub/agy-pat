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


def load_wav_pcm_and_rms(wav_path: str, step_ms: float = 10.0, win_ms: float = 20.0):
    with wave.open(wav_path, "rb") as wf:
        sr = wf.getframerate()
        nch = wf.getnchannels()
        raw = wf.readframes(wf.getnframes())
    pcm = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    if nch > 1:
        pcm = pcm.reshape(-1, nch).mean(axis=1)
    if sr != 16000:
        raise RuntimeError(f"Expected 16000 Hz WAV for faster-whisper, got {sr} Hz")

    step = max(1, int(sr * step_ms / 1000.0))
    win = max(1, int(sr * win_ms / 1000.0))
    times = []
    rms_vals = []
    for i in range(0, max(1, len(pcm) - win), step):
        seg = pcm[i : i + win]
        rms_vals.append(float(np.sqrt(np.mean(seg * seg))))
        times.append(i / sr)
    return pcm, sr, np.array(times), np.array(rms_vals), len(pcm) / sr


def find_silences(times: np.ndarray, rms: np.ndarray, total_dur: float, min_silence_sec: float = 0.25):
    """Find true breath/silence intervals where vocal energy drops near noise floor."""
    if len(times) == 0:
        return []
    noise_floor = float(np.percentile(rms, 10))
    sil_thresh = max(0.018, noise_floor * 1.9, float(np.percentile(rms, 65)) * 0.12)
    is_silent = rms < sil_thresh

    silences = []
    in_sil = False
    sil_start = 0.0
    for idx, val in enumerate(is_silent):
        t = float(times[idx])
        if val and not in_sil:
            in_sil = True
            sil_start = t
        elif not val and in_sil:
            in_sil = False
            if t - sil_start >= min_silence_sec:
                silences.append((sil_start, t))
    if in_sil and (total_dur - sil_start >= min_silence_sec):
        silences.append((sil_start, total_dur))
    return silences


def transcribe_region(model, pcm, sr, t0: float, t1: float):
    s0 = max(0, int(t0 * sr))
    s1 = min(len(pcm), int(t1 * sr))
    if s1 - s0 < int(0.25 * sr):
        return []
    segs, _ = model.transcribe(
        pcm[s0:s1],
        language="ar",
        beam_size=5,
        word_timestamps=True,
        vad_filter=False,
        condition_on_previous_text=False,
    )
    words = []
    for seg in segs:
        if not seg.words:
            continue
        for w in seg.words:
            txt = w.word.strip()
            # Filter out non-Arabic Whisper punctuation/numeric hallucinations (e.g. "111.")
            if not txt or len(norm_ar(txt)) == 0:
                continue
            words.append({
                "word": txt,
                "start": round(t0 + float(w.start), 3),
                "end": round(t0 + float(w.end), 3),
            })
    return words


def refine_vocal_onset(t_est: float, times: np.ndarray, rms: np.ndarray, speech_thresh: float, max_shift: float = 0.18) -> float:
    """Snap to exact vocal start without drifting backward into silence."""
    if len(times) == 0:
        return max(0.0, t_est)
    lo = max(0.0, t_est - max_shift)
    hi = t_est + max_shift
    idx = np.where((times >= lo) & (times <= hi))[0]
    if len(idx) == 0:
        return max(0.0, t_est)
    # Find first active frame inside window
    for k in idx:
        if rms[k] >= speech_thresh:
            return float(times[k])
    return max(0.0, t_est)


def refine_vocal_offset(t_est: float, times: np.ndarray, rms: np.ndarray, speech_thresh: float, max_back: float = 0.15, max_fwd: float = 0.25) -> float:
    """Snap to exact vocal end so subtitle disappears right when speech stops."""
    if len(times) == 0:
        return max(0.0, t_est)
    lo = max(0.0, t_est - max_back)
    hi = t_est + max_fwd
    idx = np.where((times >= lo) & (times <= hi))[0]
    if len(idx) == 0:
        return max(0.0, t_est)
    last_active = None
    for k in idx:
        if rms[k] >= speech_thresh:
            last_active = float(times[k]) + 0.025
    return last_active if last_active is not None else max(0.0, t_est)


def align_utterance_to_window(canon_slice, utt_words):
    """Align a single breath-bounded utterance of Whisper words to a slice of canonical words."""
    n = len(canon_slice)
    m = len(utt_words)
    if n == 0 or m == 0:
        return None

    dp = [[-1e9] * (m + 1) for _ in range(n + 1)]
    bt = [[None] * (m + 1) for _ in range(n + 1)]
    dp[0][0] = 0.0
    for i in range(1, n + 1):
        dp[i][0] = dp[i - 1][0] - 0.85
        bt[i][0] = "skip_c"
    for j in range(1, m + 1):
        dp[0][j] = dp[0][j - 1] - 0.55
        bt[0][j] = "skip_w"

    for i in range(1, n + 1):
        cw = canon_slice[i - 1]["imlaei"]
        for j in range(1, m + 1):
            sim = word_sim(cw, utt_words[j - 1]["word"])
            match_score = dp[i - 1][j - 1] + (sim * 2.4 - 0.45)
            skip_c = dp[i - 1][j] - 0.85
            skip_w = dp[i][j - 1] - 0.55
            best = max(match_score, skip_c, skip_w)
            dp[i][j] = best
            if best == match_score:
                bt[i][j] = "match"
            elif best == skip_c:
                bt[i][j] = "skip_c"
            else:
                bt[i][j] = "skip_w"

    # Best stopping position in canon_slice after consuming all m whisper words
    best_i = 0
    best_score = -1e9
    for i in range(1, n + 1):
        if dp[i][m] > best_score:
            best_score = dp[i][m]
            best_i = i

    if best_i == 0:
        return None

    mapping = [None] * best_i
    i, j = best_i, m
    matched_count = 0
    sim_sum = 0.0
    while i > 0 or j > 0:
        move = bt[i][j]
        if move == "match":
            w = utt_words[j - 1]
            sim = word_sim(canon_slice[i - 1]["imlaei"], w["word"])
            mapping[i - 1] = {
                "start": w["start"],
                "end": w["end"],
                "whisper_word": w["word"],
                "sim": round(sim, 3),
            }
            if sim >= 0.45:
                matched_count += 1
            sim_sum += sim
            i -= 1
            j -= 1
        elif move == "skip_c":
            i -= 1
        elif move == "skip_w":
            j -= 1
        else:
            break

    avg_sim = sim_sum / max(1, best_i)
    coverage = matched_count / max(1, m)
    return {
        "consumed": best_i,
        "score": best_score,
        "avg_sim": avg_sim,
        "coverage": coverage,
        "mapping": mapping,
    }


def align_utterances_with_repeats(canon_words, utterances):
    """
    Align chronological breath-bounded utterances onto canonical Quran words,
    explicitly detecting when the reciter repeats an earlier phrase/verse.
    Returns chronological spoken segment events: [{ canon_idx, ayah, word_num, ... }].
    """
    events = []
    cursor = 0
    n = len(canon_words)

    for utt_idx, utt in enumerate(utterances):
        if not utt or cursor >= n:
            continue
        m = len(utt)
        win_len = min(n - cursor, max(m + 8, int(m * 1.8)))
        fwd_res = align_utterance_to_window(canon_words[cursor : cursor + win_len], utt)

        # Also test if this utterance is a repeat starting up to 18 words earlier
        best_repeat = None
        if cursor > 0:
            back_min = max(0, cursor - 18)
            for b in range(back_min, cursor):
                # Only consider starting repeat at a phrase that matches first word reasonably
                if word_sim(canon_words[b]["imlaei"], utt[0]["word"]) < 0.55:
                    continue
                rep_len = min(n - b, max(m + 8, int(m * 1.8)))
                rep_res = align_utterance_to_window(canon_words[b : b + rep_len], utt)
                if not rep_res:
                    continue
                if best_repeat is None or rep_res["score"] > best_repeat["res"]["score"]:
                    best_repeat = {"start_idx": b, "res": rep_res}

        use_repeat = False
        if best_repeat is not None:
            rep_res = best_repeat["res"]
            fwd_avg = fwd_res["avg_sim"] if fwd_res else 0.0
            fwd_score = fwd_res["score"] if fwd_res else -1e9
            if rep_res["avg_sim"] >= 0.72 and (rep_res["score"] > fwd_score + 0.4 or (rep_res["avg_sim"] - fwd_avg) >= 0.20):
                use_repeat = True

        if use_repeat:
            start_idx = best_repeat["start_idx"]
            res = best_repeat["res"]
            is_repeat = True
        else:
            start_idx = cursor
            res = fwd_res
            is_repeat = False

        if res is None or res["avg_sim"] < 0.40:
            continue

        # Build chronological spoken events for this utterance, interpolating skipped canonical words
        utt_events = []
        for k in range(res["consumed"]):
            c_idx = start_idx + k
            cw = dict(canon_words[c_idx])
            m_entry = res["mapping"][k]
            if m_entry is not None:
                cw["start"] = m_entry["start"]
                cw["end"] = m_entry["end"]
                cw["sim"] = m_entry["sim"]
                cw["matched_word"] = m_entry["whisper_word"]
            else:
                prev_t = utt[0]["start"]
                for p in range(k - 1, -1, -1):
                    if res["mapping"][p] is not None:
                        prev_t = res["mapping"][p]["end"]
                        break
                next_t = utt[-1]["end"]
                cnt = 1
                for q in range(k + 1, res["consumed"]):
                    if res["mapping"][q] is not None:
                        next_t = res["mapping"][q]["start"]
                        cnt = q - k + 1
                        break
                step_t = max(0.15, (next_t - prev_t) / cnt)
                cw["start"] = round(prev_t, 3)
                cw["end"] = round(prev_t + step_t, 3)
                cw["sim"] = 0.0
                cw["matched_word"] = None
            cw["canon_idx"] = c_idx
            cw["is_repeat"] = is_repeat
            utt_events.append(cw)

        events.extend(utt_events)
        cursor = max(cursor, start_idx + res["consumed"])

    # Enforce monotonic timestamps
    for idx in range(len(events)):
        if idx > 0 and events[idx]["start"] < events[idx - 1]["start"]:
            events[idx]["start"] = events[idx - 1]["end"]
        if events[idx]["end"] <= events[idx]["start"]:
            events[idx]["end"] = round(events[idx]["start"] + 0.22, 3)

    return events


def build_spoken_runs(events):
    """Group chronological spoken events into runs (splitting whenever ayah changes or reciter repeats)."""
    if not events:
        return []
    runs = []
    cur = []
    prev_canon = -1
    prev_ayah = None
    for ev in events:
        if cur and (ev["ayah"] != prev_ayah or ev["canon_idx"] <= prev_canon):
            runs.append(cur)
            cur = []
        cur.append(ev)
        prev_canon = ev["canon_idx"]
        prev_ayah = ev["ayah"]
    if cur:
        runs.append(cur)
    return runs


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

    pcm, sr, times, rms, wav_dur = load_wav_pcm_and_rms(wav_path)
    noise_floor = float(np.percentile(rms, 10)) if len(rms) else 0.01
    speech_thresh = max(0.032, noise_floor * 2.4, (float(np.percentile(rms, 65)) if len(rms) else 0.1) * 0.22)

    silences = find_silences(times, rms, wav_dur, min_silence_sec=0.22)
    scan_end = min(wav_dur, max_sec + 20.0)
    print(f"[Al Shalabi Aligner] Loading faster-whisper large-v3-turbo-ct2 (scanning 0 -> {scan_end:.1f}s)...", file=sys.stderr, flush=True)
    model = WhisperModel(MODEL_PATH, device="cpu", compute_type="int8")

    # Fast single-pass transcription over [0, scan_end] with zero context priming
    raw_words = transcribe_region(model, pcm, sr, 0.0, scan_end)

    # Uncover any repeats collapsed or stretched > 3.1s inside a single word
    expanded_words = []
    for w in raw_words:
        dur = w["end"] - w["start"]
        if dur > 3.1:
            a = max(0.0, w["start"] - 0.15)
            b = min(scan_end, w["end"] + 0.15)
            internal_sils = [s for s in silences if (s[1] - s[0]) >= 0.30 and s[0] > a + 1.5 and s[1] < b - 2.0]
            sub_spans = []
            cur_s = a
            for s0, s1 in internal_sils:
                if s0 - cur_s >= 1.8 and (b - s1) >= 2.2:
                    sub_spans.append((cur_s, s0 + 0.04))
                    cur_s = max(cur_s, s1 - 0.04)
            sub_spans.append((cur_s, b))

            sub_res = []
            for sa, sb in sub_spans:
                print(f"[Al Shalabi Aligner] Uncovering span {sa:.2f}s -> {sb:.2f}s (dur={dur:.2f}s)...", file=sys.stderr, flush=True)
                sub_res.extend(transcribe_region(model, pcm, sr, sa, sb))
            expanded_words.extend(sub_res if len(sub_res) >= 1 else [w])
        else:
            expanded_words.append(w)

    # Split chronological words into breath-bounded utterances whenever an RMS silence or gap >= 0.20s separates them
    utterances = []
    if expanded_words:
        cur_utt = [expanded_words[0]]
        for w in expanded_words[1:]:
            prev_end = cur_utt[-1]["end"]
            gap = w["start"] - prev_end
            has_silence = any((s[0] >= prev_end - 0.08 and s[1] <= w["start"] + 0.08) for s in silences)
            if gap >= 0.20 or has_silence:
                utterances.append(cur_utt)
                cur_utt = [w]
            else:
                cur_utt.append(w)
        if cur_utt:
            utterances.append(cur_utt)

    if not utterances:
        raise RuntimeError("faster-whisper produced 0 utterances from the audio slice!")

    events = align_utterances_with_repeats(canon_words, utterances)
    if not events:
        raise RuntimeError("Alignment produced 0 word events!")

    # Trim any leading silence before first spoken word
    raw_first_start = refine_vocal_onset(events[0]["start"], times, rms, speech_thresh, max_shift=0.20)
    trim_start_sec = max(0.0, round(raw_first_start - 0.05, 3))

    for ev in events:
        ev["rel_start"] = max(0.0, round(ev["start"] - trim_start_sec, 3))
        ev["rel_end"] = max(ev["rel_start"] + 0.15, round(ev["end"] - trim_start_sec, 3))

    # Build suffixMinCanonIdx so we NEVER split mid-repeat when choosing a word-level batch cut
    n_ev = len(events)
    suffix_min_canon = [0] * n_ev
    suffix_min_canon[-1] = events[-1]["canon_idx"]
    for k in range(n_ev - 2, -1, -1):
        suffix_min_canon[k] = min(events[k]["canon_idx"], suffix_min_canon[k + 1])

    def find_silence_valley(t_from: float, t_to: float) -> float:
        idx = np.where((times >= t_from) & (times <= t_to))[0]
        if len(idx) == 0:
            return (t_from + t_to) / 2.0
        return float(times[idx[int(np.argmin(rms[idx]))]])

    ayah_end_candidates = []
    word_candidates = []
    for idx, ev in enumerate(events):
        # Never split mid-repeat (all subsequent events must be strictly > ev.canon_idx)
        if idx < n_ev - 1 and suffix_min_canon[idx + 1] <= ev["canon_idx"]:
            continue

        is_ayah_end = (idx == n_ev - 1) or (events[idx + 1]["ayah"] != ev["ayah"])
        next_abs_start = events[idx + 1]["start"] if idx + 1 < n_ev else wav_dur
        next_start = events[idx + 1]["rel_start"] if idx + 1 < n_ev else wav_dur - trim_start_sec
        pause_gap = max(0.0, next_start - ev["rel_end"])

        vocal_end_abs = refine_vocal_offset(
            ev["end"], times, rms, speech_thresh,
            max_back=0.12,
            max_fwd=max(0.10, min(0.55, next_abs_start - ev["end"] - 0.04)),
        )
        vocal_end_rel = max(ev["rel_end"], round(vocal_end_abs - trim_start_sec, 3))
        valley_abs = find_silence_valley(
            trim_start_sec + vocal_end_rel,
            min(next_abs_start - 0.03, trim_start_sec + vocal_end_rel + 0.50),
        )
        valley_rel = max(vocal_end_rel, round(valley_abs - trim_start_sec, 3))
        dur = min(next_start - 0.03, valley_rel + 0.04) if next_start > vocal_end_rel + 0.10 else vocal_end_rel + 0.08

        if min_sec <= dur <= max_sec:
            cand = (idx, dur, pause_gap, is_ayah_end)
            word_candidates.append(cand)
            if is_ayah_end:
                ayah_end_candidates.append(cand)

    if ayah_end_candidates:
        chosen_idx, total_dur, pause_gap, _ = min(ayah_end_candidates, key=lambda c: abs(c[1] - 67.0))
    elif word_candidates:
        pauses = [c for c in word_candidates if c[2] >= 0.18]
        pool = pauses if pauses else word_candidates
        chosen_idx, total_dur, pause_gap, _ = min(pool, key=lambda c: abs(c[1] - 67.0))
    else:
        under = [
            (idx, ev["rel_end"] + 0.15, 0.15)
            for idx, ev in enumerate(events)
            if (idx == n_ev - 1 or suffix_min_canon[idx + 1] > ev["canon_idx"]) and (ev["rel_end"] + 0.15 <= max_sec)
        ]
        if not under:
            raise RuntimeError("Could not find any valid batch cut <= max_sec")
        chosen_idx, total_dur, pause_gap = under[-1]

    total_dur = round(min(max_sec, max(min_sec if (word_candidates or ayah_end_candidates) else total_dur, total_dur)), 3)
    selected_events = events[: chosen_idx + 1]

    if chosen_idx + 1 < n_ev:
        next_ev = events[chosen_idx + 1]
        next_ayah = next_ev["ayah"]
        next_word = next_ev["word_num"]
        cut_abs = trim_start_sec + total_dur
        next_onset_abs = refine_vocal_onset(next_ev["start"], times, rms, speech_thresh, max_shift=0.18)
        valley_abs = find_silence_valley(max(0.0, cut_abs - 0.10), max(cut_abs, next_onset_abs))
        next_audio_offset_sec = round(slice_start_sec + max(cut_abs - 0.04, min(valley_abs, next_onset_abs - 0.04)), 3)
    else:
        last_ev = selected_events[-1]
        next_ayah = last_ev["ayah"] + 1
        next_word = 1
        next_audio_offset_sec = round(slice_start_sec + trim_start_sec + total_dur, 3)

    # Group selected events into chronological spoken runs (preserving repeats!)
    runs = build_spoken_runs(selected_events)

    # Chunk each run with the exact previous-workflow 3-word grouping (and break at silence pauses >= 0.22s!)
    phrase_groups = []
    for run in runs:
        # First split run at any internal silence pause >= 0.22s so cards disappear during breaths
        sub_runs = []
        cur_sub = []
        for idx, ev in enumerate(run):
            cur_sub.append(ev)
            if idx + 1 < len(run):
                gap = run[idx + 1]["rel_start"] - ev["rel_end"]
                if gap >= 0.22:
                    sub_runs.append(cur_sub)
                    cur_sub = []
        if cur_sub:
            sub_runs.append(cur_sub)

        for sub in sub_runs:
            i = 0
            while i < len(sub):
                take = 3
                rem = len(sub) - i
                if rem == 4:
                    take = 2
                elif rem <= 3:
                    take = rem
                phrase_groups.append(sub[i : i + take])
                i += take

    # Compute exact vocal-onset / vocal-offset intervals so subtitles appear when speaking & disappear on pause
    phrase_cards = []
    for idx, grp in enumerate(phrase_groups):
        raw_s = refine_vocal_onset(grp[0]["start"], times, rms, speech_thresh, max_shift=0.04) - trim_start_sec
        raw_e = refine_vocal_offset(grp[-1]["end"], times, rms, speech_thresh, max_back=0.08, max_fwd=0.04) - trim_start_sec
        c_start = max(0.0, round(raw_s, 3))
        c_end = max(c_start + 0.30, round(raw_e, 3))

        # Never merge across a real silence pause; only clamp if cards overlap
        if idx > 0 and c_start < phrase_cards[-1]["end"]:
            mid = round((phrase_cards[-1]["end"] + c_start) / 2.0, 3)
            phrase_cards[-1]["end"] = max(phrase_cards[-1]["start"] + 0.25, mid)
            c_start = mid

        c_end = min(total_dur - 0.03, c_end)
        phrase_cards.append({
            "id": f"chunk_{idx + 1}",
            "surah": spec["surah"],
            "ayah": grp[0]["ayah"],
            "is_repeat": any(g.get("is_repeat") for g in grp),
            "arabic": " ".join(x["uthmani"] for x in grp),
            "english": re.sub(r"\s+", " ", " ".join(x.get("english", "") for x in grp)).strip(),
            "start": c_start,
            "end": max(c_start + 0.25, c_end),
        })

    avg_sim = sum(ev["sim"] for ev in selected_events) / max(1, len(selected_events))
    last_ev = selected_events[-1]
    is_full_ayah_end = (chosen_idx + 1 >= n_ev) or (events[chosen_idx + 1]["ayah"] != last_ev["ayah"])

    out = {
        "slice_start_sec": slice_start_sec,
        "trim_start_sec": trim_start_sec,
        "abs_start_sec": round(slice_start_sec + trim_start_sec, 3),
        "abs_end_sec": round(slice_start_sec + trim_start_sec + total_dur, 3),
        "total_duration": total_dur,
        "start_ayah": selected_events[0]["ayah"],
        "start_word": selected_events[0]["word_num"],
        "end_ayah": last_ev["ayah"],
        "end_word": None if is_full_ayah_end else last_ev["word_num"],
        "next_ayah": next_ayah,
        "next_word": next_word,
        "next_audio_offset_sec": next_audio_offset_sec,
        "avg_word_similarity": round(avg_sim, 3),
        "repeat_runs_count": sum(1 for r in runs if any(ev.get("is_repeat") for ev in r)),
        "chunks": phrase_cards,
        "aligned_words": [
            {
                "ayah": ev["ayah"],
                "word_num": ev["word_num"],
                "uthmani": ev["uthmani"],
                "matched": ev["matched_word"],
                "sim": ev["sim"],
                "is_repeat": ev.get("is_repeat", False),
                "rel_start": ev["rel_start"],
                "rel_end": ev["rel_end"],
            }
            for ev in selected_events
        ],
    }

    with open(args.output, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=2)

    print(
        f"[Al Shalabi Aligner] Aligned {len(selected_events)} spoken word events "
        f"({out['start_ayah']}:{out['start_word']} -> {out['end_ayah']}:{out['end_word'] or 'end'}), "
        f"repeats={out['repeat_runs_count']}, duration={total_dur:.2f}s, avg_sim={avg_sim:.3f}, cards={len(phrase_cards)}",
        file=sys.stderr,
    )


if __name__ == "__main__":
    main()
