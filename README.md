# ╔════════════════════════════════════╗
# ║   ⚡ VEXA-MD BOT v1.5.5 ⚡    ║
# ╚════════════════════════════════════╝

## What Was Updated in v1.5.5
- **Smart Link & Query Analysis + Multi-Resolution Quality Selector**:
  - Supports `.dl <link/query>` as well as `.video`, `.song`, `.tiktok`, `.ig`, `.fb`, `.twitter`, `.pinterest` (plus inline quality flags like `.video 720p <link>` or `.dl <link>`).
  - Analyzes the provided link or search query and presents a stylish quality selection card (`1` Audio Only MP3, `2` 360p SD, `3` 480p MD, `4` 720p HD, `5` 1080p Full HD — reply with number or resolution like `720p` / `audio`).
- **Live Single-Message Edited Download Progress Bar**:
  - Every download sends one status message (`📥 Download Start (1%)`) and edits that exact same message smoothly (`2%`, `3%`, ... up to `100%`) across all download commands without spamming the chat.
- **Katabump Server Deployment Guide included**.
- **Updated Version**: `1.5.2` (`v1.5.5`).


## What Was Updated in v1.5.5
- Added `.yt` and `.ytdl` as YouTube video download aliases, alongside `.ytv` and `.video`.
- Added `.song2` as an alias for the existing YouTube song search and selection flow.
- Added `.mfdl` for MediaFire file downloads.
- Added `.getstatus` to retrieve recently received WhatsApp status updates for a phone number (or the command sender).
- YouTube search results now include each result's duration, estimated audio/video sizes, uploader/channel name, and upload age when available.

## Al-Jin command aliases exposed in the help menu (v1.5.5)
- `.ytv <name/link>`, `.yt <name/link>`, `.ytdl <name/link>` — YouTube video download aliases.
- `.song2 <song name>` — Alias for the existing YouTube song search and selection flow.
- `.mfdl <MediaFire file URL>` — MediaFire file download.
- `.getstatus <number>` — Retrieve available recent status updates for a number (or use the sender number when omitted).
