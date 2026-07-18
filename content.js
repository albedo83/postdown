// Postdown — script de contenu injecté dans x.com.
// Un bouton « Sauver » sous chaque tweet. Au clic :
//   - récupère les données structurées publiques via l'ID (auteur, date, texte, médias, article) ;
//   - si c'est un Article X ouvert (corps présent dans le DOM), lit le TEXTE COMPLET depuis
//     [data-testid="twitterArticleRichTextView"] ; sinon tweet / aperçu d'article.
// Le service worker ne fait que : aller chercher les données (fetch) et écrire les fichiers (write).

const SEL = {
  tweet: 'article[data-testid="tweet"]',
  group: 'div[role="group"]',
  actionButton: '[data-testid="reply"], [data-testid="retweet"], [data-testid="like"]',
  time: 'time',
  articleBody: '[data-testid="twitterArticleRichTextView"]',
};

const ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M12 15.5l-5-5 1.4-1.4 2.6 2.6V3h2v8.7l2.6-2.6L17 10.5l-5 5zM5 19h14v2H5v-2z"/></svg>';
const INLINE = /^(SPAN|A|B|I|EM|STRONG|U|CODE|MARK|SUP|SUB|TIME|BR|LABEL|SMALL|WBR)$/;

// ---------- Ponts vers le service worker ----------
function fetchData(id) {
  return new Promise((r) => chrome.runtime.sendMessage({ type: 'fetch', id }, (res) => {
    r(!chrome.runtime.lastError && res && res.ok ? res.data : null);
  }));
}
function writeDoc(doc) {
  return new Promise((r) => chrome.runtime.sendMessage({ type: 'write', doc }, (res) => {
    r(!chrome.runtime.lastError && !!(res && res.ok));
  }));
}

