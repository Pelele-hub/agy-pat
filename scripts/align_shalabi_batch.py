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

# Multi-word YouTube/outro phrases Whisper commonly hallucinates during sustained Tajweed Madds
BOILERPLATE_SEQUENCES = (
    ("اشتركوا", "في", "القناه"),
    ("اشترك", "في", "القناه"),
    ("اشتركوا", "بالقناه"),
    ("اشترك", "بالقناه"),
    ("لا", "تنسوا", "الاشتراك"),
    ("تنسوا", "الاشتراك", "في", "القناه"),
    ("فعلوا", "الجرس"),
    ("تفعيل", "الجرس"),
    ("شكرا", "علي", "المشاهده"),
    ("شكرا", "للمشاهده"),
    ("شكرا", "لكم"),
)
BOILERPLATE_SOLO_TOKENS = {
    "اشتركوا",
    "القناه",
    "بالقناه",
    "للقناه",
    "للمشاهده",
    "المشاهده",
    "سبسكرايب",
    "لايك",
    "الاشتراك",
}


def strip_boilerplate_tokens(words, canon_window=None):
    """Remove known non-Quranic YouTube Whisper hallucinations unless they match the local canonical window."""
    if not words:
        return words
    canon_norms = {norm_ar(c.get("imlaei") or c.get("uthmani") or "") for c in (canon_window or [])}
    norms = [norm_ar(w["word"]) for w in words]
    drop = [False] * len(words)

    for seq in BOILERPLATE_SEQUENCES:
        k = len(seq)
        for idx in range(len(norms) - k + 1):
            if tuple(norms[idx : idx + k]) == seq:
                # Only strip if none of the matched tokens look like an exact/near-exact canonical word
                if not any(any(word_sim(norms[idx + t], cn) >= 0.88 for cn in canon_norms if cn) for t in range(k)):
                    for t in range(k):
                        drop[idx + t] = True

    for idx, nw in enumerate(norms):
        if nw in BOILERPLATE_SOLO_TOKENS:
            if not any(word_sim(nw, cn) >= 0.88 for cn in canon_norms if cn):
                drop[idx] = True

    return [w for idx, w in enumerate(words) if not drop[idx]]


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


def load_wav_pcm_and_rms(wav_path: str, step_ms: float = 10.0, win_ms: float = 25.0):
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


def analyze_reciter_rhythm(times: np.ndarray, rms_raw: np.ndarray, total_dur: float, scan_end: float):
    """
    Build an acoustic profile of the reciter's envelope:
    - rms_fine (50ms smooth): crisp vocal onset/offset snapping
    - rms_breath (90ms smooth): true breath/pause valley detection
    - silences: breath pauses >= 0.18s
    - breath_phrases: contiguous speech bursts between breath pauses
    """
    if len(times) == 0:
        return {
            "rms_fine": rms_raw,
            "rms_breath": rms_raw,
            "noise_floor": 0.02,
            "pause_thresh": 0.05,
            "vocal_thresh": 0.045,
            "silences": [],
            "breath_phrases": [(0.0, scan_end)],
        }

    k_fine = np.ones(5) / 5.0
    k_breath = np.ones(9) / 9.0
    rms_fine = np.convolve(rms_raw, k_fine, mode="same")
    rms_breath = np.convolve(rms_raw, k_breath, mode="same")

    # Use p1.5 rather than p10 so mosque reverb tails don't inflate noise floor
    noise_floor = float(np.percentile(rms_breath, 1.5))
    speech_mid = float(np.percentile(rms_breath, 55))
    pause_thresh = max(0.032, min(speech_mid * 0.42, noise_floor * 2.25))
    vocal_thresh = max(0.028, min(speech_mid * 0.36, noise_floor * 1.95))

    is_silent = rms_breath < pause_thresh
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
            if t - sil_start >= 0.23:
                silences.append((round(sil_start, 3), round(t, 3)))
    if in_sil and (total_dur - sil_start >= 0.23):
        silences.append((round(sil_start, 3), round(total_dur, 3)))

    # Partition [0, scan_end] into breath-bounded speech bursts separated by silences
    raw_bursts = []
    cur = 0.0
    for s0, s1 in silences:
        if s0 >= scan_end:
            break
        end_b = min(s0, scan_end)
        if end_b - cur >= 0.20:
            raw_bursts.append((round(cur, 3), round(end_b, 3)))
        cur = max(cur, min(s1, scan_end))
    if scan_end - cur >= 0.20:
        raw_bursts.append((round(cur, 3), round(scan_end, 3)))

    # Merge tiny consonant/glottal micro-blips (<= 0.35s) when separated by a short (< 0.32s) dip
    breath_phrases = []
    for b0, b1 in raw_bursts:
        if breath_phrases:
            p0, p1 = breath_phrases[-1]
            gap = b0 - p1
            if gap < 0.22 or ((b1 - b0 <= 0.35 or p1 - p0 <= 0.35) and gap < 0.32):
                breath_phrases[-1] = (p0, b1)
                continue
        breath_phrases.append((b0, b1))

    if not breath_phrases:
        breath_phrases = [(0.0, scan_end)]

    return {
        "rms_fine": rms_fine,
        "rms_breath": rms_breath,
        "noise_floor": noise_floor,
        "pause_thresh": pause_thresh,
        "vocal_thresh": vocal_thresh,
        "silences": silences,
        "breath_phrases": breath_phrases,
    }


