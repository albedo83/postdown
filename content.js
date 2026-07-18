// Postdown — content script injected into x.com.
//
// Architecture: this content script decides what the user wants to save and builds the
// Markdown document; the service worker (background.js) does the two privileged parts:
// fetching a post's public embed data and writing the files to disk.
//
// Three save modes, picked automatically when a Save button is clicked:
//   - article: the open page is a long-form X Article reading page. Its full body only
//     exists in the rendered DOM, so we capture the whole body from the page.
//   - thread:  the open post belongs to a contiguous run of posts by the same author.
//     The whole run is saved as one note.
//   - post:    anything else — the single post under the clicked button.
//
// X only exposes ~300 characters of a post publicly, so for long posts the DOM of the
// page being viewed is the source of truth; the public embed data fills in author/date
// metadata and the full text of posts rendered collapsed ("Show more").

// X renames its data-testids from time to time. When the extension stops finding
// things, fixing these selectors is usually enough.
const SEL = {
  tweet: 'article[data-testid="tweet"]',
  group: 'div[role="group"]',            // a post's action bar (reply / repost / like)
  actionButton: '[data-testid="reply"], [data-testid="retweet"], [data-testid="like"]',
  time: 'time',
  text: '[data-testid="tweetText"]',
  quoted: 'div[role="link"]',            // container of an embedded quoted post
  articleBody: '[data-testid="twitterArticleRichTextView"]',
};

const ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M12 15.5l-5-5 1.4-1.4 2.6 2.6V3h2v8.7l2.6-2.6L17 10.5l-5 5zM5 19h14v2H5v-2z"/></svg>';
const INLINE_TAGS = /^(SPAN|A|B|I|EM|STRONG|U|CODE|MARK|SUP|SUB|TIME|BR|LABEL|SMALL|WBR)$/;

// ---------- Bridges to the service worker ----------
// The try/catch matters: when the extension is updated or reloaded, content scripts in
// tabs that were already open are orphaned and sendMessage throws. Resolving null/false
// lets the button show an error instead of hanging on "…" forever.

function fetchData(id) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage({ type: 'fetch', id }, (res) => {
        resolve(!chrome.runtime.lastError && res && res.ok ? res.data : null);
      });
    } catch {
      resolve(null);
    }
  });
}

function writeDoc(doc) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage({ type: 'write', doc }, (res) => {
        resolve(!chrome.runtime.lastError && !!(res && res.ok));
      });
    } catch {
      resolve(false);
    }
  });
}

// ---------- Small utilities ----------

function pad(n) {
  return String(n).padStart(2, '0');
}

function fmtDate(iso) {
  const d = new Date(iso);
  return {
    date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
    time: `${pad(d.getHours())}:${pad(d.getMinutes())}`,
  };
}

// "How Quants Use Loop Engineering" -> "how-quants-use-loop-engineering"
function slugify(text) {
  return text.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    .split('-').filter(Boolean).slice(0, 8).join('-').slice(0, 50);
}

