# Quran Video Studio - Master Architecture Rules & Production Workflow

This document defines the official, strict production rules, timing standards, and workflow instructions for automated Quran video creation.

---

## 1. Master Production Rules & Specifications

### A. Reciter & Master Audio
- **Reciter:** **Sheikh Mahmoud Khalil Al-Husary** (الشيخ محمود خليل الحصري).
- **Reciter ID:** Quran.com Reciter ID `6` (Murattal).
- **Audio Extraction:** High-definition continuous recitation (`.wav`), extracted at exact word and ayah boundary timestamps with zero robotic cuts or gaps.

### B. Duration Standard (Strict 60s – 90s Window)
- **Constraint:** Total video length must be **strictly between 60.0 and 90.0 seconds** at maximum:
  $$\mathbf{60.0s \le \text{Total Duration} \le 90.0s}$$
- **Sequential Quran Progression:** The engine queries verses sequentially starting from `currentSurah:nextAyah`, calculating cumulative recitation time until it lands strictly in this 60s–90s window. State is preserved in `jobs/quran_progress_state.json`.

### C. Video Title Naming Standard
- **Format:** Always **`Surah <Name>`** (e.g., `Surah Al-Baqarah`, `Surah Al-Imran`, `Surah Maryam`).
- Sourced dynamically from `assets/quran_surahs.json`.

### D. Visual Engine: Google Flow Images (Fast & Free)
- **Engine:** Google Flow Image Generation via **Nano Banana 2.1** (Vertical 9:16, 1080×1920).
- **Generation Speed:** ~45 to 60 seconds total.
- **Credit Cost:** **0 credits** (Unlimited & Free in Flow).
- **Single-Use Policy:** Every image is generated fresh on-demand for that specific video. Zero reuse of old images. Zero fallback to pre-existing stock scenes.

### E. 8-Second Image Pacing & Count Calculation
- **Rule:** **Every image stays on screen for exactly 8 seconds** before transitioning to the next image:
  $$\text{Image Count} = \left\lceil \frac{\text{Audio Duration}}{8.0} \right\rceil$$
  - *Example 1:* If audio duration is **80.0s** $\rightarrow$ Exactly **10 images** are generated and displayed for 8.0s each.
  - *Example 2:* If audio duration is **71.15s** $\rightarrow$ Exactly **9 images** are generated (`71.15 / 9 = ~7.91s` each, trimmed and timed to 8.0s).
- **Cinematic Motion:** Each image is animated with FFmpeg `zoompan` (cinematic slow camera push-in / slow pan) for dynamic motion that looks like a real slow camera shot.
- **Transitions:** Smooth **dip-to-black** or crossfade transitions (400ms – 500ms) between image changes.

### F. Framing, Overlays & Typography
- **Format:** 1080 × 1920 (Vertical 9:16 Reels/Shorts).
- **Phone Bezel:** Clean phone frame overlay (`assets/overlays/phone_frame_clean.png`) with **ZERO watermarks or logos**.
- **Film Grain & Grading:** Subtle film grain (`noise=alls=6:allf=t+u`) and gentle warm color grading (`eq=contrast=1.05:brightness=-0.01:saturation=0.96`).
- **Typography Cards:** High-resolution Arabic calligraphy and English translation cards placed at the lower third (`Y = 740`). Alpha fade-in (300ms) and fade-out (350ms) matching exact Ayah start/end timestamps.

### G. Zero-Touch Headless Automation
- **Policy:** The user **never touches or clicks anything** in the browser.
- All actions execute autonomously via our background Playwright / CDP bridge into Google Flow (`http://127.0.0.1:9333` and MCP).

### H. Deliverables
Every completed run provides:
1. **▶️ Direct browser playback stream link** (`http://localhost:5056/stream/<filename>.mp4`).
2. **📂 Direct local file link** (`file:///<path>`).
3. **🖼️ Midpoint verification keyframe thumbnails** for each Ayah.

---

## 2. Production Time Comparison Reference

| Parameter | Mode A: Google Flow Videos (Veo 3.1) | Mode B: Google Flow Images (Nano Banana + Zoompan) [OFFICIAL DEFAULT] |
|---|---|---|
| **Pacing** | 8s video clips | **8s per image** |
| **Generation Time** | ~15 to 18 minutes (pacing pauses) | **~45 to 60 seconds** |
| **Composite Render** | ~37 seconds | **~75 seconds** |
| **Total Wall-Clock Time** | ~15 to 20 minutes | **~2.5 to 3 minutes** ⚡ |
| **Credits Spent** | 90–100 credits | **0 credits (FREE)** 💎 |
| **Visual Quality** | High | High (4K Stills + Smooth Zoompan Motion) |
