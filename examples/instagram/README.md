# Instagram example

| Script | What it does |
| --- | --- |
| `instagram-posts-download.user.js` | Adds a floating "Last [N] posts · Download zip" card to the top right of Instagram profile pages: it saves the newest N posts (photos, videos, every carousel item) as one zip, with `posts.json` recording each post. On a story it saves the one on screen (**This story**) or every item of the story (or highlight) being watched (**All stories**): one item as the file itself, more as a zip with `stories.json`. |

To try it: the script joins video and audio with the YouTube example's MP4 code, and `da write` sends that file from `lib/youtube/mp4.js` next to the script, which this folder does not have. Stage it in a scratch folder, from here: `d=$(mktemp -d) && mkdir -p $d/lib/youtube && cp instagram-posts-download.user.js $d/ && cp ../youtube/lib/youtube/mp4.js $d/lib/youtube/ && da write instagram-posts-download $d/instagram-posts-download.user.js`. Open a profile (e.g. https://www.instagram.com/dualipa/), enter a number in the card at the top right and click **Download zip** (click **Stop** to keep what is done so far). The zip is `<profile>_posts.zip` and holds `<profile>/<date>_<code>_<nn>.<jpg|mp4>` plus `<profile>/posts.json` (link, date, type, pinned, owner, coauthors, caption, likes, comments, location, tagged users, and each media file with its size, codec and alt text).

On a story (`/stories/<profile>/` or `/stories/highlights/<id>/`) the card has two buttons: **This story** saves the photo or video on screen as the file itself, **All stories** saves the whole reel. A reel with one photo or video saves that file alone (`<profile>_<time>_<id>.<jpg|mp4>`); with more, `<profile>_stories.zip` holds every item as `<profile>/<time>_<id>.<jpg|mp4>` plus `stories.json` (time, expiry, alt text, mentions, links, locations, hashtags, music).

How it works:

- It talks to Instagram the way the page does. It hooks `XMLHttpRequest` at document-start (`@world main`) and reads the profile grid responses (`xdt_api__v1__feed__user_timeline_graphql_connection`), keyed by the request's own `username` and `after` cursor. For more posts it walks the cursors itself, sending a copy of the page's own "more posts" request with only the cursor changed. If the page has not asked for a second page yet, the script scrolls to the end of the grid once so that it does.
- Stories come from the same places the page gets them: the `xdt_api__v1__feed__reels_media` response when a story is opened from inside Instagram, or the JSON the page embeds when a story URL is opened directly.
- Posts are sorted by date, newest first. Pinned posts sit at the top of the grid out of date order, so they are counted by their date.
- Photos are saved at full size. Videos come in the best DASH quality (VP9, up to 1080p): video and audio arrive as separate fragmented MP4s, and `mp4.js` joins them into one plain MP4. When DASH has nothing bigger, or fails, the script falls back to the progressive H.264 MP4 the post lists (sound included, at most 720p).
- Media is fetched from the page. The CDN answers the page directly but redirects requests from an extension, which `GM_download` refuses to follow.
- The zip is store-only (photos and videos are compressed already), written in the script. It has no zip64, so it is limited to 4 GB and 65535 files.
