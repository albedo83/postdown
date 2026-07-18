// Postdown — service worker. Deux rôles :
//   - fetch : va chercher les données structurées publiques d'un tweet (endpoint syndication) ;
//   - write : télécharge le .md + chaque image en pleine résolution dans un dossier par article
//     (<slug>/) → une unité autonome à glisser dans un coffre Obsidian (liens relatifs).

function tweetToken(id) {
  return (Number(id) / 1e15 * Math.PI).toString(36).replace(/(0+|\.)/g, '');
}

async function fetchTweet(id) {
  const url = `https://cdn.syndication.twimg.com/tweet-result?id=${id}&token=${tweetToken(id)}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// overwrite : re-sauver le même article écrase ses fichiers au lieu de créer des doublons
// (évite le décalage note↔images « image-1 (1).jpg »).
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
  return true; // réponse asynchrone
});
