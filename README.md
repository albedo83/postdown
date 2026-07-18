# Postdown

Chrome extension that adds a **« Save »** button under every post on x.com. One click
downloads the post — or a full X **Article** — as a clean **Markdown** file, with its
images, in a self-contained folder ready to drop into an Obsidian vault (or anywhere).

## What it saves

| Content | Result |
|---|---|
| Short post | Full text + images |
| Long post (opened) | Full text read from the page |
| X Article (opened) | Full article body: headings, lists, quotes, images |
| Quoted post | Included as a blockquote |

Output: `Downloads/<title>/<title>.md` + `image-1.jpg`, `image-2.png`, … (relative links).

## Install (unpacked, for development)

1. Open `chrome://extensions`.
2. Enable **Developer mode** (top right).
3. Click **Load unpacked** and select this folder.
4. Go to [x.com](https://x.com) — an orange **Save** button appears in each post's action bar.

> Tip: for full-length long posts and Articles, **open** the post first so the whole text is
> displayed, then click Save. X only exposes ~300 characters publicly; the full text lives in
> the page once shown.
>
> If a download manager extension (e.g. Imageye) is enabled, it will override filenames and
> break the folder — disable it for Postdown to name files correctly.

## How it works

- The content script reads the post ID from the page and, for Articles, the full body from
  `[data-testid="twitterArticleRichTextView"]`.
- The service worker fetches public structured data from X's embed endpoint
  (`cdn.syndication.twimg.com`) for author, date, media and Article metadata, builds the
  Markdown, and downloads the files.

## Known limits

- Long posts / Articles must be **displayed in full** to capture the complete text (X truncates
  public data to ~300 characters).
- Depends on X's DOM structure and an unofficial embed endpoint — either may change.