// ---------- Utilitaires ----------
function pad(n) { return String(n).padStart(2, '0'); }
function fmtDate(iso) {
  const d = new Date(iso);
  return { date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`, time: `${pad(d.getHours())}:${pad(d.getMinutes())}` };
}
function slugify(s) {
  return s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    .split('-').filter(Boolean).slice(0, 8).join('-').slice(0, 50);
}

// Front-matter YAML (affiché en Propriétés dans Obsidian).
function yamlStr(s) { return `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`; }
function frontMatter({ title, name, handle, date, time, url, type }) {
  return [
    '---',
    `title: ${yamlStr(title)}`,
    `author: ${yamlStr(name)}`,
    `handle: ${yamlStr('@' + handle)}`,
    `date: ${date}T${time}`,
    `source: ${url}`,
    `type: ${type}`,
    'tags: [x]',
    '---',
    '',
  ];
}

// Texte inline → Markdown (emojis via alt, sauts de ligne, liens externes).
function inlineToMd(node) {
  let out = '';
  node.childNodes.forEach((child) => {
    switch (child.nodeName) {
      case '#text': out += child.textContent; break;
      case 'IMG': out += child.getAttribute('alt') || ''; break;
      case 'BR': out += '\n'; break;
      case 'A': {
        const label = child.textContent;
        if (label.trim()) out += (label.startsWith('@') || label.startsWith('#')) ? label : `[${label}](${child.href})`;
        break;
      }
      default: out += inlineToMd(child);
    }
  });
  return out;
}

function imgKey(url) { return url.replace(/\?.*$/, '').replace(/\.\w+$/, ''); }
function isContentImg(img) {
  const s = img.currentSrc || img.src || '';
  return /pbs\.twimg\.com\/(media|ext_tw_video_thumb|amplify_video_thumb|tweet_video_thumb)/.test(s)
    && !/emoji|profile_images/.test(s);
}
// Images en fichiers séparés → pleine résolution.
const IMG_SIZE = 'orig';
function pbsUrl(src) {
  const ext = (src.match(/format=(\w+)/) || src.match(/\.(\w+)(?:\?|$)/) || [, 'jpg'])[1];
  return { url: `${src.split('?')[0].replace(/\.\w+$/, '')}?format=${ext}&name=${IMG_SIZE}`, ext };
}
function origImage(img) {
  return pbsUrl(img.currentSrc || img.src);
}

// ---------- Données syndication (tweets) ----------
function tweetTextOf(j) {
  const note = j.note_tweet
    && (j.note_tweet.text || (j.note_tweet.note_tweet_results && j.note_tweet.note_tweet_results.result && j.note_tweet.note_tweet_results.result.text));
  return (note || j.text || '').replace(/\s*https?:\/\/t\.co\/\w+\s*$/, '').trim();
}
function photosOf(j) {
  return (j.mediaDetails || []).filter((m) => m.type === 'photo').map((m) => pbsUrl(m.media_url_https));
}

// ---------- Corps d'Article depuis le DOM ----------
function pushImg(img, out, images) {
  if (!isContentImg(img)) return;
  const info = origImage(img);
  if (images.some((x) => imgKey(x.url) === imgKey(info.url))) return;
  images.push(info);
  out.push(`![](image-${images.length}.${info.ext})`);
}

function walkArticle(el, out, images) {
  for (const child of el.children) {
    const tag = child.tagName;
    if (tag === 'IMG') { pushImg(child, out, images); continue; }
    if (/^H[1-6]$/.test(tag)) { const t = inlineToMd(child).trim(); if (t) out.push('#'.repeat(+tag[1]) + ' ' + t); continue; }
    if (tag === 'BLOCKQUOTE') {
      const t = inlineToMd(child).trim();
      if (t) out.push(t.split('\n').map((l) => '> ' + l).join('\n'));
      child.querySelectorAll('img').forEach((im) => pushImg(im, out, images));
      continue;
    }
    if (tag === 'UL' || tag === 'OL') {
      let n = 1;
      for (const li of child.children) {
        if (li.tagName !== 'LI') continue;
        const t = inlineToMd(li).trim();
        if (t) out.push((tag === 'OL' ? `${n++}. ` : '- ') + t);
      }
      continue;
    }
    if (tag === 'FIGURE') {
      child.querySelectorAll('img').forEach((im) => pushImg(im, out, images));
      const cap = child.querySelector('figcaption');
      if (cap) { const t = inlineToMd(cap).trim(); if (t) out.push('*' + t + '*'); }
      continue;
    }
    // Paragraphe feuille (enfants tous inline, hors image de contenu) sinon on descend.
    const inlineOnly = [...child.children].every((c) => INLINE.test(c.tagName));
    if (inlineOnly && ![...child.querySelectorAll('img')].some(isContentImg)) {
      const t = inlineToMd(child).trim();
      if (t) out.push(t);
    } else {
      walkArticle(child, out, images);
    }
  }
}

// Texte du tweet principal lu dans le DOM. On prend le bloc le plus long (hors tweet cité) :
// utile quand X affiche à la fois l'original et une traduction tronquée.
function domTweetText(article) {
  if (!article) return '';
  const texts = [...article.querySelectorAll('[data-testid="tweetText"]')]
    .filter((t) => !t.closest('div[role="link"]'))
    .map((t) => inlineToMd(t).trim());
  return texts.sort((a, b) => b.length - a.length)[0] || '';
}

// ---------- Constructeurs de documents ----------
function tweetDoc(j, article) {
  const { date, time } = fmtDate(j.created_at);
  const name = (j.user && j.user.name) || '';
  const handle = (j.user && j.user.screen_name) || '';
  const url = `https://x.com/${handle}/status/${j.id_str}`;
  const images = photosOf(j);
  // La syndication tronque les tweets longs → on garde le texte le plus complet (DOM vs syndication).
  const synText = tweetTextOf(j);
  const domText = domTweetText(article);
  const text = domText.length > synText.length ? domText : synText;
  const title = `Post de ${name} (@${handle})`;
  const lines = [
    ...frontMatter({ title, name, handle, date, time, url, type: 'post' }),
    `# ${title}`, '', text,
  ];
  const q = j.quoted_tweet;
  if (q) {
    const qn = (q.user && q.user.name) || '';
    const qh = (q.user && q.user.screen_name) || '';
    lines.push('', `> **Tweet cité — ${qn} (@${qh}) :**`, '>');
    tweetTextOf(q).split('\n').forEach((l) => lines.push('> ' + l));
    images.push(...photosOf(q));
  }
  if (images.length) { lines.push(''); images.forEach((im, i) => lines.push(`![](image-${i + 1}.${im.ext})`)); }
  return { date, handle: handle || 'x', slug: slugify(text) || `tweet-${j.id_str.slice(-6)}`, markdown: lines.join('\n') + '\n', images };
}

function articleHeader(j) {
  const { date, time } = fmtDate(j.created_at);
  const name = (j.user && j.user.name) || '';
  const handle = (j.user && j.user.screen_name) || '';
  const url = `https://x.com/${handle}/status/${j.id_str}`;
  const lines = [
    ...frontMatter({ title: j.article.title, name, handle, date, time, url, type: 'article' }),
    `# ${j.article.title}`, '',
  ];
  const images = [];
  const cover = j.article.cover_media && j.article.cover_media.media_info && j.article.cover_media.media_info.original_img_url;
  if (cover) { const c = pbsUrl(cover); images.push(c); lines.push(`![](image-1.${c.ext})`, ''); }
  return { lines, images, date, handle: handle || 'x' };
}

function fullArticleDoc(j, rich) {
  const h = articleHeader(j);
  const body = [];
  walkArticle(rich, body, h.images);
  h.lines.push(body.join('\n\n'), '');
  return { date: h.date, handle: h.handle, slug: slugify(j.article.title) || 'article', markdown: h.lines.join('\n'), images: h.images };
}

function previewArticleDoc(j) {
  const h = articleHeader(j);
  h.lines.push(j.article.preview_text || '', '', '_Aperçu — ouvre l’article puis clique « Sauver » pour le texte complet._', '');
  return { date: h.date, handle: h.handle, slug: slugify(j.article.title) || 'article', markdown: h.lines.join('\n'), images: h.images };
}

function buildDoc(j, article) {
  if (j.article) {
    const rich = document.querySelector(SEL.articleBody);
    if (rich && (rich.innerText || '').trim().length > 200) return fullArticleDoc(j, rich);
    return previewArticleDoc(j);
  }
  return tweetDoc(j, article);
}

// ---------- Bouton par tweet ----------
function findActionBar(article) {
  for (const group of article.querySelectorAll(SEL.group)) {
    if (group.querySelector(SEL.actionButton)) return group;
  }
  return null;
}
function tweetId(article) {
  const timeEl = article.querySelector(SEL.time);
  let link = timeEl ? timeEl.closest('a[href*="/status/"]') : null;
  if (!link) link = article.querySelector('a[href*="/status/"]'); // les Articles X n'ont pas de <time>
  if (!link) return null;
  const parts = new URL(link.getAttribute('href'), location.origin).pathname.split('/');
  const i = parts.indexOf('status');
  return i >= 0 ? parts[i + 1] : null;
}
function feedback(btn, text, ok) {
  btn.querySelector('span').textContent = text;
  if (ok !== undefined) btn.classList.toggle('tweetdown-saved', ok);
}

function makeButton() {
  const btn = document.createElement('button');
  btn.className = 'tweetdown-btn';
  btn.type = 'button';
  btn.title = 'Save as Markdown';
  btn.innerHTML = ICON + '<span>Save</span>';
  btn.addEventListener('click', async (e) => {
    e.stopPropagation();
    e.preventDefault();
    const article = btn.closest(SEL.tweet);
    // Sur une page de lecture d'Article X (corps présent), cibler l'article via l'ID de l'URL,
    // pas le tweet cliqué (les éléments « tweet » de la page pointent vers le post référent).
    const onArticle = document.querySelector(SEL.articleBody);
    const urlId = (location.pathname.match(/\/status\/(\d+)/) || [])[1];
    const id = (onArticle && urlId) ? urlId : tweetId(article);
    if (!id) return feedback(btn, 'Failed', false);
    feedback(btn, '…');
    const j = await fetchData(id);
    if (!j) return feedback(btn, 'Failed', false);
    const ok = await writeDoc(buildDoc(j, article));
    feedback(btn, ok ? 'Saved ✓' : 'Failed', ok);
    setTimeout(() => feedback(btn, 'Save', false), 2500);
  });
  return btn;
}

function injectButtons() {
  for (const article of document.querySelectorAll(SEL.tweet)) {
    const bar = findActionBar(article);
    if (!bar || bar.querySelector('.tweetdown-btn')) continue;
    bar.appendChild(makeButton());
  }
}

let scheduled = false;
const observer = new MutationObserver(() => {
  if (scheduled) return;
  scheduled = true;
  requestAnimationFrame(() => { scheduled = false; injectButtons(); });
});
observer.observe(document.body, { childList: true, subtree: true });
injectButtons();
