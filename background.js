// Postdown — service worker. Two jobs only:
//   - fetch: retrieve a post's public embed data (the endpoint that powers embedded
//     tweets on external sites — no authentication involved);
//   - write: download the Markdown file plus each image, full resolution, into one
//     folder per saved item (<slug>/) — a self-contained unit ready to drop into an
//     Obsidian vault (the note links its images with relative paths).
// All document building happens in content.js.

// Token expected by the embed endpoint (same derivation X's widgets use).
function tweetToken(id) {
  return (Number(id) / 1e15 * Math.PI).toString(36).replace(/(0+|\.)/g, '');
}

async function fetchTweet(id) {
  const url = `https://cdn.syndication.twimg.com/tweet-result?id=${id}&token=${tweetToken(id)}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// "overwrite" keeps re-saves idempotent: saving the same item twice replaces its files
// instead of creating "image-1 (1).jpg" copies that would break the note's links.
async function writeFiles(doc) {
  const folder = `${doc.slug}/`;
  const mdUrl = 'data:text/markdown;charset=utf-8,' + encodeURIComponent(doc.markdown);
  await chrome.downloads.download({ url: mdUrl, filename: `${folder}${doc.slug}.md`, saveAs: false, conflictAction: 'overwrite' });
  (doc.images || []).forEach((img, i) => {
    chrome.downloads.download({ url: img.url, filename: `${folder}image-${i + 1}.${img.ext}`, saveAs: false, conflictAction: 'overwrite' })
      .catch((e) => console.warn('[Postdown] image', i + 1, e));
  });
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  const job = msg && msg.type === 'fetch' ? fetchTweet(msg.id).then((data) => ({ ok: true, data }))
    : msg && msg.type === 'write' ? writeFiles(msg.doc).then(() => ({ ok: true }))
      : null;
  if (!job) return;
  job.then(sendResponse).catch((e) => { console.error('[Postdown]', e); sendResponse({ ok: false, error: String(e) }); });
  return true; // async response
});