function yamlStr(s) {
  return `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

// YAML front-matter block (shown as Properties in Obsidian).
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

// Rich-text node -> inline Markdown. Emojis come as <img alt="…">, external links
// become [label](url), @mentions and #hashtags stay plain text.
function inlineToMd(node) {
  let out = '';
  node.childNodes.forEach((child) => {
    switch (child.nodeName) {
      case '#text': out += child.textContent; break;
      case 'IMG': out += child.getAttribute('alt') || ''; break;
      case 'BR': out += '\n'; break;
      case 'A': {
        const label = child.textContent;
        if (label.trim()) {
          out += (label.startsWith('@') || label.startsWith('#')) ? label : `[${label}](${child.href})`;
        }
        break;
      }
      default: out += inlineToMd(child);
    }
  });
  return out;
}

// ---------- Images ----------

// Images are downloaded as separate files next to the note, so keep full resolution.
const IMAGE_SIZE = 'orig';

function imgKey(url) {
  return url.replace(/\?.*$/, '').replace(/\.\w+$/, '');
}

// Real post media (photos, video thumbnails) — not an emoji, avatar or UI sprite.
function isContentImg(img) {
  const src = img.currentSrc || img.src || '';
  return /pbs\.twimg\.com\/(media|ext_tw_video_thumb|amplify_video_thumb|tweet_video_thumb)/.test(src)
    && !/emoji|profile_images/.test(src);
}

function pbsUrl(src) {
  const ext = (src.match(/format=(\w+)/) || src.match(/\.(\w+)(?:\?|$)/) || [, 'jpg'])[1];
  return { url: `${src.split('?')[0].replace(/\.\w+$/, '')}?format=${ext}&name=${IMAGE_SIZE}`, ext };
}

function origImage(img) {
  return pbsUrl(img.currentSrc || img.src);
}

// Records a content image and appends its "![](image-N.ext)" reference to `out`.
// Skips non-content images and duplicates. Single place that owns image numbering.
function pushImg(img, out, images) {
  if (!isContentImg(img)) return;
  const info = origImage(img);
  if (images.some((known) => imgKey(known.url) === imgKey(info.url))) return;
  images.push(info);
  out.push(`![](image-${images.length}.${info.ext})`);
}

// ---------- Public embed data (cdn.syndication.twimg.com, fetched by the worker) ----------

// Full text from the embed payload. Long posts live in note_tweet; the trailing
// t.co link X appends for attached media is stripped.
function embedText(data) {
  const note = data.note_tweet
    && (data.note_tweet.text
      || (data.note_tweet.note_tweet_results
        && data.note_tweet.note_tweet_results.result
        && data.note_tweet.note_tweet_results.result.text));
  return (note || data.text || '').replace(/\s*https?:\/\/t\.co\/\w+\s*$/, '').trim();
}

function embedPhotos(data) {
  return (data.mediaDetails || []).filter((m) => m.type === 'photo').map((m) => pbsUrl(m.media_url_https));
}

// Author / date / permalink metadata shared by all document builders.
function docMeta(data) {
  const { date, time } = fmtDate(data.created_at);
  const name = (data.user && data.user.name) || '';
  const handle = (data.user && data.user.screen_name) || '';
  const url = `https://x.com/${handle}/status/${data.id_str}`;
  return { date, time, name, handle, url };
}

// ---------- Post identity ----------

// A post's permalink (the <time> element's ancestor link, e.g. /handle/status/123)
// carries both the author handle and the status id. injectButtons runs on every DOM
// mutation batch, so results are cached per element; a permalink never changes.
const permalinkCache = new WeakMap();

function permalinkOf(post) {
  const cached = permalinkCache.get(post);
  if (cached) return cached;
  const timeEl = post.querySelector(SEL.time);
  let link = timeEl ? timeEl.closest('a[href*="/status/"]') : null;
  if (!link) link = post.querySelector('a[href*="/status/"]'); // X Articles have no <time>
  if (!link) return null; // not rendered yet — do not cache, it may appear later
  const parts = new URL(link.getAttribute('href'), location.origin).pathname.split('/').filter(Boolean);
  const statusIndex = parts.indexOf('status');
  if (statusIndex < 1) return null;
  const result = { handle: parts[0], id: parts[statusIndex + 1] };
  permalinkCache.set(post, result);
  return result;
}

// Status id in the page URL — present only on an open post's page.
function pageStatusId() {
  const match = location.pathname.match(/\/status\/(\d+)/);
  return match ? match[1] : null;
}

// ---------- Post text from the DOM ----------

// Main text of a post as rendered. X sometimes renders both the original and a
// truncated auto-translation; keep the longest block. Quoted posts are excluded.
function domPostText(post) {
  if (!post) return '';
  const blocks = [...post.querySelectorAll(SEL.text)]
    .filter((el) => !el.closest(SEL.quoted))
    .map((el) => inlineToMd(el).trim());
  return blocks.sort((a, b) => b.length - a.length)[0] || '';
}