def transcribe_region(model, pcm, sr, t0: float, t1: float, initial_prompt: str = None):
    s0 = max(0, int(t0 * sr))
    s1 = min(len(pcm), int(t1 * sr))
    if s1 - s0 < int(0.22 * sr):
        return []
    kwargs = {
        "language": "ar",
        "beam_size": 5,
        "word_timestamps": True,
        "vad_filter": False,
        "condition_on_previous_text": False,
    }
    if initial_prompt:
        kwargs["initial_prompt"] = initial_prompt
    segs, _ = model.transcribe(pcm[s0:s1], **kwargs)
    words = []
    for seg in segs:
        if not seg.words:
            continue
        for w in seg.words:
            txt = w.word.strip()
            if not txt or len(norm_ar(txt)) == 0:
                continue
            words.append({
                "word": txt,
                "start": round(t0 + float(w.start), 3),
                "end": round(t0 + float(w.end), 3),
            })
    return words


def refine_vocal_onset(
    t_est: float,
    times: np.ndarray,
    rms_fine: np.ndarray,
    vocal_thresh: float,
    max_shift: float = 0.22,
    min_bound: float = 0.0,
    max_fwd: float = 0.14,
) -> float:
    """Snap to exact rising vocal edge of the current burst without crossing min_bound."""
    if len(times) == 0:
        return max(min_bound, t_est)
    est_idx = int(np.searchsorted(times, t_est))
    est_idx = min(max(0, est_idx), len(times) - 1)
    lo_t = max(min_bound, t_est - max_shift)
    hi_t = t_est + max_fwd

    if rms_fine[est_idx] >= vocal_thresh:
        # Walk backward while voice stays active (allow 1-frame micro-dip)
        k = est_idx
        while k > 0 and times[k - 1] >= lo_t:
            if rms_fine[k - 1] >= vocal_thresh:
                k -= 1
            elif k > 1 and times[k - 2] >= lo_t and rms_fine[k - 2] >= vocal_thresh:
                k -= 2
            else:
                break
        return max(min_bound, float(times[k]))

    # Walk forward to first active vocal frame
    hi_idx = int(np.searchsorted(times, hi_t))
    for k in range(est_idx, min(len(times), hi_idx + 1)):
        if rms_fine[k] >= vocal_thresh:
            return max(min_bound, float(times[k]))
    return max(min_bound, t_est)


def refine_vocal_offset(
    t_est: float,
    times: np.ndarray,
    rms_fine: np.ndarray,
    vocal_thresh: float,
    max_back: float = 0.18,
    max_fwd: float = 0.28,
    max_bound: float = None,
) -> float:
    """Snap to exact vocal decay end so subtitle disappears right when speech pauses."""
    if len(times) == 0:
        return max(0.0, t_est)
    est_idx = int(np.searchsorted(times, t_est))
    est_idx = min(max(0, est_idx), len(times) - 1)
    lo_t = max(0.0, t_est - max_back)
    hi_t = t_est + max_fwd
    if max_bound is not None:
        hi_t = min(hi_t, max_bound)

    if rms_fine[est_idx] >= vocal_thresh:
        # Walk forward while voice/Madd decay stays active (allow up to 3-frame micro-dip)
        k = est_idx
        n = len(times)
        while k + 1 < n and times[k + 1] <= hi_t:
            if rms_fine[k + 1] >= vocal_thresh:
                k += 1
            else:
                found = False
                for step in (2, 3):
                    if k + step < n and times[k + step] <= hi_t and rms_fine[k + step] >= vocal_thresh:
                        k += step
                        found = True
                        break
                if not found:
                    break
        res_t = float(times[k]) + 0.03
        return min(max_bound, res_t) if max_bound is not None else res_t

    # Walk backward to last active frame
    lo_idx = int(np.searchsorted(times, lo_t))
    for k in range(est_idx, max(-1, lo_idx - 1), -1):
        if rms_fine[k] >= vocal_thresh:
            res_t = float(times[k]) + 0.03
            return min(max_bound, res_t) if max_bound is not None else res_t
    return min(max_bound, t_est) if max_bound is not None else max(0.0, t_est)


def align_utterance_to_window(canon_slice, utt_words):
    """Align a single utterance of Whisper words to a slice of canonical words."""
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
            # Reject low-similarity tokens (<0.48) so Whisper Madd hallucinations become skip_w instead of consuming upcoming ayahs
            match_score = dp[i - 1][j - 1] + (sim * 2.4 - 0.45 if sim >= 0.48 else -1.85)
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
            i -= 1
            j -= 1
        elif move == "skip_c":
            i -= 1
        elif move == "skip_w":
            j -= 1
        else:
            break

    # Trim trailing unmatched canonical gaps or weak (<0.56) hallucinated tail matches in multi-word phrases
    while mapping and (
        mapping[-1] is None or (len(mapping) >= 2 and mapping[-1]["sim"] < 0.56)
    ):
        mapping.pop()

    if not mapping:
        return None

    best_i = len(mapping)
    matched_count = sum(1 for entry in mapping if entry is not None and entry["sim"] >= 0.48)
    sim_sum = sum(entry["sim"] for entry in mapping if entry is not None)
    avg_sim = sim_sum / max(1, best_i)
    coverage = matched_count / max(1, m)
    # If Whisper split a compound canonical word (e.g. "يا" + "أيها" -> "يَـٰٓأَيُّهَا") at utt[0],
    # include the skipped prefix token's start time so the opening syllable isn't clipped.
    if mapping and mapping[0] is not None and m >= 2:
        first_start = mapping[0]["start"]
        for j_idx in range(m):
            if utt_words[j_idx]["start"] < first_start:
                merged_sim = word_sim(canon_slice[0]["imlaei"], utt_words[j_idx]["word"] + mapping[0]["whisper_word"])
                if merged_sim >= mapping[0]["sim"]:
                    mapping[0]["start"] = utt_words[j_idx]["start"]
                    mapping[0]["sim"] = round(merged_sim, 3)
                    break
    return {
        "consumed": best_i,
        "score": best_score,
        "avg_sim": avg_sim,
        "coverage": coverage,
        "matched_count": matched_count,
        "mapping": mapping,
    }


