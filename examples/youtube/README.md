# YouTube examples

| Script | What it does |
| --- | --- |
| `youtube-classic-font.user.js` | Brings back Roboto in place of YouTube's "YouTube Marquee" font. |
| `youtube-download.user.js` | Download button next to Share: save a video, or part of it, as MP4, or audio as M4A. Gets the media as the VISIONOS client. |
| `youtube-sabr.user.js` | The same downloader, but it gets the media through SABR, the web player's own streaming protocol. |
| `youtube-shorts-autoscroll.user.js` | Moves to the next Short when the current one ends instead of replaying it. |
| `youtube-no-shorts.user.js` | Hides Shorts shelves, Shorts videos and the Shorts menu entry, and opens Shorts links as normal videos. |

Install one from this folder with `da write <id> <file>` (for example `da write youtube-download youtube-download.user.js`). The downloaders load files from `lib/youtube/`, and `da write` sends them with the script. Run only one downloader at a time, because both add a Download button.

## Files

| File | What it holds |
| --- | --- |
| `lib/youtube/ui.js` | The button, the dialog and the part picker. Start reading here: its first lines list what the media file must provide. |
| `lib/youtube/visionos.js` | Gets the media through the VISIONOS client. |
| `lib/youtube/sabr.js` | Gets the media through SABR. |
| `lib/youtube/mp4.js` | Joins the downloaded pieces into one MP4, cut to the chosen part. |
| `lib/youtube/style.css` | The look. |

## The difference

**VISIONOS** asks YouTube's player API for the video as the Apple Vision Pro app. That client still gets plain media URLs that need no PO token (a token YouTube uses to check that a request comes from its real player). The script reads each file's index and fetches only the byte ranges for the chosen part, 4 at a time. This works on any video page. It breaks if YouTube starts requiring a token from this client too.

**SABR** uses the web player's own stream. It hooks `fetch` to get the stream URL from the player's first request, then sends SABR requests itself. No client is spoofed, and members-only videos work. The player must have started loading the video first.

Speed: SABR is faster for short parts, because one request already brings the first seconds of media. VISIONOS is faster for long parts, because it fetches in parallel.