// Best available text: the DOM has everything when the post is displayed expanded,
// the embed data is complete for collapsed posts but truncated for long ones.
function bestPostText(post, data) {
  const fromDom = domPostText(post);
  const fromEmbed = data ? embedText(data) : '';
  return fromDom.length > fromEmbed.length ? fromDom : fromEmbed;
}

// ---------- Article body extraction ----------

// Walks the rendered Article body and emits Markdown blocks + images in order.
function walkArticle(el, out, images) {
  for (const child of el.children) {
    const tag = child.tagName;
    if (tag === 'IMG') { pushImg(child, out, images); continue; }
    if (/^H[1-6]$/.test(tag)) {
      const text = inlineToMd(child).trim();
      if (text) out.push('#'.repeat(+tag[1]) + ' ' + text);
      continue;
    }
    if (tag === 'BLOCKQUOTE') {
      const text = inlineToMd(child).trim();
      if (text) out.push(text.split('\n').map((line) => '> ' + line).join('\n'));
      child.querySelectorAll('img').forEach((img) => pushImg(img, out, images));
      continue;
    }
    if (tag === 'UL' || tag === 'OL') {
      let n = 1;
      for (const li of child.children) {
        if (li.tagName !== 'LI') continue;
        const text = inlineToMd(li).trim();
        if (text) out.push((tag === 'OL' ? `${n++}. ` : '- ') + text);
      }
      continue;
    }
    if (tag === 'FIGURE') {
      child.querySelectorAll('img').forEach((img) => pushImg(img, out, images));
      const caption = child.querySelector('figcaption');
      if (caption) {
        const text = inlineToMd(caption).trim();
        if (text) out.push('*' + text + '*');
      }
      continue;
    }
    // A leaf paragraph has only inline children and no content image; otherwise recurse.
    const inlineOnly = [...child.children].every((c) => INLINE_TAGS.test(c.tagName));
    if (inlineOnly && ![...child.querySelectorAll('img')].some(isContentImg)) {
      const text = inlineToMd(child).trim();
      if (text) out.push(text);
    } else {
      walkArticle(child, out, images);
    }
  }
}

// ---------- Document builders ----------
// Each returns { date, handle, slug, markdown, images } — the contract background.js
// writeFiles() consumes.

function postDoc(data, post) {
  const meta = docMeta(data);
  const text = bestPostText(post, data);
  const title = `Post de ${meta.name} (@${meta.handle})`;
  const images = embedPhotos(data);
  const lines = [
    ...frontMatter({ ...meta, title, type: 'post' }),
    `# ${title}`, '', text,
  ];
  const quoted = data.quoted_tweet;
  if (quoted) {
    const quotedMeta = docMeta(quoted);
    lines.push('', `> **Tweet cité — ${quotedMeta.name} (@${quotedMeta.handle}) :**`, '>');
    embedText(quoted).split('\n').forEach((line) => lines.push('> ' + line));
    images.push(...embedPhotos(quoted));
  }
  if (images.length) {
    lines.push('');
    images.forEach((img, i) => lines.push(`![](image-${i + 1}.${img.ext})`));
  }
  const slug = slugify(text) || `tweet-${data.id_str.slice(-6)}`;
  return { date: meta.date, handle: meta.handle || 'x', slug, markdown: lines.join('\n') + '\n', images };
}