def match_utterance_at_cursor(canon_words, cursor: int, utt, prev_end_t: float = None, silences=None):
    """Evaluate forward alignment vs repeat-jump alignment (up to 20 words back)."""
    n = len(canon_words)
    if not utt or cursor >= n:
        return None
    m = len(utt)
    win_len = min(n - cursor, max(m + 8, int(m * 1.8)))
    fwd_res = align_utterance_to_window(canon_words[cursor : cursor + win_len], utt)

    best_repeat = None
    utt_dur = utt[-1]["end"] - utt[0]["start"]
    first_dur = utt[0]["end"] - utt[0]["start"]
    has_breath_before = False
    if prev_end_t is not None and silences is not None:
        gap = utt[0]["start"] - prev_end_t
        has_breath_before = (gap >= 0.23) or any(
            (s0 >= prev_end_t - 0.12 and s1 <= utt[0]["start"] + 0.12 and (s1 - s0) >= 0.20)
            for s0, s1 in silences
        )
    # Allow a 1-word repeat/restart (cursor - 1) ONLY after a true >=0.23s breath pause and >=0.65s word duration
    allow_1word_restart = bool(has_breath_before and first_dur >= 0.65)

    if cursor >= 1 and m >= 2 and utt_dur >= 0.70:
        back_min = max(0, cursor - 20)
        back_max = cursor if allow_1word_restart else max(back_min, cursor - 1)
        cur_ayah = canon_words[min(cursor, n - 1)]["ayah"]
        for b in range(back_min, back_max):
            # Cross-ayah repeat requires >= 3 words and strong similarity so trailing Madds never jump ayahs
            if canon_words[b]["ayah"] != cur_ayah and (cursor - b < 3 or m < 3):
                continue
            first_sim = word_sim(canon_words[b]["imlaei"], utt[0]["word"])
            if b == cursor - 1 and (not allow_1word_restart or first_sim < 0.85 or canon_words[b]["ayah"] != cur_ayah):
                continue
            if first_sim < 0.55:
                continue
            rep_len = min(n - b, max(m + 8, int(m * 1.8)))
            rep_res = align_utterance_to_window(canon_words[b : b + rep_len], utt)
            if not rep_res:
                continue
            repeated_words = sum(1 for idx_k in range(rep_res["consumed"]) if (b + idx_k) < cursor and rep_res["mapping"][idx_k] is not None)
            min_rep_words = 1 if (b == cursor - 1 and allow_1word_restart) else 2
            if repeated_words < min_rep_words:
                continue
            if best_repeat is None or rep_res["score"] > best_repeat["res"]["score"]:
                best_repeat = {"start_idx": b, "res": rep_res}

    use_repeat = False
    if best_repeat is not None:
        rep_res = best_repeat["res"]
        fwd_avg = fwd_res["avg_sim"] if fwd_res else 0.0
        fwd_score = fwd_res["score"] if fwd_res else -1e9
        min_rep_sim = 0.78 if m >= 2 else 0.88
        if rep_res["avg_sim"] >= min_rep_sim and (
            rep_res["score"] > fwd_score + 0.55 or (rep_res["avg_sim"] - fwd_avg) >= 0.22
        ):
            use_repeat = True

    if use_repeat:
        return {
            "start_idx": best_repeat["start_idx"],
            "res": best_repeat["res"],
            "is_repeat": True,
        }
    return {
        "start_idx": cursor,
        "res": fwd_res,
        "is_repeat": False,
    }


def split_intra_breath_repeats(canon_words, cursor: int, utt, depth: int = 0, prev_end_t: float = None, silences=None):
    """
    If a single breath phrase contains an internal repeat (e.g. reciter repeats a clause
    without pausing for breath), split utt at the repeat onset so both passes align cleanly.
    """
    if len(utt) < 4 or depth >= 2:
        return [utt]
    match = match_utterance_at_cursor(canon_words, cursor, utt, prev_end_t=prev_end_t, silences=silences)
    res = match["res"] if match else None
    if res and res["matched_count"] >= len(utt) and res["avg_sim"] >= 0.85:
        return [utt]

    # Look for a split index k >= 2 where utt[k:] strongly starts a repeat or forward phrase
    # while utt[:k] aligns cleanly on its own
    best_split = None
    best_combined = (res["score"] if res else -1e9) + 0.55
    for k in range(2, len(utt) - 1):
        m1 = match_utterance_at_cursor(canon_words, cursor, utt[:k], prev_end_t=prev_end_t, silences=silences)
        if not m1 or not m1["res"] or m1["res"]["avg_sim"] < 0.72:
            continue
        next_cur = max(cursor, m1["start_idx"] + m1["res"]["consumed"])
        m2 = match_utterance_at_cursor(canon_words, next_cur, utt[k:])
        if not m2 or not m2["res"] or m2["res"]["avg_sim"] < 0.72:
            continue
        combined = m1["res"]["score"] + m2["res"]["score"]
        if combined > best_combined:
            best_combined = combined
            best_split = k

    if best_split is not None:
        left = [utt[:best_split]]
        m_left = match_utterance_at_cursor(canon_words, cursor, left[0], prev_end_t=prev_end_t, silences=silences)
        next_cur = max(cursor, m_left["start_idx"] + m_left["res"]["consumed"]) if (m_left and m_left["res"]) else cursor
        right = split_intra_breath_repeats(canon_words, next_cur, utt[best_split:], depth + 1)
        return left + right
    return [utt]


