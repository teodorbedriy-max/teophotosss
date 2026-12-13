# RAW Studio

Browser page that turns RAW files into JPEG on the user's own computer (nothing is uploaded).

- Fast path: newer Sony cameras (A7 IV, ZV-E10 II, etc.) embed a full-resolution JPEG inside the ARW.
  The page copies it out byte-for-byte and adds EXIF (camera, lens, date, exposure, orientation).
- Fallback: when the embedded JPEG is smaller than 2500 px, or the RAW is not TIFF-based (CR3),
  it decodes the RAW with LibRaw (`lib/`, from the `libraw-wasm` 1.6.0 npm package).
- Output goes straight into a folder picked with the File System Access API (Chrome / Edge).
  Files that already exist are skipped, so a stopped run can be resumed.