// One note for a whole thread: every post of the chain in order, separated by "---".
// `datas[i]` is the embed data for chain[i] (null when its fetch failed); fetching each
// post keeps collapsed long posts complete instead of saving their truncated DOM text.
function threadDoc(chain, datas) {
  const lead = datas.find(Boolean);
  if (!lead) return null;
  const meta = docMeta(lead);
  const title = `Thread de ${meta.name} (@${meta.handle})`;
  const images = [];
  const texts = chain.map((post, i) => bestPostText(post, datas[i]));
  const segments = chain.map((post, i) => {
    const parts = texts[i] ? [texts[i]] : [];
    for (const img of post.querySelectorAll('img')) {
      // domPostText excludes quoted posts, so their images must be excluded too.
      if (img.closest(SEL.quoted)) continue;
      pushImg(img, parts, images);
    }
    return parts.join('\n\n');
  }).filter(Boolean);
  const lines = [
    ...frontMatter({ ...meta, title, type: 'thread' }),
    `# ${title}`, '',
    segments.join('\n\n---\n\n'), '',
  ];
  const slug = slugify(texts[0]) || `thread-${lead.id_str.slice(-6)}`;
  return { date: meta.date, handle: meta.handle || 'x', slug, markdown: lines.join('\n'), images };
}

function articleHeader(data) {
  const meta = docMeta(data);
  const lines = [
    ...frontMatter({ ...meta, title: data.article.title, type: 'article' }),
    `# ${data.article.title}`, '',
  ];
  const images = [];
  const cover = data.article.cover_media
    && data.article.cover_media.media_info
    && data.article.cover_media.media_info.original_img_url;
  if (cover) {
    const coverImage = pbsUrl(cover);
    images.push(coverImage);
    lines.push(`![](image-1.${coverImage.ext})`, '');
  }
  return { lines, images, meta };
}

function fullArticleDoc(data, articleBody) {
  const { lines, images, meta } = articleHeader(data);
  const body = [];
  walkArticle(articleBody, body, images);
  lines.push(body.join('\n\n'), '');
  const slug = slugify(data.article.title) || 'article';
  return { date: meta.date, handle: meta.handle || 'x', slug, markdown: lines.join('\n'), images };
}

function previewArticleDoc(data) {
  const { lines, images, meta } = articleHeader(data);
  lines.push(data.article.preview_text || '', '', '_Aperçu — ouvre l’article puis clique « Sauver » pour le texte complet._', '');
  const slug = slugify(data.article.title) || 'article';
  return { date: meta.date, handle: meta.handle || 'x', slug, markdown: lines.join('\n'), images };
}

// Single post or Article. When the target is an Article whose body is rendered on the
// current page, capture the full body; otherwise fall back to the embed preview.
function buildDoc(data, post) {
  if (data.article) {
    const articleBody = document.querySelector(SEL.articleBody);
    if (articleBody && (articleBody.innerText || '').trim().length > 200) {
      return fullArticleDoc(data, articleBody);
    }
    return previewArticleDoc(data);
  }
  return postDoc(data, post);
}

// ---------- Thread detection ----------

// On an open post's page: the contiguous run of same-author posts containing the open
// post — X renders a thread as exactly that. Returns null when there is no run, when
// we are not on a post page (timelines: Save targets single posts), or on an Article
// reading page (whose "tweet" elements point at the referring post).
function threadChain() {
  if (document.querySelector(SEL.articleBody)) return null;
  const statusId = pageStatusId();
  if (!statusId) return null;
  const posts = [...document.querySelectorAll(SEL.tweet)];
  const mainIndex = posts.findIndex((post) => {
    const link = permalinkOf(post);
    return link && link.id === statusId;
  });
  if (mainIndex < 0) return null;
  const mainLink = permalinkOf(posts[mainIndex]);
  const author = mainLink && mainLink.handle;
  if (!author) return null;
  const sameAuthor = (post) => {
    const link = permalinkOf(post);
    return link !== null && link.handle === author;
  };
  let start = mainIndex;
  while (start > 0 && sameAuthor(posts[start - 1])) start--;
  let end = mainIndex;
  while (end + 1 < posts.length && sameAuthor(posts[end + 1])) end++;
  const chain = posts.slice(start, end + 1);
  return chain.length > 1 ? chain : null;
}