def find_uncovered_active_spans(b0: float, b1: float, words, times, rms_fine, vocal_thresh: float):
    """
    Find internal (or >= 2.40s trailing) sub-spans inside [b0, b1] that have active speech
    but zero Whisper words. Short trailing spans (< 2.40s) after a spoken word are normal
    sustained Tajweed Madd tails and should extend the final word rather than trigger probes.
    """
    sorted_w = sorted(words, key=lambda w: w["start"])
    gaps = []
    cur = b0
    for w in sorted_w:
        if w["start"] - cur >= 0.65:
            gaps.append((cur, w["start"], False))
        cur = max(cur, w["end"])
    trailing_dur = b1 - cur
    if (not sorted_w and trailing_dur >= 0.65) or (sorted_w and trailing_dur >= 2.40):
        gaps.append((cur, b1, True))

    active_gaps = []
    for g0, g1, _is_tail in gaps:
        mask = (times >= g0) & (times <= g1)
        if not np.any(mask):
            continue
        active_sec = float(np.sum(rms_fine[mask] >= vocal_thresh)) * 0.01
        if active_sec >= 0.45:
            active_gaps.append((round(g0, 3), round(g1, 3), round(active_sec, 2)))
    return active_gaps


def transcribe_by_breath_phrases(model, pcm, sr, scan_end, canon_words, rhythm):
    """
    Transcribe each acoustic breath phrase [b0, b1] in isolation so Whisper
    can never smear words across breath pauses or skip repeated phrases.
    Any uncovered active speech sub-span (>= 0.65s) or stretched word (> 2.6s)
    is further probed on its local window and merged chronologically.
    """
    times_arr = rhythm["times"]
    rms_fine = rhythm["rms_fine"]
    vocal_thresh = rhythm["vocal_thresh"]
    breath_phrases = rhythm["breath_phrases"]

    utterances = []
    cursor = 0
    n_canon = len(canon_words)

    for b_idx, (b0, b1) in enumerate(breath_phrases):
        if cursor >= n_canon:
            break
        dur_p = b1 - b0
        if dur_p < 0.22:
            continue

        # Protect short leading leftover audio from previous ayah (e.g. P01 < 1.8s) from prompt bias
        use_prompt = not (b_idx == 0 and dur_p < 1.8)
        p_lo = max(0, cursor - 14)
        p_hi = min(n_canon, cursor + 30)
        local_prompt = " ".join(w["imlaei"] for w in canon_words[p_lo:p_hi]) if use_prompt else None

        win_a = max(0.0, b0 - 0.04)
        win_b = min(scan_end, b1 + 0.04)
        p_words = transcribe_region(model, pcm, sr, win_a, win_b, initial_prompt=local_prompt)
        p_words = [
            w for w in p_words
            if (b0 - 0.03) <= 0.5 * (w["start"] + w["end"]) <= (b1 + 0.03)
        ]
        p_words = strip_boilerplate_tokens(p_words, canon_words[p_lo:p_hi])

        active_gaps = find_uncovered_active_spans(b0, b1, p_words, times_arr, rms_fine, vocal_thresh)
        max_word_dur = max((w["end"] - w["start"] for w in p_words), default=0.0)

        if (dur_p >= 0.65 and not p_words) or active_gaps or max_word_dur > 3.4:
            if max_word_dur > 3.4:
                expanded = []
                for w in p_words:
                    wd = w["end"] - w["start"]
                    if wd > 3.4:
                        sub_lo = w["start"] + 0.6
                        sub_hi = w["end"] - 0.6
                        idx_sub = np.where((times_arr >= sub_lo) & (times_arr <= sub_hi))[0]
                        if len(idx_sub) > 0:
                            k_min = idx_sub[int(np.argmin(rms_fine[idx_sub]))]
                            t_split = float(times_arr[k_min])
                            w1 = transcribe_region(
                                model, pcm, sr, max(b0 - 0.04, w["start"] - 0.05), t_split + 0.04, initial_prompt=local_prompt
                            )
                            w2 = transcribe_region(
                                model, pcm, sr, t_split - 0.04, min(b1 + 0.04, w["end"] + 0.05), initial_prompt=local_prompt
                            )
                            sub_comb = [
                                x for x in (w1 + w2)
                                if (b0 - 0.03) <= 0.5 * (x["start"] + x["end"]) <= (b1 + 0.03)
                            ]
                            if len(sub_comb) >= 2:
                                m_orig = match_utterance_at_cursor(canon_words, cursor, [w])
                                m_sub = match_utterance_at_cursor(canon_words, cursor, sub_comb)
                                orig_sim = m_orig["res"]["avg_sim"] if (m_orig and m_orig["res"]) else 0.0
                                sub_sim = m_sub["res"]["avg_sim"] if (m_sub and m_sub["res"]) else 0.0
                                if sub_sim >= orig_sim - 0.05 and sub_sim >= 0.72:
                                    expanded.extend(sub_comb)
                                    continue
                    expanded.append(w)
                p_words = sorted(expanded, key=lambda x: x["start"])
                active_gaps = find_uncovered_active_spans(b0, b1, p_words, times_arr, rms_fine, vocal_thresh)

            for g0, g1, _ in active_gaps:
                ga = max(b0 - 0.04, g0 - 0.08)
                gb = min(b1 + 0.04, g1 + 0.08)
                print(
                    f"[Al Shalabi Aligner]   Probing uncovered span in P{b_idx + 1:02d} [{ga:.2f}s->{gb:.2f}s]...",
                    file=sys.stderr,
                    flush=True,
                )
                sub_rec = transcribe_region(model, pcm, sr, ga, gb, initial_prompt=local_prompt)
                existing_ranges = [(w["start"], w["end"]) for w in p_words]
                cand_words = [
                    sw for sw in sub_rec
                    if (g0 - 0.05) <= 0.5 * (sw["start"] + sw["end"]) <= (g1 + 0.05)
                    and not any(er0 - 0.05 <= 0.5 * (sw["start"] + sw["end"]) <= er1 + 0.05 for er0, er1 in existing_ranges)
                ]
                cand_words = strip_boilerplate_tokens(cand_words, canon_words[p_lo:p_hi])
                if cand_words:
                    # Gate: only accept probed words if they align cleanly to canonical words (reject Madd hallucinations)
                    m_probe = match_utterance_at_cursor(canon_words, cursor, cand_words)
                    if m_probe and m_probe["res"] and m_probe["res"]["avg_sim"] >= 0.78:
                        p_words.extend(cand_words)
                p_words.sort(key=lambda w: w["start"])

        if not p_words:
            continue

        # Clamp all word timestamps strictly within [b0, b1]
        for w in p_words:
            w["start"] = max(b0, round(w["start"], 3))
            w["end"] = min(b1, max(w["start"] + 0.08, round(w["end"], 3)))

        prev_end_t = utterances[-1][-1]["end"] if utterances else None
        sub_utts = split_intra_breath_repeats(
            canon_words, cursor, p_words, prev_end_t=prev_end_t, silences=rhythm["silences"]
        )
        for su_idx, su in enumerate(sub_utts):
            su_prev_end = utterances[-1][-1]["end"] if utterances else None
            m_su = match_utterance_at_cursor(
                canon_words, cursor, su, prev_end_t=su_prev_end, silences=rhythm["silences"]
            )
            if m_su and m_su["res"] and m_su["res"]["avg_sim"] >= 0.40:
                # Drop trailing skipped hallucinated tokens so the real final word extends its Madd tail to b1
                matched_ends = [e["end"] for e in m_su["res"]["mapping"] if e is not None]
                if matched_ends and su[-1]["end"] > max(matched_ends) + 0.05:
                    max_m_end = max(matched_ends)
                    su = [w for w in su if w["end"] <= max_m_end + 0.05]
                cursor = max(cursor, m_su["start_idx"] + m_su["res"]["consumed"])
            if su and su_idx == len(sub_utts) - 1 and 0.08 < (b1 - su[-1]["end"]) < 2.40:
                mask_tail = (times_arr >= su[-1]["end"]) & (times_arr <= b1)
                if np.any(mask_tail) and float(np.mean(rms_fine[mask_tail] >= vocal_thresh)) >= 0.45:
                    su[-1]["end"] = round(b1, 3)
            if su:
                utterances.append(su)

    return utterances


