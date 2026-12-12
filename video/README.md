# Teo Video Lab

Browser tool for quick, high-quality processing of many short videos at once.
Everything runs locally in the browser (WebCodecs + WebGL); files are never uploaded.

- Drag in many videos, trim (in/out), crop to 9:16 / 4:5 / 1:1 / 16:9
- Colour: exposure, contrast, highlights, shadows, blacks, temperature, tint, vibrance, saturation, sharpness, fade; same look for all clips, presets
- Stabilization: Smooth, Tripod (locked), and Point tracking (lock one clicked point in place, follow smoothly, or keep it centred)
- Export: original resolution and frame rate, H.264 or HEVC at high bitrate, original audio copied; "Export all" writes every clip into a folder (Chrome) or downloads them (Safari)

Best in Google Chrome on Mac. Must be served over http(s) (GitHub Pages), not opened as a local file.

`mediabunny.min.mjs` is [Mediabunny](https://github.com/Vanilagy/mediabunny) 1.66.7 (MPL-2.0), vendored unmodified.