// ---------- Save button ----------

function findActionBar(post) {
  for (const group of post.querySelectorAll(SEL.group)) {
    if (group.querySelector(SEL.actionButton)) return group;
  }
  return null;
}

function feedback(btn, text, ok) {
  btn.querySelector('span').textContent = text;
  if (ok !== undefined) btn.classList.toggle('tweetdown-saved', ok);
}

// Decides what this click means (article page / thread / single post) and builds the
// document. Returns null when the data could not be fetched.
async function buildRequestedDoc(post) {
  const onArticlePage = document.querySelector(SEL.articleBody);
  const statusId = pageStatusId();

  if (onArticlePage && statusId) {
    // Article reading page: every Save button targets the article itself, because the
    // "tweet" elements on this page all point at the referring post.
    const data = await fetchData(statusId);
    return data ? buildDoc(data, post) : null;
  }

  const chain = threadChain();
  if (chain && chain.includes(post)) {
    const datas = await Promise.all(chain.map((chainPost) => {
      const link = permalinkOf(chainPost);
      return link ? fetchData(link.id) : Promise.resolve(null);
    }));
    return threadDoc(chain, datas);
  }

  const link = permalinkOf(post);
  const data = link ? await fetchData(link.id) : null;
  return data ? buildDoc(data, post) : null;
}

async function onSaveClick(event) {
  event.stopPropagation();
  event.preventDefault();
  const btn = event.currentTarget;
  if (btn.dataset.busy) return; // a save is already running on this button

  const done = (label, ok) => {
    feedback(btn, label, ok);
    setTimeout(() => {
      delete btn.dataset.busy;
      feedback(btn, btn.dataset.label || 'Save', false);
    }, 2500);
  };

  btn.dataset.busy = '1';
  feedback(btn, '…');
  try {
    const doc = await buildRequestedDoc(btn.closest(SEL.tweet));
    if (!doc) {
      // A missing runtime id means the extension was reloaded under this tab.
      done(chrome.runtime && chrome.runtime.id ? 'Failed' : 'Reload page', false);
      return;
    }
    const ok = await writeDoc(doc);
    done(ok ? 'Saved ✓' : 'Failed', ok);
  } catch (err) {
    console.warn('[Postdown]', err);
    done('Failed', false);
  }
}

function makeButton() {
  const btn = document.createElement('button');
  btn.className = 'tweetdown-btn';
  btn.type = 'button';
  btn.title = 'Save as Markdown';
  btn.innerHTML = ICON + '<span>Save</span>';
  btn.addEventListener('click', onSaveClick);
  return btn;
}

// Adds a Save button to every post's action bar and keeps labels in sync ("Save
// thread" on posts of a detected thread). Runs on every batched DOM mutation, so
// per-post work must stay cheap — permalink parsing is cached in permalinkOf.
function injectButtons() {
  const chain = threadChain();
  for (const post of document.querySelectorAll(SEL.tweet)) {
    const bar = findActionBar(post);
    if (!bar) continue;
    let btn = bar.querySelector('.tweetdown-btn');
    if (!btn) {
      btn = makeButton();
      bar.appendChild(btn);
    }
    const label = chain && chain.includes(post) ? 'Save thread' : 'Save';
    btn.dataset.label = label;
    if (!btn.dataset.busy) {
      const span = btn.querySelector('span');
      if (span.textContent !== label) span.textContent = label;
    }
  }
}

// The timeline re-renders continuously (infinite scroll): re-inject on DOM mutations,
// throttled to one pass per animation frame.
let injectScheduled = false;
const observer = new MutationObserver(() => {
  if (injectScheduled) return;
  injectScheduled = true;
  requestAnimationFrame(() => {
    injectScheduled = false;
    injectButtons();
  });
});
observer.observe(document.body, { childList: true, subtree: true });
injectButtons();