def align_utterances_with_repeats(canon_words, utterances, silences=None):
    """
    Align chronological breath-bounded utterances onto canonical Quran words,
    explicitly detecting when the reciter repeats an earlier phrase/verse.
    """
    events = []
    cursor = 0
    n = len(canon_words)

    for utt in utterances:
        if not utt or cursor >= n:
            continue
        prev_end_t = events[-1]["end"] if events else None
        match = match_utterance_at_cursor(canon_words, cursor, utt, prev_end_t=prev_end_t, silences=silences)
        if not match or not match["res"] or match["res"]["avg_sim"] < 0.40:
            continue

        start_idx = match["start_idx"]
        res = match["res"]
        is_repeat = match["is_repeat"]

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
            cw["is_repeat"] = bool(is_repeat and c_idx < cursor)
            utt_events.append(cw)

        events.extend(utt_events)
        cursor = max(cursor, start_idx + res["consumed"])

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


def has_breath_silence_between(ev_a, ev_b, silences, times=None, rms_breath=None, pause_thresh=None) -> bool:
    """Return True ONLY when a genuine acoustic breath/pause valley separates ev_a and ev_b."""
    t_end = ev_a["end"]
    t_start = ev_b["start"]
    win_lo = max(ev_a["start"] + 0.15, t_end - 0.28)
    win_hi = min(ev_b["end"] - 0.15, t_start + 0.28)
    for s0, s1 in silences:
        ov = min(win_hi, s1) - max(win_lo, s0)
        if ov >= 0.18:
            return True
    # Also catch shorter 0.16-0.22s clause pauses where rms_breath genuinely drops below pause_thresh
    if times is not None and rms_breath is not None and pause_thresh is not None and win_hi > win_lo:
        mask = (times >= win_lo) & (times <= win_hi)
        if np.any(mask):
            silent_sec = float(np.sum(rms_breath[mask] < pause_thresh)) * 0.01
            if silent_sec >= 0.16:
                return True
    return False


def refine_events_with_ctc(events, pcm: np.ndarray, wav_dur: float, rhythm: dict):
    """
    Use 20ms frame-level Arabic CTC forced alignment (wav2vec2-large-xlsr-53-arabic via whisperx)
    over each breath phrase's verified words so sustained Tajweed Madds/Ghunnahs hold until
    the next word's consonant actually begins.
    """
    if not events:
        return events
    import whisperx

    try:
        align_model, align_meta = whisperx.load_align_model(language_code="ar", device="cpu", model_cache_only=True)
    except Exception:
        align_model, align_meta = whisperx.load_align_model(language_code="ar", device="cpu", model_cache_only=False)

    align_dict = align_meta["dictionary"]
    breath_phrases = rhythm["breath_phrases"]
    times_arr = rhythm["times"]
    rms_fine = rhythm["rms_fine"]
    rms_breath = rhythm["rms_breath"]
    vocal_thresh = rhythm["vocal_thresh"]
    pause_thresh = rhythm["pause_thresh"]
    silences = rhythm["silences"]

    def clean_for_ctc(text: str) -> str:
        s = DIACRITICS_RE.sub("", text).replace("ٱ", "ا")
        out = "".join(ch for ch in s if ch in align_dict)
        return (out or norm_ar(s)).replace(" ", "")

    # Map each event to its enclosing breath phrase (b0, b1)
    grouped = {}
    for ev_idx, ev in enumerate(events):
        mid = 0.5 * (ev["start"] + ev["end"])
        best_bi = 0
        best_dist = 1e9
        for b_i, (b0, b1) in enumerate(breath_phrases):
            if b0 <= mid <= b1:
                best_bi = b_i
                best_dist = 0.0
                break
            dist = min(abs(mid - b0), abs(mid - b1))
            if dist < best_dist:
                best_dist = dist
                best_bi = b_i
        grouped.setdefault(best_bi, []).append((ev_idx, ev))

    segments = []
    seg_meta = []
    for b_i in sorted(grouped.keys()):
        b0, b1 = breath_phrases[b_i]
        items = grouped[b_i]
        toks = [clean_for_ctc(ev.get("imlaei") or ev["uthmani"]) for _, ev in items]
        if not all(toks):
            continue
        seg_a = max(0.0, b0 - 0.02)
        seg_b = min(wav_dur, b1 + 0.02)
        segments.append({"start": seg_a, "end": seg_b, "text": " ".join(toks)})
        seg_meta.append((b0, b1, items))

    if not segments:
        return events

    print(
        f"[Al Shalabi Aligner] Refining {len(events)} words across {len(segments)} breath phrases with wav2vec2 Arabic CTC...",
        file=sys.stderr,
        flush=True,
    )
    ctc_res = whisperx.align(segments, align_model, align_meta, pcm, "cpu", return_char_alignments=False)

    for seg_idx, seg in enumerate(ctc_res.get("segments", [])):
        b0, b1, items = seg_meta[seg_idx]
        ctc_words = seg.get("words") or []
        if len(ctc_words) != len(items):
            continue

        # Build candidate CTC intervals and validate against Whisper span to prevent CTC blank-collapse
        cand = []
        valid = True
        for k, (ev_idx, ev) in enumerate(items):
            cw = ctc_words[k]
            cs, ce = cw.get("start"), cw.get("end")
            if cs is None or ce is None or np.isnan(cs) or np.isnan(ce) or ce <= cs:
                valid = False
                break
            new_s = round(max(b0, float(cs)), 3)
            new_e = round(min(b1, max(new_s + 0.08, float(ce))), 3)
            cand.append((ev_idx, new_s, new_e, ev["end"] - ev["start"]))
        if not valid or not cand:
            continue

        orig_span = max(0.2, items[-1][1]["end"] - items[0][1]["start"])
        ctc_span = max(0.0, cand[-1][2] - cand[0][1])
        orig_tail_gap = b1 - items[-1][1]["end"]
        ctc_tail_gap = b1 - cand[-1][2]
        # Reject CTC for this breath phrase if CTC collapsed words into blanks at the start/end
        if ctc_span < orig_span * 0.68 or (ctc_tail_gap > 1.5 and orig_tail_gap < 0.8):
            print(
                f"[Al Shalabi Aligner]   Skipping collapsed CTC on [{b0:.2f}s->{b1:.2f}s] "
                f"(ctc_span={ctc_span:.2f}s vs orig={orig_span:.2f}s)",
                file=sys.stderr,
                flush=True,
            )
            continue

        for ev_idx, new_s, new_e, _ in cand:
            events[ev_idx]["start"] = new_s
            events[ev_idx]["end"] = new_e

        # If final word of breath phrase still has active Madd energy up to b1, preserve full tail to b1
        last_idx = items[-1][0]
        tail_s = events[last_idx]["end"]
        if 0.05 < (b1 - tail_s) < 2.20:
            mask_tail = (times_arr >= tail_s) & (times_arr <= b1)
            if np.any(mask_tail) and float(np.mean(rms_fine[mask_tail] >= vocal_thresh)) >= 0.45:
                events[last_idx]["end"] = round(b1, 3)

    # Enforce monotonic timestamps and extend active Madd gaps between adjacent intra-breath words
    for idx in range(len(events)):
        if idx > 0:
            prev_ev = events[idx - 1]
            cur_ev = events[idx]
            if cur_ev["start"] < prev_ev["end"]:
                cur_ev["start"] = prev_ev["end"]
            elif (cur_ev["start"] - prev_ev["end"]) > 0.06 and not has_breath_silence_between(
                prev_ev, cur_ev, silences, times_arr, rms_breath, pause_thresh
            ):
                # Non-silent gap inside a continuous breath is a held Madd on prev_ev
                prev_ev["end"] = cur_ev["start"]
        if events[idx]["end"] <= events[idx]["start"]:
            events[idx]["end"] = round(events[idx]["start"] + 0.15, 3)

    return events


def local_rms_valley(t_a: float, t_b: float, times: np.ndarray, rms: np.ndarray) -> float:
    lo = min(t_a, t_b) - 0.06
    hi = max(t_a, t_b) + 0.06
    idx = np.where((times >= lo) & (times <= hi))[0]
    if len(idx) == 0:
        return (t_a + t_b) / 2.0
    k = idx[int(np.argmin(rms[idx]))]
    return float(rms[k])


def partition_breath_subrun(sub, times: np.ndarray, rms_fine: np.ndarray):
    """
    Follow the reciter's breath rhythm:
    - If a breath-bounded phrase is <= 4 words and <= 6.2s, keep it unified as one card.
    - For longer single-breath phrases, split into readable 2-4 word cards at the
      natural RMS rhythmic valleys between words.
    """
    n = len(sub)
    if n == 0:
        return []
    dur = sub[-1]["rel_end"] - sub[0]["rel_start"]
    if n <= 4 and dur <= 6.2:
        return [sub]

    # Dynamic programming to choose clean 2..4 word groups preferring 2-3 words & low RMS valleys
    dp = [1e9] * (n + 1)
    bt = [0] * (n + 1)
    dp[0] = 0.0

    for i in range(1, n + 1):
        for k in (2, 3, 4):
            j = i - k
            if j < 0:
                continue
            seg_dur = sub[i - 1]["rel_end"] - sub[j]["rel_start"]
            # Prefer balanced 2-3 word rhythmic groups; avoid ultra-short < 1.2s cards or overly long > 5.8s cards
            size_pen = 0.0 if k == 3 else (0.15 if k == 2 else 0.45)
            if seg_dur < 1.25:
                size_pen += (1.25 - seg_dur) * 1.4
            if seg_dur > 5.8:
                size_pen += (seg_dur - 5.8) * 0.65
            # Reward splitting at an acoustic rhythmic valley (low RMS between sub[i-1] and sub[i])
            valley_pen = 0.0
            if i < n:
                v_rms = local_rms_valley(sub[i - 1]["end"], sub[i]["start"], times, rms_fine)
                valley_pen = v_rms * 2.5
            cost = dp[j] + size_pen + valley_pen
            if cost < dp[i]:
                dp[i] = cost
                bt[i] = j

    # Fallback if n == 1 or odd DP edge
    if dp[n] >= 1e8:
        groups = []
        idx = 0
        while idx < n:
            rem = n - idx
            take = 2 if rem == 4 else min(3, rem)
            groups.append(sub[idx : idx + take])
            idx += take
        return groups

    groups = []
    cur = n
    while cur > 0:
        prev = bt[cur]
        groups.append(sub[prev:cur])
        cur = prev
    groups.reverse()
    return groups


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

    pcm, sr, times, rms_raw, wav_dur = load_wav_pcm_and_rms(wav_path)
    scan_end = min(wav_dur, max_sec + 20.0)
    rhythm = analyze_reciter_rhythm(times, rms_raw, wav_dur, scan_end)
    rhythm["times"] = times

    rms_fine = rhythm["rms_fine"]
    rms_breath = rhythm["rms_breath"]
    pause_thresh = rhythm["pause_thresh"]
    vocal_thresh = rhythm["vocal_thresh"]
    silences = rhythm["silences"]

    print(
        f"[Al Shalabi Aligner] Envelope analyzed: {len(rhythm['breath_phrases'])} breath phrases, "
        f"{len(silences)} breath pauses (floor={rhythm['noise_floor']:.4f}, vocal_th={vocal_thresh:.4f})",
        file=sys.stderr,
        flush=True,
    )
    print(
        f"[Al Shalabi Aligner] Loading faster-whisper large-v3-turbo-ct2 (transcribing {len(rhythm['breath_phrases'])} breath phrases up to {scan_end:.1f}s)...",
        file=sys.stderr,
        flush=True,
    )
    model = WhisperModel(MODEL_PATH, device="cpu", compute_type="int8")

    # Breath-phrase-first transcription: zero cross-breath word smearing, exact Madd tails
    utterances = transcribe_by_breath_phrases(model, pcm, sr, scan_end, canon_words, rhythm)
    if not utterances:
        raise RuntimeError("faster-whisper produced 0 utterances from the audio slice!")

    events = align_utterances_with_repeats(canon_words, utterances, silences=silences)
    if not events:
        raise RuntimeError("Alignment produced 0 word events!")

    # 20ms frame-level Arabic CTC alignment over the verified words
    events = refine_events_with_ctc(events, pcm, wav_dur, rhythm)

    # Trim any leading silence before first spoken word
    raw_first_start = refine_vocal_onset(events[0]["start"], times, rms_fine, vocal_thresh, max_shift=1.60)
    trim_start_sec = max(0.0, round(raw_first_start - 0.05, 3))

    for ev in events:
        ev["rel_start"] = max(0.0, round(ev["start"] - trim_start_sec, 3))
        ev["rel_end"] = max(ev["rel_start"] + 0.15, round(ev["end"] - trim_start_sec, 3))

    # Build suffixMinCanonIdx so we NEVER split mid-repeat when choosing a batch cut
    n_ev = len(events)
    suffix_min_canon = [0] * n_ev
    suffix_min_canon[-1] = events[-1]["canon_idx"]
    for k in range(n_ev - 2, -1, -1):
        suffix_min_canon[k] = min(events[k]["canon_idx"], suffix_min_canon[k + 1])

    def find_silence_valley(t_from: float, t_to: float) -> float:
        idx = np.where((times >= t_from) & (times <= t_to))[0]
        if len(idx) == 0:
            return (t_from + t_to) / 2.0
        return float(times[idx[int(np.argmin(rms_fine[idx]))]])

    ayah_end_candidates = []
    word_candidates = []
    for idx, ev in enumerate(events):
        if idx < n_ev - 1 and suffix_min_canon[idx + 1] <= ev["canon_idx"]:
            continue

        is_ayah_end = (idx == n_ev - 1) or (events[idx + 1]["ayah"] != ev["ayah"])
        next_abs_start = events[idx + 1]["start"] if idx + 1 < n_ev else wav_dur
        next_start = events[idx + 1]["rel_start"] if idx + 1 < n_ev else wav_dur - trim_start_sec
        pause_gap = max(0.0, next_start - ev["rel_end"])

        vocal_end_abs = refine_vocal_offset(
            ev["end"],
            times,
            rms_fine,
            vocal_thresh,
            max_back=0.14,
            max_fwd=max(0.10, min(0.55, next_abs_start - ev["end"] - 0.04)),
            max_bound=next_abs_start - 0.02,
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
        next_onset_abs = refine_vocal_onset(next_ev["start"], times, rms_fine, vocal_thresh, max_shift=0.22)
        valley_abs = find_silence_valley(max(0.0, cut_abs - 0.10), max(cut_abs, next_onset_abs))
        next_audio_offset_sec = round(slice_start_sec + max(cut_abs - 0.04, min(valley_abs, next_onset_abs - 0.04)), 3)
    else:
        last_ev = selected_events[-1]
        next_ayah = last_ev["ayah"] + 1
        next_word = 1
        next_audio_offset_sec = round(slice_start_sec + trim_start_sec + total_dur, 3)

    # Group selected events into chronological spoken runs (preserving repeats!)
    runs = build_spoken_runs(selected_events)

    # Split runs at true breath pauses so cards breathe with the reciter
    phrase_groups = []
    for run in runs:
        sub_runs = []
        cur_sub = []
        for idx, ev in enumerate(run):
            cur_sub.append(ev)
            if idx + 1 < len(run):
                nxt = run[idx + 1]
                if has_breath_silence_between(ev, nxt, silences, times, rms_breath, pause_thresh):
                    sub_runs.append(cur_sub)
                    cur_sub = []
        if cur_sub:
            sub_runs.append(cur_sub)

        for sub in sub_runs:
            phrase_groups.extend(partition_breath_subrun(sub, times, rms_fine))

    # Compute exact vocal-onset / vocal-offset intervals following breath pauses & legato handoffs
    phrase_cards = []
    n_cards = len(phrase_groups)
    for idx, grp in enumerate(phrase_groups):
        prev_grp = phrase_groups[idx - 1] if idx > 0 else None
        next_grp = phrase_groups[idx + 1] if idx + 1 < n_cards else None

        pause_before = True if prev_grp is None else has_breath_silence_between(
            prev_grp[-1], grp[0], silences, times, rms_breath, pause_thresh
        )
        pause_after = True if next_grp is None else has_breath_silence_between(
            grp[-1], next_grp[0], silences, times, rms_breath, pause_thresh
        )

        min_bound_abs = trim_start_sec
        if prev_grp is not None:
            min_bound_abs = (trim_start_sec + phrase_cards[-1]["end"]) + (0.02 if pause_before else 0.0)

        max_bound_abs = trim_start_sec + total_dur - 0.03
        if next_grp is not None:
            max_bound_abs = min(max_bound_abs, next_grp[0]["start"] - (0.02 if pause_after else 0.0))

        if pause_before:
            raw_s_abs = refine_vocal_onset(
                grp[0]["start"], times, rms_fine, vocal_thresh, max_shift=1.40, min_bound=min_bound_abs
            )
        else:
            raw_s_abs = max(min_bound_abs, grp[0]["start"])

        if pause_after:
            raw_e_abs = refine_vocal_offset(
                grp[-1]["end"],
                times,
                rms_fine,
                vocal_thresh,
                max_back=0.16,
                max_fwd=0.26,
                max_bound=max_bound_abs,
            )
        else:
            # Seamless legato handoff pinned around the 20ms CTC word boundary
            ctc_mid = 0.5 * (grp[-1]["end"] + next_grp[0]["start"])
            h_lo = max(raw_s_abs + 0.25, ctc_mid - 0.07)
            h_hi = max(h_lo + 0.01, min(max_bound_abs + 0.07, next_grp[0]["end"] - 0.12, ctc_mid + 0.07))
            handoff_abs = find_silence_valley(h_lo, h_hi)
            raw_e_abs = max(raw_s_abs + 0.25, handoff_abs)

        c_start = max(0.0, round(raw_s_abs - trim_start_sec, 3))
        c_end = max(c_start + 0.28, round(raw_e_abs - trim_start_sec, 3))

        if idx > 0 and (not pause_before or (c_start - phrase_cards[-1]["end"]) < 0.12):
            # Seamless handoff inside continuous speech or across sub-120ms micro-dips (avoid 20ms flicker)
            if c_start >= phrase_cards[-1]["end"]:
                handoff = round(0.5 * (phrase_cards[-1]["end"] + c_start), 3)
            else:
                handoff = round(max(phrase_cards[-1]["start"] + 0.25, min(c_end - 0.25, c_start)), 3)
            phrase_cards[-1]["end"] = handoff
            phrase_cards[-1]["has_pause_after"] = False
            pause_before = False
            c_start = handoff

        c_end = min(total_dur - 0.03, c_end)
        phrase_cards.append({
            "id": f"chunk_{idx + 1}",
            "surah": spec["surah"],
            "ayah": grp[0]["ayah"],
            "is_repeat": any(g.get("is_repeat") for g in grp),
            "has_pause_before": pause_before,
            "has_pause_after": pause_after,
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
        "breath_phrases_count": len(rhythm["breath_phrases"]),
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
