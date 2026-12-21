'use strict';

const API = 'https://www.googleapis.com/youtube/v3/';
const DAILY_QUOTA = 10000;
const $ = (s, root = document) => root.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ---------------- 저장소 · 키 · 할당량 ---------------- */

function store(k, v) {
  try {
    if (v === undefined) return localStorage.getItem(k);
    if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v);
  } catch { return null; }
}

let memKey = '';
const getKey = () => memKey || store('yt_api_key') || '';

// YouTube 할당량은 태평양 시간 자정에 초기화된다
const ptDate = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
// 로그인하면 사용량을 계정 기준(서버)으로 합산한다. 서버에 못 닿으면 이 브라우저의 기록을 쓴다.
const acctQuota = { day: '', used: 0, pending: 0, on: false, timer: null };
function localQuota() {
  try {
    const q = JSON.parse(store('yt_quota') || '{}');
    return q.date === ptDate() ? q.used : 0;
  } catch { return 0; }
}
function quotaUsed() {
  if (acctQuota.on && acctQuota.day === ptDate()) return acctQuota.used + acctQuota.pending;
  return localQuota();
}
function addQuota(n) {
  store('yt_quota', JSON.stringify({ date: ptDate(), used: localQuota() + n }));
  if (currentUser) {
    if (acctQuota.day !== ptDate()) Object.assign(acctQuota, { day: ptDate(), used: 0, pending: 0 });
    acctQuota.pending += n;
    clearTimeout(acctQuota.timer);
    acctQuota.timer = setTimeout(flushQuota, 1500);
  }
  renderStatus();
}
async function loadQuota() {
  clearTimeout(acctQuota.timer);
  if (!currentUser) { Object.assign(acctQuota, { on: false, pending: 0 }); renderStatus(); return; }
  const day = ptDate();
  try {
    const r = await api(`quota?day=${day}`);
    Object.assign(acctQuota, { day, used: r.used, pending: 0, on: true });
  } catch {
    acctQuota.on = false;
  }
  renderStatus();
}
async function flushQuota() {
  clearTimeout(acctQuota.timer);
  const add = acctQuota.pending, day = acctQuota.day;
  if (!add || !currentUser) return;
  acctQuota.pending = 0;
  try {
    const r = await api('quota', { day, add });
    if (acctQuota.day === day) { acctQuota.used = r.used; acctQuota.on = true; }
  } catch (e) {
    if (e.status === 503 || e.status === 401) acctQuota.on = false;
    else if (acctQuota.day === day) acctQuota.pending += add; // 다음에 다시 보낸다
  }
  renderStatus();
}
// 창을 닫기 직전에 남은 사용량을 보낸다
addEventListener('pagehide', () => {
  if (recentAcct.timer) { clearTimeout(recentAcct.timer); recentAcct.timer = null; navigator.sendBeacon('/api/recent', new Blob([JSON.stringify({ items: recentAcct.items })], { type: 'application/json' })); }
  if (!acctQuota.pending || !currentUser) return;
  navigator.sendBeacon('/api/quota', new Blob([JSON.stringify({ day: acctQuota.day, add: acctQuota.pending })], { type: 'application/json' }));
  acctQuota.pending = 0;
});

function renderStatus() {
  const ks = $('#keyStatus');
  if (getKey()) { ks.textContent = 'API 키 연결됨'; ks.className = 'pill ok'; }
  else { ks.textContent = 'API 키 없음'; ks.className = 'pill warn'; }
  const used = quotaUsed();
  const q = $('#quota');
  const left = Math.max(0, DAILY_QUOTA - used);
  q.textContent = `잔여 API 할당량 약 ${left.toLocaleString()} / ${DAILY_QUOTA.toLocaleString()}`;
  q.className = 'pill' + (left < DAILY_QUOTA * 0.2 ? ' warn' : '');
  renderHomeSteps();
}

/* ---------------- API 호출 ---------------- */

const COST = { search: 100 };

function explainError(status, err) {
  const reason = err?.errors?.[0]?.reason || err?.details?.[0]?.reason || '';
  const msg = err?.message || '';
  if (/API key not valid|API_KEY_INVALID|keyInvalid/i.test(reason + msg)) return 'API 키가 올바르지 않습니다. 설정 탭에서 키를 확인해 주세요.';
  if (/quotaExceeded|dailyLimitExceeded/i.test(reason)) return '오늘의 API 할당량을 모두 사용했습니다. 태평양 시간 자정(한국 시간 오후 4~5시)에 초기화됩니다.';
  if (/accessNotConfigured|SERVICE_DISABLED/i.test(reason + msg)) return 'Google Cloud 프로젝트에서 YouTube Data API v3가 사용 설정되지 않았습니다.';
  if (/ipRefererBlocked|API_KEY_HTTP_REFERRER_BLOCKED|referer/i.test(reason + msg)) return 'API 키의 웹사이트 제한 때문에 차단되었습니다. 키 제한에 이 사이트 주소를 추가해 주세요.';
  if (/commentsDisabled/i.test(reason)) return '이 영상은 댓글이 사용 중지되어 있습니다.';
  if (/videoNotFound/i.test(reason)) return '영상을 찾을 수 없습니다.';
  if (/playlistNotFound/i.test(reason)) return '업로드 목록을 찾을 수 없습니다.';
  if (/videoChartNotFound/i.test(reason)) return '이 국가에서는 해당 카테고리의 인기 순위를 제공하지 않습니다. 다른 카테고리를 골라 주세요.';
  return `API 오류 (${status}${reason ? ' · ' + reason : ''}) ${msg}`;
}

class ApiError extends Error {
  constructor(message, reason) { super(message); this.reason = reason; }
}

async function yt(endpoint, params) {
  const key = getKey();
  if (!key) throw new ApiError('먼저 “API 키 설정” 탭에서 API 키를 입력해 주세요.', 'noKey');
  const url = new URL(API + endpoint);
  for (const [k, v] of Object.entries({ ...params, key })) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, v);
  }
  let res;
  try { res = await fetch(url); }
  catch { throw new ApiError('네트워크 오류로 YouTube API에 연결하지 못했습니다.', 'network'); }
  addQuota(COST[endpoint] || 1);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new ApiError(explainError(res.status, data.error), data.error?.errors?.[0]?.reason);
  }
  return data;
}

// 할당량이 도중에 떨어지면 그때까지 받은 결과는 살려서 보여주고 안내한다
const QUOTA_RESET = '태평양 시간 자정(한국 시간 오후 4~5시)에 초기화됩니다.';
const isQuotaError = e => /quotaExceeded|dailyLimitExceeded/i.test(e?.reason || '');
const quotaNotice = (sel, what) => setStatus(sel, `할당량이 소진되어 ${what} ${QUOTA_RESET}`, 'error');

// 글자 비교용 정규화: 맥에서 올린 제목처럼 한글이 자모로 쪼개져(NFD) 저장된 경우와 보이지 않는 폭 0 문자를 맞춰 준다
const norm = t => String(t ?? '').normalize('NFC').replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, '').toLowerCase();

const chunk = (arr, n) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n));
const unique = arr => [...new Set(arr)];

/* ---------------- 입력 파싱 ---------------- */

function parseVideoId(s) {
  s = s.trim();
  if (/^[\w-]{11}$/.test(s)) return s;
  const m = s.match(/(?:v=|youtu\.be\/|\/shorts\/|\/live\/|\/embed\/|\/v\/)([\w-]{11})/);
  return m ? m[1] : null;
}

function parseChannel(s) {
  s = s.trim();
  let m;
  if ((m = s.match(/(UC[\w-]{22})/))) return { id: m[1] };
  if ((m = s.match(/@([^\/?#\s]+)/))) return { handle: '@' + safeDecode(m[1]) };
  if ((m = s.match(/\/user\/([^\/?#\s]+)/))) return { username: safeDecode(m[1]) };
  if ((m = s.match(/\/c\/([^\/?#\s]+)/))) return { query: safeDecode(m[1]) };
  return { query: s };
}
function safeDecode(s) { try { return decodeURIComponent(s); } catch { return s; } }

/* ---------------- 데이터 정규화 ---------------- */

function parseDuration(iso) {
  const m = /P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/.exec(iso || '');
  if (!m) return 0;
  return (+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0);
}

const numOrNull = v => (v === undefined || v === null ? null : Number(v));

function normVideo(v) {
  const s = v.statistics || {}, sn = v.snippet || {}, cd = v.contentDetails || {}, pl = v.player || {};
  const secs = parseDuration(cd.duration);
  const published = new Date(sn.publishedAt);
  const ageDays = Math.max(1, (Date.now() - published) / 864e5);
  const views = Number(s.viewCount || 0);
  const likes = numOrNull(s.likeCount);
  const comments = numOrNull(s.commentCount);
  const hashShorts = /#shorts?\b/i.test(`${sn.title || ''} ${sn.description || ''}`);
  const out = {
    id: v.id,
    url: `https://www.youtube.com/watch?v=${v.id}`,
    title: sn.title || '',
    description: sn.description || '',
    channelId: sn.channelId,
    channelTitle: sn.channelTitle || '',
    publishedAt: published,
    thumb: sn.thumbnails?.default?.url || '',
    thumbs: sn.thumbnails || {},
    tags: (sn.tags || []).join(', '),
    categoryId: sn.categoryId,
    live: sn.liveBroadcastContent || 'none',
    duration: secs,
    isLive: cd.duration === 'P0D',
    hashShorts,
    embedW: Number(pl.embedWidth) || null,
    embedH: Number(pl.embedHeight) || null,
    views, likes, comments,
    likeRate: views && likes != null ? likes / views : null,
    commentRate: views && comments != null ? comments / views : null,
    er: views ? ((likes || 0) + (comments || 0)) / views : null,
    viewsPerDay: views / ageDays,
    ageDays: Math.floor(ageDays),
  };
  Object.assign(out, classifyShort(out));
  out.format = out.isLive ? '라이브' : out.isShort ? '쇼츠' : '일반 영상';
  return out;
}

function normChannel(c) {
  const s = c.statistics || {}, sn = c.snippet || {};
  const subs = s.hiddenSubscriberCount ? null : numOrNull(s.subscriberCount);
  const totalViews = Number(s.viewCount || 0);
  const videoCount = Number(s.videoCount || 0);
  return {
    id: c.id,
    url: `https://www.youtube.com/channel/${c.id}`,
    title: sn.title || '',
    handle: sn.customUrl || '',
    thumb: sn.thumbnails?.default?.url || '',
    country: sn.country || '',
    createdAt: sn.publishedAt ? new Date(sn.publishedAt) : null,
    description: sn.description || '',
    uploads: c.contentDetails?.relatedPlaylists?.uploads,
    subs, totalViews, videoCount,
    lifetimeAvgViews: videoCount ? totalViews / videoCount : null,
  };
}

/* ---------------- 데이터 가져오기 ---------------- */

async function fetchVideos(ids) {
  const out = [];
  for (const part of chunk(unique(ids), 50)) {
    // maxWidth를 주면 player.embedWidth/Height가 영상 화면비대로 내려온다 (쇼츠 판별용)
    const d = await yt('videos', { part: 'snippet,statistics,contentDetails,player', id: part.join(','), maxWidth: 1000 });
    out.push(...d.items.map(normVideo));
  }
  const byId = new Map(out.map(v => [v.id, v]));
  return unique(ids).map(id => byId.get(id)).filter(Boolean);
}

/* ---------------- 쇼츠 판별 ----------------
 * Data API는 쇼츠 여부를 직접 알려주지 않는다. YouTube 기준 쇼츠는 "세로 또는 정사각형 + 3분 이하"
 * (2024-10-15 이전 업로드는 60초 이하)이므로, part=player의 embedWidth/Height로 화면비를 확인해 판별한다.
 * 화면비 정보가 없으면 길이와 #shorts 표기로 추정한다.
 */
const SHORTS_3MIN_SINCE = new Date('2024-10-15');
const SHORTS_LAUNCH = new Date('2020-09-14');

function classifyShort(v) {
  if (v.isLive) return { isShort: false, shortCheck: '' };
  const maxSecs = v.publishedAt >= SHORTS_3MIN_SINCE ? 180 : 60;
  if (v.duration > maxSecs) return { isShort: false, shortCheck: '길이 확인' };
  if (v.embedW && v.embedH) {
    const vertical = v.embedH >= v.embedW;
    const isShort = vertical && v.duration > 0 && v.duration <= maxSecs && v.publishedAt >= SHORTS_LAUNCH;
    return { isShort, shortCheck: '화면비 확인' };
  }
  return { isShort: v.duration > 0 && (v.duration <= 60 || (v.duration <= 180 && v.hashShorts)), shortCheck: '추정' };
}

async function fetchChannels(ids) {
  const out = [];
  for (const part of chunk(unique(ids), 50)) {
    const d = await yt('channels', { part: 'snippet,statistics,contentDetails', id: part.join(',') });
    out.push(...(d.items || []).map(normChannel));
  }
  const byId = new Map(out.map(c => [c.id, c]));
  return unique(ids).map(id => byId.get(id)).filter(Boolean);
}

async function resolveChannelId(input) {
  const p = parseChannel(input);
  if (p.id) return p.id;
  if (p.handle || p.username) {
    const d = await yt('channels', { part: 'id', forHandle: p.handle, forUsername: p.username });
    if (d.items?.length) return d.items[0].id;
    if (!p.handle) return null;
    p.query = p.handle;
  }
  const d = await yt('search', { part: 'snippet', type: 'channel', q: p.query, maxResults: 1 });
  return d.items?.[0]?.snippet?.channelId || d.items?.[0]?.id?.channelId || null;
}

// 업로드 목록을 최신순으로 읽는다. want개를 모으거나 scanMax개를 훑거나, since보다 오래된 영상만 남으면 멈춘다.
// before보다 늦게 올라온 영상은 건너뛴다.
async function fetchUploads(playlistId, { want = Infinity, scanMax = 500, type = 'all', since = null, before = null }, onProgress) {
  const out = [];
  let pageToken, scanned = 0;
  do {
    let pl;
    try {
      pl = await yt('playlistItems', { part: 'contentDetails', playlistId, maxResults: 50, pageToken });
    } catch (e) {
      if (e.reason === 'playlistNotFound') break; // 업로드 영상이 없는 채널
      throw e;
    }
    pageToken = pl.nextPageToken;
    const ids = pl.items.map(i => i.contentDetails.videoId);
    scanned += ids.length;
    const page = await fetchVideos(ids);
    // 업로드 목록은 대체로 최신순이라, 한 페이지가 통째로 시작일보다 오래되면 더 읽지 않는다
    const pastRange = since && page.length && page.every(v => v.publishedAt < since);
    for (const v of page) {
      if (v.live !== 'none') continue; // 예정/진행 중 라이브 제외
      if (since && v.publishedAt < since) continue;
      if (before && v.publishedAt > before) continue;
      if (type === 'long' && v.isShort) continue;
      if (type === 'short' && !v.isShort) continue;
      out.push(v);
      if (out.length >= want) break;
    }
    onProgress?.(out.length, scanned);
    if (pastRange) break;
  } while (out.length < want && pageToken && scanned < scanMax);
  return out.sort((a, b) => b.publishedAt - a.publishedAt);
}

const CHANNEL_SORT = {
  recent: { label: '최근 업로드순' },
  views: { label: '조회수 상위', key: 'views' },
  likes: { label: '좋아요 상위', key: 'likes' },
  comments: { label: '댓글 상위', key: 'comments' },
};

// 영상 단위 분석 설정. off면 채널 자체 지표만 본다.
// 범위: recent(최근 N개) · date(게시일 기간 전체) · top(인기 상위 N개, 최근 M개 또는 전체 중) · all(채널 전체, 최대 5,000개)
function channelPlan() {
  const on = $('#chVideoOn').checked;
  const mode = document.querySelector('input[name="chVidMode"]:checked')?.value || 'recent';
  const from = $('#chFrom').value, to = $('#chTo').value, pool = $('#chScopeCount').value;
  return {
    on, mode, type: $('#chType').value,
    n: mode === 'top' ? +$('#chTopN').value : +$('#chN').value,
    sort: $('#chSort').value,
    from, to,
    since: mode === 'date' && from ? new Date(`${from}T00:00:00`) : null,
    before: mode === 'date' && to ? new Date(`${to}T23:59:59.999`) : null,
    pool: pool === 'all' ? 5000 : +pool, poolAll: pool === 'all',
  };
}

function planText(p) {
  if (!p.on) return '채널 자체 지표만 비교: 구독자, 총 조회수, 총 영상 수, 영상당 평균 조회수(누적), 개설일, 운영 기간, 국가 (채널당 할당량 약 1)';
  const type = { all: '', long: ' 일반', short: ' 쇼츠' }[p.type];
  if (p.mode === 'recent') return `영상 지표: 최근${type} 영상 ${p.n}개`;
  if (p.mode === 'date') return `영상 지표: ${p.from || '처음'} ~ ${p.to || '오늘'} 게시${type} 영상 전체`;
  if (p.mode === 'all') return `영상 지표: 채널 전체${type} 영상`;
  return `영상 지표: ${p.poolAll ? '채널 전체' : `최근 ${fmt.num(p.pool)}개`}${type} 영상 중 ${{ views: '조회수', likes: '좋아요', comments: '댓글' }[p.sort]} 기준 인기 영상 상위 ${p.n}개`;
}

// 설정에 맞는 분석 영상과, 업로드 빈도를 셀 범위 안의 영상을 함께 돌려준다
async function pickChannelVideos(ch, p, onProgress) {
  if (!ch.uploads) return { picked: [], scanned: [] };
  const type = p.type;
  let pool;
  if (p.mode === 'recent') pool = await fetchUploads(ch.uploads, { type, want: p.n, scanMax: Math.max(500, p.n) }, onProgress);
  else if (p.mode === 'date') pool = await fetchUploads(ch.uploads, { type, since: p.since, before: p.before, scanMax: 5000 }, onProgress);
  else if (p.mode === 'all') pool = await fetchUploads(ch.uploads, { type, scanMax: 5000 }, onProgress);
  else pool = await fetchUploads(ch.uploads, { type, scanMax: p.pool }, onProgress);
  if (p.mode !== 'top') return { picked: pool, scanned: pool };
  const key = CHANNEL_SORT[p.sort].key;
  return { picked: [...pool].sort((a, b) => (b[key] ?? -1) - (a[key] ?? -1)).slice(0, p.n), scanned: pool };
}

/* ---------------- 지표 계산 ---------------- */

const sum = a => a.reduce((x, y) => x + y, 0);
const mean = a => (a.length ? sum(a) / a.length : null);
function median(a) {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
function stdev(a) {
  if (a.length < 2) return null;
  const m = mean(a);
  return Math.sqrt(sum(a.map(x => (x - m) ** 2)) / (a.length - 1));
}

function channelMetrics(ch, vids, scannedVids = vids, period = null) {
  const views = vids.map(v => v.views);
  const likes = vids.map(v => v.likes || 0);
  const comments = vids.map(v => v.comments || 0);
  const totalV = sum(views);
  const avgViews = mean(views);
  const med = median(views);
  // 업로드 빈도와 최근 업로드는 선정된 영상이 아니라 실제로 훑은 범위 기준으로 센다
  const oldest = scannedVids.length ? Math.min(...scannedVids.map(v => v.publishedAt)) : null;
  const spanStart = period?.since || oldest, spanEnd = Math.min(Date.now(), period?.before || Date.now());
  const spanWeeks = spanStart ? Math.max(1, (spanEnd - spanStart) / (7 * 864e5)) : null;
  return {
    ...ch,
    videos: vids,
    sample: vids.length,
    avgViews,
    medianViews: med,
    maxViews: views.length ? Math.max(...views) : null,
    avgLikes: mean(likes),
    avgComments: mean(comments),
    er: totalV ? (sum(likes) + sum(comments)) / totalV : null,
    likeRate: totalV ? sum(likes) / totalV : null,
    commentRate: totalV ? sum(comments) / totalV : null,
    reach: ch.subs && avgViews != null ? avgViews / ch.subs : null,
    medianReach: ch.subs && med != null ? med / ch.subs : null,
    cv: avgViews ? stdev(views) / avgViews : null,
    hits: med != null ? views.filter(v => v >= med * 2).length : null,
    perWeek: spanWeeks ? scannedVids.length / spanWeeks : null,
    shortsRatio: vids.length ? vids.filter(v => v.isShort).length / vids.length : null,
    avgViewsPerDay: mean(vids.map(v => v.viewsPerDay)),
    avgDuration: mean(vids.map(v => v.duration)),
    lastUpload: scannedVids.length ? new Date(Math.max(...scannedVids.map(v => v.publishedAt))) : null,
    sortKey: null,
  };
}

/* ---------------- 포맷 ---------------- */

const fmt = {
  num: v => (v == null || isNaN(v) ? '-' : Math.round(v).toLocaleString('ko-KR')),
  dec: v => (v == null || isNaN(v) ? '-' : v.toLocaleString('ko-KR', { maximumFractionDigits: 1 })),
  pct: v => (v == null || isNaN(v) ? '-' : (v * 100).toFixed(2) + '%'),
  date: v => (v ? new Date(v).toLocaleDateString('sv-SE') : '-'),
  dur: s => {
    if (!s) return '-';
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(sec).padStart(2, '0');
  },
  // 12분 30초 · 1시간 5분 · 45초
  durKo: s => {
    if (!s) return '-';
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    return [h && `${h}시간`, m && `${m}분`, sec && `${sec}초`].filter(Boolean).join(' ');
  },
  compact: v => {
    if (v == null || isNaN(v)) return '-';
    const a = Math.abs(v);
    const t = x => (x >= 100 ? x.toFixed(0) : x.toFixed(1)).replace(/\.0$/, '');
    if (a >= 1e8) return t(v / 1e8) + '억';
    if (a >= 1e4) return t(v / 1e4) + '만';
    if (a >= 1e3) return t(v / 1e3) + '천';
    return String(Math.round(v));
  },
};

// 엑셀에는 서식 없는 원값을 넣는다
const csvVal = {
  num: v => (v == null || isNaN(v) ? '' : Math.round(v)),
  dec: v => (v == null || isNaN(v) ? '' : Math.round(v * 100) / 100),
  pct: v => (v == null || isNaN(v) ? '' : Math.round(v * 100000) / 1000),
  date: v => (v ? new Date(v).toLocaleDateString('sv-SE') : ''),
  dur: v => v || '',
  text: v => v ?? '',
};

/* ---------------- 테이블 · 엑셀 ---------------- */

// cols: { key, label, type: 'num'|'dec'|'pct'|'date'|'dur'|'text', html?(row), get?(row) }
function renderTable(el, cols, rows, { sortKey = null, dir = -1, onRowClick, rowClass } = {}) {
  const get = (c, r) => (c.get ? c.get(r) : r[c.key]);
  const indexed = rows.map((r, i) => [r, i]);
  const draw = () => {
    let list = indexed;
    if (sortKey) {
      const c = cols.find(x => x.key === sortKey);
      list = [...indexed].sort(([a], [b]) => {
        const x = get(c, a), y = get(c, b);
        if (x == null || x === '') return 1;
        if (y == null || y === '') return -1;
        return (typeof x === 'string' ? x.localeCompare(y, 'ko') : x - y) * dir;
      });
    }
    const groupStart = new Set(cols.map((c, j) => (c.group && cols[j - 1]?.group !== c.group ? j : -1)));
    const head = cols.map((c, j) => {
      const isNum = c.type && c.type !== 'text';
      const arrow = sortKey === c.key ? (dir > 0 ? ' ▲' : ' ▼') : '';
      const gs = groupStart.has(j) ? ' grp-start' : '';
      if (c.sortable === false) return `<th class="${c.cls || ''}${gs}">${c.headHtml ? c.headHtml() : esc(c.label)}</th>`;
      return `<th data-k="${c.key}" class="${isNum ? 'num' : ''} ${c.cls || ''}${gs} ${sortKey === c.key ? 'sorted' : ''}">${esc(c.label)}${arrow}</th>`;
    }).join('');
    // 열 묶음 제목 줄 (같은 group이 이어진 열끼리 합친다)
    let groupRow = '';
    if (cols.some(c => c.group)) {
      const spans = [];
      cols.forEach(c => { const last = spans[spans.length - 1]; if (last && last.g === (c.group || '')) last.n++; else spans.push({ g: c.group || '', n: 1 }); });
      groupRow = `<tr class="group-row">${spans.map((x, j) => `<th colspan="${x.n}" class="${x.g ? 'grp grp-' + j : ''}">${esc(x.g)}</th>`).join('')}</tr>`;
    }
    const body = list.map(([r, i]) => {
      const cls = [onRowClick ? 'clickable' : '', rowClass?.(r) || ''].join(' ');
      const tds = cols.map((c, j) => {
        const isNum = c.type && c.type !== 'text';
        const content = c.html ? c.html(r) : esc(fmt[c.type]?.(get(c, r)) ?? get(c, r));
        return `<td class="${isNum ? 'num' : ''} ${c.cls || ''} ${groupStart.has(j) ? 'grp-start' : ''}">${content}</td>`;
      }).join('');
      return `<tr data-i="${i}" class="${cls}">${tds}</tr>`;
    }).join('');
    el.innerHTML = `<div class="tablewrap"><table class="data${groupRow ? ' grouped' : ''}"><thead>${groupRow}<tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
  };
  el.onclick = e => {
    const th = e.target.closest('th[data-k]');
    if (th) {
      const k = th.dataset.k;
      if (sortKey === k) dir = -dir; else { sortKey = k; dir = cols.find(c => c.key === k).type === 'text' ? 1 : -1; }
      draw();
      return;
    }
    const tr = e.target.closest('tr[data-i]');
    if (tr && onRowClick && !e.target.closest('a, button, input, label')) onRowClick(rows[+tr.dataset.i], tr);
  };
  draw();
  return { sortState: () => ({ sortKey, dir }) };
}

// 표 데이터를 엑셀 시트 하나로: 첫 줄은 열 제목, 숫자는 숫자 칸으로 넣는다
function sheetFrom(name, cols, rows) {
  const header = cols.map(c => (c.type === 'pct' ? `${c.label}(%)` : c.label));
  const data = rows.map(r => cols.map(c => {
    const raw = c.csv ? c.csv(r) : (c.get ? c.get(r) : r[c.key]);
    return c.csv ? raw : (csvVal[c.type || 'text'] || csvVal.text)(raw);
  }));
  const widths = cols.map(c => (c.key === 'text' ? 70 : c.cls === 'title' || c.key === 'url' ? 50 : c.type && c.type !== 'text' ? 12 : 20));
  return { name, rows: [header, ...data], widths, header: true };
}

const crcTable = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
const crc32 = buf => { let c = 0xFFFFFFFF; for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };

// 압축 없이 묶는 최소한의 zip (xlsx는 xml 파일들을 zip으로 묶은 것)
function zipStore(files) {
  const enc = new TextEncoder(), parts = [], central = [];
  let offset = 0;
  for (const [path, text] of files) {
    const name = enc.encode(path), data = enc.encode(text), crc = crc32(data);
    const head = new DataView(new ArrayBuffer(30));
    head.setUint32(0, 0x04034b50, true); head.setUint16(4, 20, true); head.setUint16(6, 0x0800, true);
    head.setUint32(14, crc, true); head.setUint32(18, data.length, true); head.setUint32(22, data.length, true);
    head.setUint16(26, name.length, true);
    parts.push(head, name, data);
    const cd = new DataView(new ArrayBuffer(46));
    cd.setUint32(0, 0x02014b50, true); cd.setUint16(4, 20, true); cd.setUint16(6, 20, true); cd.setUint16(8, 0x0800, true);
    cd.setUint32(16, crc, true); cd.setUint32(20, data.length, true); cd.setUint32(24, data.length, true);
    cd.setUint16(28, name.length, true); cd.setUint32(42, offset, true);
    central.push(cd, name);
    offset += 30 + name.length + data.length;
  }
  const size = central.reduce((n, x) => n + x.byteLength, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
  end.setUint32(12, size, true); end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
}

// sheets: [{ name, rows: 2차원 배열, widths?, header? }] → .xlsx 내려받기
// 글자는 inline 문자열로 넣어서 "="로 시작해도 수식으로 실행되지 않는다
function downloadXLSX(filename, sheets) {
  const x = v => String(v).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
  const colName = i => { let s = ''; for (i++; i; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + ((i - 1) % 26)) + s; return s; };
  const used = new Set();
  const names = sheets.map(s => {
    let n = s.name.replace(/[\\/?*[\]:]/g, ' ').slice(0, 31) || 'Sheet';
    for (let k = 2; used.has(n); k++) n = `${n.slice(0, 28)} ${k}`;
    used.add(n);
    return n;
  });
  const sheetXml = s => {
    const body = s.rows.map((row, r) => `<row r="${r + 1}">${row.map((v, c) => {
      if (v == null || v === '') return '';
      const ref = colName(c) + (r + 1), st = s.header && r === 0 ? ' s="1"' : s.bold?.includes(c) ? ' s="1"' : '';
      return typeof v === 'number' && isFinite(v) ? `<c r="${ref}"${st}><v>${v}</v></c>` : `<c r="${ref}" t="inlineStr"${st}><is><t xml:space="preserve">${x(v)}</t></is></c>`;
    }).join('')}</row>`).join('');
    const cols = s.widths ? `<cols>${s.widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>` : '';
    const freeze = s.header ? '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' : '';
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${freeze}${cols}<sheetData>${body}</sheetData></worksheet>`;
  };
  const files = [
    ['[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>`],
    ['_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'],
    ['xl/workbook.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${names.map((n, i) => `<sheet name="${x(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`],
    ['xl/_rels/workbook.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`],
    ['xl/styles.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>'],
    ...sheets.map((s, i) => [`xl/worksheets/sheet${i + 1}.xml`, sheetXml(s)]),
  ];
  const a = document.createElement('a');
  a.href = URL.createObjectURL(zipStore(files));
  a.download = `${filename.replace(/[\\/:*?"<>|]/g, '_')}_${new Date().toLocaleDateString('sv-SE')}.xlsx`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// 표 하나짜리 엑셀
const downloadTable = (filename, sheetName, cols, rows) => downloadXLSX(filename, [sheetFrom(sheetName, cols, rows)]);

function block(el, { title, sub = '', actions = [] }) {
  el.innerHTML = `
    <div class="card">
      <div class="block-head">
        <div><h3>${esc(title)}</h3>${sub ? `<p class="muted">${sub}</p>` : ''}</div>
      </div>
      ${actions.length ? `<div class="block-actions">${actions.map((a, i) => `<button class="ghost small" data-a="${i}">${esc(a.label)}</button>`).join('')}</div>` : ''}
      <div class="block-body"></div>
    </div>`;
  el.querySelectorAll('[data-a]').forEach(b => { b.onclick = () => actions[+b.dataset.a].run(); });
  return $('.block-body', el);
}

// 네 번째 값(info)을 주면 라벨 옆에 ⓘ 버튼과 안내 창을 단다 (info는 신뢰할 수 있는 고정 HTML만)
let statInfoSeq = 0;
const statCards = items => `<div class="stats">${items.map(([label, value, sub, info]) => {
  const id = info ? `statInfo${++statInfoSeq}` : '';
  const btn = info ? `<span class="info-wrap"><button type="button" class="info-btn info-sm" data-pop="${id}" aria-label="${esc(label)} 해석" aria-expanded="false" aria-controls="${id}">i</button><div id="${id}" class="info-pop align-left" role="dialog" aria-label="${esc(label)} 해석" hidden>${info}</div></span>` : '';
  return `
  <div class="stat"><div class="label">${esc(label)}${btn}</div><div class="value">${esc(value)}</div>${sub ? `<div class="sub">${esc(sub)}</div>` : ''}</div>`;
}).join('')}</div>`;

const CV_INFO = `<b>조회수 편차(CV) 해석</b>
  <table class="info-table">
    <tr><td>0.5 미만</td><td>매우 안정적 (영상 간 조회수 편차 미미)</td></tr>
    <tr><td>0.5 ~ 1.0</td><td>안정적 (일반적인 채널 분포 구간)</td></tr>
    <tr><td>1.0 ~ 2.0</td><td>변동성 높음 (영상별 성과 편차 큼)</td></tr>
    <tr><td>2.0 이상</td><td>변동성 매우 높음 (소수 흥행작에 의한 평균 왜곡 발생, 중앙값 참고 권장)</td></tr>
  </table>
  <small>(※ 쇼츠와 일반 영상이 섞이거나 분석 영상이 10개 미만이면 값이 커질 수 있음)</small>`;

/* ---------------- 공통 컬럼 ---------------- */

const titleCol = { key: 'title', label: '제목', type: 'text', cls: 'title', html: r => `<a href="${esc(r.url)}" target="_blank" rel="noopener">${esc(r.title)}</a>` };
const channelCol = { key: 'title', label: '채널', type: 'text', cls: 'left', html: r => `<div class="chcell">${r.thumb ? `<img src="${esc(r.thumb)}" alt="" loading="lazy">` : ''}<div><a href="${esc(r.url)}" target="_blank" rel="noopener">${esc(r.title)}</a><div class="muted">${esc(r.handle)}</div></div></div>` };
const formatCol = { key: 'format', label: '형식', type: 'text', html: r => `<span class="tag ${r.isLive ? '' : r.isShort ? 'short' : 'long'}" title="${r.shortCheck === '추정' ? '길이·#shorts 기준 추정' : ''}">${esc(r.format)}${r.shortCheck === '추정' ? '*' : ''}</span>` };

// 여러 영상 비교 표 → 단일 영상 분석 탭으로 보내는 버튼 (엑셀에는 넣지 않음)
const singleCol = { key: 'toSingle', label: '자세히', sortable: false, cls: 'nowrap', html: r => `<button type="button" class="ghost small" data-to-single="${esc(r.id)}" title="이 영상을 단일 영상 분석 탭에서 자세히 봅니다">분석 →</button>` };

const videoCols = (withChannel) => [
  titleCol,
  ...(withChannel ? [{ key: 'channelTitle', label: '채널', type: 'text' }, { key: 'subs', label: '구독자', type: 'num' }] : []),
  { key: 'publishedAt', label: '게시일', type: 'date' },
  formatCol,
  { key: 'duration', label: '길이', type: 'dur' },
  { key: 'views', label: '조회수', type: 'num' },
  { key: 'likes', label: '좋아요', type: 'num' },
  { key: 'comments', label: '댓글', type: 'num' },
  { key: 'er', label: '참여율', type: 'pct' },
  { key: 'likeRate', label: '좋아요율', type: 'pct' },
  { key: 'viewsPerDay', label: '일평균 조회수', type: 'num' },
  ...(withChannel ? [{ key: 'reach', label: '구독자 대비 조회율', type: 'pct' }] : []),
];
const videoCsvExtra = [
  { key: 'id', label: '영상ID', type: 'text' },
  { key: 'url', label: 'URL', type: 'text' },
  { key: 'commentRate', label: '댓글율', type: 'pct' },
  { key: 'shortCheck', label: '형식 판별', type: 'text' },
  { key: 'ageDays', label: '게시 후 일수', type: 'num' },
  { key: 'tags', label: '태그', type: 'text' },
];

/* ---------------- 진행 상태 ---------------- */

function setStatus(sel, msg, kind = '') {
  const el = $(sel);
  el.className = 'status-line ' + kind;
  el.innerHTML = kind === 'busy' ? `<span class="spinner"></span>${esc(msg)}` : esc(msg);
}

async function run(btn, statusSel, fn) {
  btn.disabled = true;
  const before = quotaUsed();
  try {
    await fn();
    const used = quotaUsed() - before;
    if ($(statusSel).classList.contains('busy')) setStatus(statusSel, `완료 · 할당량 ${used.toLocaleString()} 사용`, 'ok');
  } catch (e) {
    console.error(e);
    setStatus(statusSel, e.message || String(e), 'error');
    if (e.reason === 'noKey') openKeyModal();
  } finally {
    btn.disabled = false;
  }
}

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove('show'), 2400);
}

/* ---------------- 차트 ---------------- */

const chronological = vids => [...vids].sort((a, b) => a.publishedAt - b.publishedAt);

function viewsChart(vids) {
  const data = chronological(vids);
  if (!data.length) return '';
  const W = 900, H = 240, L = 54, R = 10, T = 12, B = 26;
  const max = Math.max(...data.map(v => v.views), 1);
  const bw = (W - L - R) / data.length;
  const y = v => T + (H - T - B) * (1 - v / max);
  const avg = mean(data.map(v => v.views)), med = median(data.map(v => v.views));
  let svg = '';
  for (let i = 0; i <= 4; i++) {
    const v = (max * i) / 4, yy = y(v);
    svg += `<line class="grid-line" x1="${L}" x2="${W - R}" y1="${yy}" y2="${yy}"/><text class="axis" x="${L - 6}" y="${yy + 4}" text-anchor="end">${fmt.compact(v)}</text>`;
  }
  data.forEach((v, i) => {
    const x = L + i * bw + bw * 0.15, yy = y(v.views);
    // 막대가 얇아도 잡기 쉽도록 칸 전체 높이의 투명한 영역(hit)으로 마우스·터치를 받는다
    svg += `<g class="col" data-i="${i}"><rect class="hit" x="${L + i * bw}" y="${T}" width="${bw}" height="${H - T - B}"/>`
      + `<rect class="bar ${v.isShort ? 'short' : ''}" x="${x}" y="${yy}" width="${Math.max(1, bw * 0.7)}" height="${H - B - yy}"/></g>`;
  });
  svg += `<line class="avg" x1="${L}" x2="${W - R}" y1="${y(avg)}" y2="${y(avg)}"/>`;
  svg += `<line class="med" x1="${L}" x2="${W - R}" y1="${y(med)}" y2="${y(med)}"/>`;
  svg += `<text class="axis" x="${L}" y="${H - 6}">${fmt.date(data[0].publishedAt)}</text>`;
  svg += `<text class="axis" x="${W - R}" y="${H - 6}" text-anchor="end">${fmt.date(data[data.length - 1].publishedAt)}</text>`;
  return `<div class="chart-wrap"><svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="영상별 조회수">${svg}</svg>
    <div class="chart-tip" hidden></div>
    <div class="legend"><span><i class="sw long"></i>일반 영상</span><span><i class="sw short"></i>쇼츠</span>
    <span><i class="ln avg"></i>평균 ${fmt.compact(avg)}</span><span><i class="ln med"></i>중앙값 ${fmt.compact(med)}</span>
    <span>막대에 마우스를 올리면 영상 정보가, 누르면 고정된 창과 영상 링크가 보입니다</span></div></div>`;
}

// 차트 막대의 정보 창: 마우스를 올리면 잠깐 보이고, 누르면 고정되어 링크를 누를 수 있다
function bindChartTips(root, vids) {
  const wrap = $('.chart-wrap', root);
  if (!wrap) return;
  const data = chronological(vids);
  const tip = $('.chart-tip', wrap);
  let pinned = null;

  const show = (i, pin) => {
    const v = data[i];
    wrap.querySelectorAll('.col.active').forEach(c => c.classList.remove('active'));
    const col = wrap.querySelector(`.col[data-i="${i}"]`);
    col.classList.add('active');
    tip.innerHTML = `
      <strong class="tip-title">${esc(v.title)}</strong>
      <div class="tip-meta">${fmt.date(v.publishedAt)} · ${esc(v.format)} · ${fmt.dur(v.duration)}</div>
      <dl class="tip-stats">
        <dt>조회수</dt><dd>${fmt.num(v.views)}</dd>
        <dt>좋아요</dt><dd>${fmt.num(v.likes)}</dd>
        <dt>댓글</dt><dd>${fmt.num(v.comments)}</dd>
        <dt>참여율</dt><dd>${fmt.pct(v.er)}</dd>
        <dt>일평균 조회수</dt><dd>${fmt.num(v.viewsPerDay)}</dd>
      </dl>
      ${pin ? `<a class="tip-link" href="${esc(v.url)}" target="_blank" rel="noopener">YouTube에서 보기 →</a><button type="button" class="tip-close" aria-label="닫기">×</button>` : '<div class="tip-hint">누르면 고정됩니다</div>'}`;
    tip.classList.toggle('pinned', pin);
    tip.hidden = false;
    // 화면이 좁으면 옆에 띄울 자리가 없어 차트 바로 아래에 펼친다
    const narrow = wrap.clientWidth < 560;
    tip.classList.toggle('below', narrow);
    if (narrow) { tip.style.left = tip.style.top = ''; return; }
    // 막대를 가리지 않도록 오른쪽(자리가 없으면 왼쪽) 옆에 띄우고, 높이는 막대 끝에 맞춘다
    const wr = wrap.getBoundingClientRect(), cr = col.querySelector('.hit').getBoundingClientRect(), br = col.querySelector('.bar').getBoundingClientRect();
    const tw = tip.offsetWidth, th = tip.offsetHeight;
    let left = cr.right - wr.left + 8;
    if (left + tw > wr.width - 8) left = cr.left - wr.left - tw - 8;
    left = Math.max(8, left);
    const top = Math.max(8, Math.min(br.top - wr.top - 12, wr.height - th - 8));
    tip.style.left = `${left}px`;
    tip.style.top = `${top}px`;
  };
  const hide = () => {
    tip.hidden = true;
    wrap.querySelectorAll('.col.active').forEach(c => c.classList.remove('active'));
  };

  wrap.addEventListener('pointerover', e => {
    const col = e.target.closest('.col');
    if (col && pinned == null) show(+col.dataset.i, false);
  });
  wrap.addEventListener('mouseleave', () => { if (pinned == null) hide(); });
  wrap.addEventListener('click', e => {
    if (e.target.closest('.tip-close')) { pinned = null; return hide(); }
    if (e.target.closest('.chart-tip')) return;
    const col = e.target.closest('.col');
    if (!col) { pinned = null; return hide(); }
    const i = +col.dataset.i;
    if (pinned === i) { pinned = null; return hide(); }
    pinned = i;
    show(i, true);
  });
  const outside = e => {
    if (!wrap.isConnected) return document.removeEventListener('click', outside);
    if (pinned != null && !wrap.contains(e.target)) { pinned = null; hide(); }
  };
  document.addEventListener('click', outside);
  const esc_ = e => {
    if (!wrap.isConnected) return document.removeEventListener('keydown', esc_);
    if (e.key === 'Escape' && pinned != null) { pinned = null; hide(); }
  };
  document.addEventListener('keydown', esc_);
}

/* ---------------- 검색해서 추가 (채널·영상 탭) ----------------
 * YouTube 검색(100 유닛)으로 후보를 보여 주고, 고른 항목의 주소를 목록 칸 끝에 한 줄로 붙인다.
 */
function initPicker(root, { type, target, toUrl, single = false }) {
  const PAGE = 8;
  const q = $('.picker-q', root), go = $('.picker-go', root), list = $('.picker-list', root), status = $('.picker-status', root);
  const more = document.createElement('button');
  more.type = 'button';
  more.className = 'ghost small picker-more';
  more.hidden = true;
  list.after(more);
  // 검색 1회(100 유닛)에 50개를 받아 두고 8개씩 보여 준다. 다 보여 주면 다음 페이지를 새로 검색한다.
  let items = [], shown = 0, term = '', pageToken = null, busy = false;
  const listed = () => new Set($(target).value.split('\n').map(l => (type === 'channel' ? parseChannel(l).id : parseVideoId(l))).filter(Boolean));
  const draw = () => {
    const have = listed();
    list.innerHTML = items.slice(0, shown).map((it, i) => `
      <li>
        ${it.thumb ? `<img src="${esc(it.thumb)}" alt="" loading="lazy" class="${type === 'channel' ? 'round' : ''}">` : `<span class="ph ${type === 'channel' ? 'round' : ''}"></span>`}
        <div class="picker-info">
          <a href="${esc(it.url)}" target="_blank" rel="noopener" class="picker-title">${esc(it.title)}</a>
          <span class="muted">${esc(it.meta)}</span>
        </div>
        <button type="button" class="ghost small" data-add="${i}" ${have.has(it.id) ? 'disabled' : ''}>${have.has(it.id) ? (single ? '선택됨' : '추가됨') : (single ? '선택' : '+ 추가')}</button>
      </li>`).join('');
    const buffered = shown < items.length;
    more.hidden = !(buffered || pageToken);
    more.textContent = buffered ? `결과 더 보기 (${shown}/${items.length})` : '결과 더 보기 (검색 1회 100 유닛)';
  };
  const fetchPage = async () => {
    const d = await yt('search', { part: 'snippet', type, q: term, maxResults: 50, regionCode: 'KR', relevanceLanguage: 'ko', pageToken: pageToken || undefined });
    pageToken = d.nextPageToken || null;
    const seen = new Set(items.map(it => it.id));
    const ids = d.items.map(i => (type === 'channel' ? i.id.channelId : i.id.videoId)).filter(id => id && !seen.has(id));
    if (type === 'channel') {
      const chs = await fetchChannels(ids);
      items.push(...chs.map(c => ({ id: c.id, url: c.url, title: c.title, thumb: c.thumb, meta: `${c.handle || ''} · 구독자 ${c.subs == null ? '비공개' : fmt.compact(c.subs)} · 영상 ${fmt.num(c.videoCount)}개` })));
    } else {
      const vids = await fetchVideos(ids);
      items.push(...vids.map(v => ({ id: v.id, url: v.url, title: v.title, thumb: v.thumb, meta: `${v.channelTitle} · 길이 ${v.isLive ? '라이브' : fmt.durKo(v.duration)} · ${fmt.date(v.publishedAt)} · 조회수 ${fmt.compact(v.views)}` })));
    }
  };
  const guarded = async (fn, msg) => {
    if (busy) return;
    busy = true; go.disabled = more.disabled = true;
    status.textContent = msg;
    try { await fn(); status.textContent = items.length ? '' : '검색 결과가 없습니다.'; draw(); }
    catch (e) { status.textContent = e.message; if (e.reason === 'noKey') openKeyModal(); }
    finally { busy = false; go.disabled = more.disabled = false; }
  };
  const search = () => {
    term = q.value.trim();
    if (!term) return toast('검색어를 입력해 주세요.');
    items = []; shown = 0; pageToken = null;
    guarded(async () => { await fetchPage(); shown = Math.min(PAGE, items.length); }, '검색 중…');
  };
  more.onclick = () => {
    if (shown < items.length) { shown = Math.min(shown + PAGE, items.length); draw(); return; }
    guarded(async () => { const before = items.length; await fetchPage(); shown = Math.min(before + PAGE, items.length); }, '다음 결과를 검색하는 중…');
  };
  go.onclick = search;
  q.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); search(); } };
  list.onclick = e => {
    const btn = e.target.closest('[data-add]');
    if (!btn) return;
    const it = items[+btn.dataset.add];
    const box = $(target);
    // 한 개만 받는 칸(댓글 분석)은 덮어쓰고, 목록 칸은 끝에 한 줄로 붙인다
    box.value = single ? toUrl(it.id) : (box.value.trim() ? box.value.replace(/\s*$/, '\n') : '') + toUrl(it.id);
    box.dispatchEvent(new Event('input'));
    draw();
    toast(single ? `“${it.title}”을(를) 선택했습니다.` : `“${it.title}”을(를) 목록에 추가했습니다.`);
  };
  $(target).addEventListener('input', () => items.length && draw());
  return { reset() { items = []; shown = 0; pageToken = null; term = ''; q.value = ''; status.textContent = ''; list.innerHTML = ''; more.hidden = true; } };
}

/* ---------------- 비교 막대 차트 (채널·영상 공용) ----------------
 * 항목이 2개 이상일 때만 표 위에 그린다. 지표 하나를 골라 큰 순서로 가로 막대에 값과 함께 보여 준다.
 */
const COMPARE_MAX = 20;

function compareChart(el, items, metrics, { label, link } = {}) {
  if (items.length < 2) { el.innerHTML = ''; return; }
  let key = metrics[0].key, desc = true;
  // 지표에 group이 있으면 묶음(optgroup)으로 나눠 보여준다
  const metricOptions = () => {
    const opt = x => `<option value="${x.key}" ${x.key === key ? 'selected' : ''}>${esc(x.label)}</option>`;
    if (!metrics.some(x => x.group)) return metrics.map(opt).join('');
    return unique(metrics.map(x => x.group)).map(g => `<optgroup label="${esc(g)}">${metrics.filter(x => x.group === g).map(opt).join('')}</optgroup>`).join('');
  };
  const draw = () => {
    const m = metrics.find(x => x.key === key);
    const rows = items.filter(r => r[key] != null).sort((a, b) => (desc ? b[key] - a[key] : a[key] - b[key]));
    const shown = rows.slice(0, COMPARE_MAX);
    const max = Math.max(...shown.map(r => r[key]), 0) || 1;
    el.innerHTML = `
      <div class="compare">
        <div class="compare-head">
          <strong>한눈에 비교</strong>
          <label class="inline">지표
            <select class="compare-metric">${metricOptions()}</select>
          </label>
          <button type="button" class="ghost small compare-order" title="정렬 순서 바꾸기">${desc ? '높은 순 ↓' : '낮은 순 ↑'}</button>
          ${rows.length > COMPARE_MAX ? `<span class="muted">${desc ? '상위' : '하위'} ${COMPARE_MAX}개만 표시</span>` : ''}
        </div>
        <ol class="compare-bars">${shown.map(r => `
          <li>
            <a class="compare-name" href="${esc(link(r))}" target="_blank" rel="noopener" title="${esc(label(r))}">${esc(label(r))}</a>
            <span class="compare-track"><span class="compare-bar" style="width:${Math.max(1, (r[key] / max) * 100).toFixed(1)}%"></span></span>
            <span class="compare-val">${fmt[m.type](r[key])}</span>
          </li>`).join('')}</ol>
      </div>`;
    $('.compare-metric', el).onchange = e => { key = e.target.value; draw(); };
    $('.compare-order', el).onclick = () => { desc = !desc; draw(); };
  };
  draw();
}

const CHANNEL_COMPARE = [
  { key: 'avgViews', label: '평균 조회수', type: 'num' },
  { key: 'medianViews', label: '중앙값 조회수', type: 'num' },
  { key: 'er', label: '참여율', type: 'pct' },
  { key: 'reach', label: '구독자 대비 조회율', type: 'pct' },
  { key: 'avgLikes', label: '평균 좋아요', type: 'num' },
  { key: 'avgComments', label: '평균 댓글', type: 'num' },
  { key: 'perWeek', label: '주간 업로드', type: 'dec' },
];
const VIDEO_COMPARE = [
  { key: 'views', label: '조회수', type: 'num' },
  { key: 'likes', label: '좋아요', type: 'num' },
  { key: 'comments', label: '댓글', type: 'num' },
  { key: 'er', label: '참여율', type: 'pct' },
  { key: 'viewsPerDay', label: '일평균 조회수', type: 'num' },
  { key: 'reach', label: '구독자 대비 조회율', type: 'pct' },
];

/* ---------------- 탭: 채널 분석 ---------------- */

// "상세 설정" 옆에 지금 적용될 분석 방식을 짧게 보여 준다. 기간을 고르면 비어 있는 날짜는 최근 30일로 채운다.
function syncChScope() {
  $('#chVideoOpts').hidden = !$('#chVideoOn').checked;
  if ($('#chModeDate').checked && !$('#chFrom').value && !$('#chTo').value) {
    const today = new Date();
    $('#chTo').value = today.toLocaleDateString('sv-SE');
    $('#chFrom').value = new Date(today - 30 * 864e5).toLocaleDateString('sv-SE');
  }
  $('#chFrom').max = $('#chTo').max = new Date().toLocaleDateString('sv-SE');
  $('#chScopeSummary').textContent = planText(channelPlan());
}

// 분석 영상 유형이 "전체"나 "쇼츠만"일 때 쇼츠 판별 기준 ⓘ 버튼을 보인다
function syncChTypeInfo() {
  const show = $('#chType').value !== 'long';
  $('#chTypeInfoWrap').hidden = !show;
  if (!show) toggleInfo('chTypePop', false);
}

let channelResults = [];

// 채널 자체 지표 (영상 단위 분석을 끄면 이것만 보여 준다)
const channelBaseCols = [
  channelCol,
  { key: 'subs', label: '구독자', type: 'num' },
  { key: 'totalViews', label: '총 조회수', type: 'num' },
  { key: 'videoCount', label: '총 영상', type: 'num' },
  { key: 'lifetimeAvgViews', label: '영상당 평균 조회수(누적)', type: 'num' },
  { key: 'createdAt', label: '개설일', type: 'date' },
  { key: 'ageYears', label: '운영 기간(년)', type: 'dec' },
  { key: 'country', label: '국가', type: 'text' },
];
const channelBaseCsvCols = [
  { key: 'title', label: '채널명', type: 'text' },
  { key: 'handle', label: '핸들', type: 'text' },
  { key: 'id', label: '채널ID', type: 'text' },
  { key: 'url', label: 'URL', type: 'text' },
  ...channelBaseCols.slice(1),
];
const CHANNEL_BASE_COMPARE = [
  { key: 'subs', label: '구독자', type: 'num' },
  { key: 'totalViews', label: '총 조회수', type: 'num' },
  { key: 'videoCount', label: '총 영상', type: 'num' },
  { key: 'lifetimeAvgViews', label: '영상당 평균 조회수(누적)', type: 'num' },
  { key: 'ageYears', label: '운영 기간(년)', type: 'dec' },
];

// 상세 설정을 켠 결과: 채널 전체 값과 분석 범위 영상으로 계산한 값을 열 묶음으로 구분한다
const CH_GROUP = '채널 전체', VID_GROUP = '분석 영상 기준';
const channelCols = [
  channelCol,
  { key: 'subs', label: '구독자', type: 'num', group: CH_GROUP },
  { key: 'totalViews', label: '채널 총 조회수', type: 'num', group: CH_GROUP },
  { key: 'videoCount', label: '채널 총 영상', type: 'num', group: CH_GROUP },
  { key: 'sample', label: '분석 영상', type: 'num' },
  { key: 'avgViews', label: '평균 조회수', type: 'num' },
  { key: 'medianViews', label: '중앙값 조회수', type: 'num' },
  { key: 'avgLikes', label: '평균 좋아요', type: 'num' },
  { key: 'avgComments', label: '평균 댓글', type: 'num' },
  { key: 'er', label: '참여율', type: 'pct' },
  { key: 'reach', label: '구독자 대비 조회율', type: 'pct' },
  { key: 'perWeek', label: '주간 업로드', type: 'dec' },
  { key: 'shortsRatio', label: '쇼츠 비중', type: 'pct' },
  { key: 'lastUpload', label: '최근 업로드', type: 'date' },
].map((c, i) => (i > 3 ? { ...c, group: VID_GROUP } : c));
const channelCsvCols = [
  { key: 'title', label: '채널명', type: 'text' },
  { key: 'handle', label: '핸들', type: 'text' },
  { key: 'id', label: '채널ID', type: 'text' },
  { key: 'url', label: 'URL', type: 'text' },
  { key: 'country', label: '국가', type: 'text' },
  { key: 'createdAt', label: '개설일', type: 'date' },
  ...channelCols.slice(1),
  { key: 'maxViews', label: '최고 조회수', type: 'num' },
  { key: 'medianReach', label: '구독자 대비 조회율(중앙값)', type: 'pct' },
  { key: 'likeRate', label: '좋아요율', type: 'pct' },
  { key: 'commentRate', label: '댓글율', type: 'pct' },
  { key: 'cv', label: '조회수 편차(CV)', type: 'dec', csv: r => (r.cv == null ? '' : r.cv.toFixed(3)) },
  { key: 'hits', label: '히트 영상 수', type: 'num' },
  { key: 'avgViewsPerDay', label: '영상당 일평균 조회수', type: 'num' },
  { key: 'avgDuration', label: '평균 길이(초)', type: 'num' },
  { key: 'lifetimeAvgViews', label: '누적 영상당 평균 조회수', type: 'num' },
];

async function runChannels() {
  const lines = unique($('#chInput').value.split('\n').map(s => s.trim()).filter(Boolean));
  if (!lines.length) return toast('분석할 채널을 입력해 주세요.');
  const plan = channelPlan();
  if (plan.on && plan.mode === 'date' && plan.since && plan.before && plan.since > plan.before) return toast('시작일이 종료일보다 늦습니다.');

  const ids = [], failed = [], results = [];
  let quotaHit = false;
  try {
    for (const [i, line] of lines.entries()) {
      setStatus('#chStatus', `채널 확인 중… (${i + 1}/${lines.length}) ${line}`, 'busy');
      const id = await resolveChannelId(line);
      if (id) ids.push(id); else failed.push(line);
    }
    if (!ids.length) throw new Error('채널을 찾지 못했습니다: ' + failed.join(', '));

    const channels = (await fetchChannels(ids)).map(ch => ({ ...ch, ageYears: ch.createdAt ? (Date.now() - ch.createdAt) / (365.25 * 864e5) : null }));
    if (!plan.on) results.push(...channels);
    else for (const [i, ch] of channels.entries()) {
      const label = `${ch.title} 영상 불러오는 중… (${i + 1}/${channels.length})`;
      setStatus('#chStatus', label, 'busy');
      const progress = (k, scanned) => setStatus('#chStatus', plan.mode === 'recent' ? `${label} ${k}개` : `${label} ${scanned}개 읽는 중`, 'busy');
      const { picked, scanned } = await pickChannelVideos(ch, plan, progress);
      const period = plan.mode === 'date' ? { since: plan.since, before: plan.before } : null;
      results.push({ ...channelMetrics(ch, picked, scanned, period), ageYears: ch.ageYears, plan, sortKey: plan.mode === 'top' ? CHANNEL_SORT[plan.sort].key : null });
    }
  } catch (e) {
    // 도중에 끊긴 채널은 영상이 일부만 모여 지표가 왜곡되므로 넣지 않는다
    if (!isQuotaError(e) || !results.length) throw e;
    quotaHit = true;
  }
  channelResults = results;

  const short = plan.on && (plan.mode === 'recent' || plan.mode === 'top') && results.some(r => r.sample < plan.n);
  const body = block($('#chResult'), {
    title: `채널 비교 (${results.length}개)`,
    sub: [
      plan.on ? planText(plan) : '채널 자체 지표만 비교한 결과입니다. 참여율, 조회수 편차 등 채널별 영상 단위 지표는 “상세 설정”에서 켤 수 있습니다.',
      short ? `영상이 적어 ${plan.n}개보다 적게 분석된 채널이 있습니다` : '',
      plan.on ? '열 제목을 누르면 정렬, 행을 누르면 영상별 상세' : '',
      failed.length ? `찾지 못한 채널: ${esc(failed.join(', '))}` : '',
    ].filter(Boolean).join(' · '),
    actions: plan.on ? [
      { label: '엑셀 다운로드 (채널 요약 + 전체 영상)', run: () => downloadXLSX('채널비교', [sheetFrom('채널 요약', channelCsvCols, channelResults), sheetFrom('전체 영상', [{ key: 'channelTitle', label: '채널', type: 'text' }, ...videoCols(false), ...videoCsvExtra], channelResults.flatMap(c => c.videos))]) },
    ] : [
      { label: '엑셀 다운로드', run: () => downloadTable('채널비교', '채널 요약', channelBaseCsvCols, channelResults) },
    ],
  });
  body.innerHTML = '<div class="cmp"></div><div class="ctbl"></div>';
  compareChart($('.cmp', body), results, plan.on ? [...CHANNEL_COMPARE.map(m => ({ ...m, group: VID_GROUP })), ...CHANNEL_BASE_COMPARE.map(m => ({ ...m, group: CH_GROUP, label: m.key === 'totalViews' || m.key === 'videoCount' ? '채널 ' + m.label : m.label }))] : CHANNEL_BASE_COMPARE, { label: r => r.title, link: r => r.url });
  renderTable($('.ctbl', body), plan.on ? channelCols : channelBaseCols, results, plan.on ? {
    onRowClick: (r, tr) => {
      tr.parentElement.querySelectorAll('tr.selected').forEach(x => x.classList.remove('selected'));
      tr.classList.add('selected');
      showChannelDetail(r);
    },
  } : {});
  $('#chDetail').innerHTML = '';
  if (plan.on && results.length === 1) showChannelDetail(results[0]);
  addRecent('channels', results.length > 1 ? `${results[0].title} 외 ${results.length - 1}개` : results[0].title);
  if (quotaHit) quotaNotice('#chStatus', `채널 ${lines.length}개 중 ${results.length}개까지만 분석했습니다.`);
}

function showChannelDetail(c) {
  const body = block($('#chDetail'), {
    title: c.title,
    sub: `${esc(c.handle)} · 개설 ${fmt.date(c.createdAt)}${c.country ? ' · ' + esc(c.country) : ''} · 분석 영상 ${c.sample}개`,
    actions: [{ label: '이 채널 영상 엑셀 다운로드', run: () => downloadTable(`${c.title}_영상`, '영상', [...videoCols(false), ...videoCsvExtra], c.videos) }],
  });
  body.innerHTML = `<p class="stats-caption"><span class="tag">채널 전체</span> 채널 개설 이후 전체 기준 값입니다.</p>`
    + statCards([
      ['구독자', fmt.compact(c.subs), c.subs == null ? '비공개' : fmt.num(c.subs)],
      ['채널 총 조회수', fmt.compact(c.totalViews), fmt.num(c.totalViews)],
      ['채널 총 영상', `${fmt.num(c.videoCount)}개`, `영상당 평균 ${fmt.compact(c.lifetimeAvgViews)}`],
    ])
    + `<p class="stats-caption"><span class="tag vid">분석 영상 기준</span> ${esc(planText(c.plan).replace(/^영상 지표: /, ''))} (실제 분석 ${fmt.num(c.sample)}개)로 계산한 값입니다.</p>`
    + statCards([
    ['평균 조회수', fmt.compact(c.avgViews), `중앙값 ${fmt.compact(c.medianViews)}`],
    ['구독자 대비 조회율', fmt.pct(c.reach), `중앙값 기준 ${fmt.pct(c.medianReach)}`],
    ['참여율', fmt.pct(c.er), `좋아요 ${fmt.pct(c.likeRate)} · 댓글 ${fmt.pct(c.commentRate)}`],
    ['평균 좋아요 / 댓글', `${fmt.compact(c.avgLikes)} / ${fmt.compact(c.avgComments)}`],
    ['주간 업로드', fmt.dec(c.perWeek) + '개', `최근 ${fmt.date(c.lastUpload)}`],
    ['히트 영상', `${c.hits ?? '-'}개`, '중앙값의 2배 이상'],
    ['조회수 편차(CV)', c.cv == null ? '-' : c.cv.toFixed(2), '낮을수록 성과가 안정적', CV_INFO],
    ['쇼츠 비중', fmt.pct(c.shortsRatio), `평균 길이 ${fmt.dur(Math.round(c.avgDuration || 0))}`],
  ]) + viewsChart(c.videos) + '<div class="vtable"></div>';
  bindChartTips(body, c.videos);
  renderTable($('.vtable', body), videoCols(false), c.videos, c.sortKey ? { sortKey: c.sortKey } : {});
  $('#chDetail').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

/* ---------------- 탭: 여러 영상 비교 ---------------- */

let videoResults = [];

async function attachChannelStats(vids) {
  const chs = await fetchChannels(unique(vids.map(v => v.channelId)));
  const byId = new Map(chs.map(c => [c.id, c]));
  for (const v of vids) {
    v.subs = byId.get(v.channelId)?.subs ?? null;
    v.reach = v.subs ? v.views / v.subs : null;
  }
  return chs;
}

async function runVideos() {
  const lines = $('#vInput').value.split('\n').map(s => s.trim()).filter(Boolean);
  const ids = unique(lines.map(parseVideoId).filter(Boolean));
  const bad = lines.filter(l => !parseVideoId(l));
  if (!ids.length) return toast('영상 URL이나 ID를 입력해 주세요.');

  const vids = [];
  let checked = 0, quotaMsg = '';
  try {
    for (const part of chunk(ids, 50)) {
      setStatus('#vStatus', `영상 ${ids.length}개 조회 중… ${checked}개 완료`, 'busy');
      vids.push(...await fetchVideos(part));
      checked += part.length;
    }
  } catch (e) {
    if (!isQuotaError(e) || !vids.length) throw e;
    quotaMsg = `영상 ${ids.length}개 중 ${checked}개까지만 불러왔습니다. 구독자 수도 불러오지 못했습니다.`;
  }
  if (!quotaMsg) {
    setStatus('#vStatus', '채널 구독자 수 조회 중…', 'busy');
    try { await attachChannelStats(vids); }
    catch (e) {
      if (!isQuotaError(e)) throw e;
      quotaMsg = '영상 지표는 모두 불러왔지만 구독자 수는 불러오지 못했습니다.';
    }
  }
  videoResults = vids;

  const missing = checked - vids.length;
  const tv = sum(vids.map(v => v.views)), tl = sum(vids.map(v => v.likes || 0)), tc = sum(vids.map(v => v.comments || 0));
  const cols = videoCols(true);
  const body = block($('#vResult'), {
    title: `영상 ${vids.length}개`,
    sub: [missing ? `비공개·삭제 등으로 ${missing}개를 불러오지 못했습니다` : '', bad.length ? `인식하지 못한 줄 ${bad.length}개` : ''].filter(Boolean).join(' · '),
    actions: [{ label: '엑셀 다운로드', run: () => downloadTable('영상분석', '영상', [...cols, ...videoCsvExtra], videoResults) }],
  });
  const many = vids.length > 1;
  body.innerHTML = (many ? `<p class="stats-caption"><span class="tag">합산</span> 입력한 영상 ${vids.length}개를 모두 더하거나 평균 낸 값입니다. 영상별 수치는 아래 표에서 볼 수 있습니다.</p>` : '')
    + statCards(many ? [
      ['조회수 합계', fmt.compact(tv), fmt.num(tv)],
      ['좋아요 합계', fmt.compact(tl), fmt.num(tl)],
      ['댓글 합계', fmt.compact(tc), fmt.num(tc)],
      ['영상당 평균 조회수', fmt.compact(mean(vids.map(v => v.views))), `중앙값 ${fmt.compact(median(vids.map(v => v.views)))}`],
      ['전체 참여율', fmt.pct(tv ? (tl + tc) / tv : null), `${vids.length}개 영상 (좋아요+댓글) ÷ 조회수`],
      ['평균 구독자 대비 조회율', fmt.pct(mean(vids.filter(v => v.reach != null).map(v => v.reach))), '영상별 값의 평균'],
    ] : [
      ['조회수', fmt.compact(tv), fmt.num(tv)],
      ['좋아요', fmt.compact(tl), fmt.num(tl)],
      ['댓글', fmt.compact(tc), fmt.num(tc)],
      ['참여율', fmt.pct(tv ? (tl + tc) / tv : null), '(좋아요+댓글) ÷ 조회수'],
      ['일평균 조회수', fmt.num(vids[0]?.viewsPerDay)],
      ['구독자 대비 조회율', fmt.pct(vids[0]?.reach)],
    ]) + '<div class="cmp"></div><div class="vtable"></div>';
  compareChart($('.cmp', body), vids, VIDEO_COMPARE, { label: v => v.title, link: v => v.url });
  renderTable($('.vtable', body), [...cols, singleCol], vids);
  if (quotaMsg) quotaNotice('#vStatus', quotaMsg);
  if (vids.length) addRecent('videos', vids.length > 1 ? `${vids[0].title} 외 ${vids.length - 1}개` : vids[0].title);
}

/* ---------------- 탭: 키워드 검색 ---------------- */

let searchResults = [];

// ⓘ 버튼(data-pop)의 안내 창. 한 번에 하나만 열리고, 바깥을 누르거나 Esc로 닫힌다.
function toggleInfo(popId, open = $('#' + popId).hidden) {
  document.querySelectorAll('.info-btn[data-pop]').forEach(btn => {
    const isThis = btn.dataset.pop === popId, show = isThis && open;
    $('#' + btn.dataset.pop).hidden = !show;
    btn.setAttribute('aria-expanded', String(show));
  });
}
const closeInfos = () => document.querySelectorAll('.info-pop:not([hidden])').forEach(p => toggleInfo(p.id, false));
const toggleCountInfo = open => toggleInfo('sCountPop', open);

// YouTube 검색은 한 검색어당 최대 500건 정도까지만 결과를 준다
const SEARCH_MAX = 500;
function searchCount() {
  if ($('#sCount').value !== 'custom') return +$('#sCount').value;
  const n = Math.round(+$('#sCountCustom').value);
  return n >= 1 ? Math.min(n, SEARCH_MAX) : 0;
}

function updateSearchCost() {
  $('#sCountCustomRow').hidden = $('#sCount').value !== 'custom';
  if ($('#sCountCustomRow').hidden) toggleCountInfo(false);
  const count = searchCount();
  const pages = Math.ceil(count / 50);
  const extra = Math.ceil(count / 50) * ($('#sType').value === 'video' ? 2 : 1);
  const typed = $('#sCount').value === 'custom' ? Math.round(+$('#sCountCustom').value) : 0;
  $('#sCost').textContent = !count
    ? `결과 수를 1~${SEARCH_MAX} 사이로 입력하면 예상 할당량을 보여줍니다.`
    : `예상 할당량: 약 ${(pages * 100 + extra).toLocaleString()} 유닛 (검색 1회 = 100 · 제외·종류 조건으로 빠진 만큼 더 검색하면 늘어남)`
      + (typed > SEARCH_MAX ? ` · YouTube 검색은 최대 ${SEARCH_MAX}건까지라 ${SEARCH_MAX}건으로 검색합니다` : '');
  const isVideo = $('#sType').value === 'video';
  $('#sKind').disabled = !isVideo;
  // 채널 검색에는 영상 제목·태그가 없어 설명·채널명 칸만 쓴다
  ['#sExTitle', '#sExTags'].forEach(s => { $(s).disabled = !isVideo; });
  const custom = $('#sPeriod').value === 'custom';
  $('#sDates').hidden = !custom;
  if (custom && !$('#sTo').value) {
    const today = new Date();
    $('#sTo').value = today.toLocaleDateString('sv-SE');
    $('#sFrom').value = new Date(today - 30 * 864e5).toLocaleDateString('sv-SE');
  }
  $('#sFrom').max = $('#sTo').max = new Date().toLocaleDateString('sv-SE');
}

// 한 번의 검색 조건과 진행 상태. "더 검색"은 여기서 이어서 다음 페이지를 가져온다.
let searchSession = null;

async function runSearch() {
  const q = $('#sQuery').value.trim();
  if (!q) return toast('검색어를 입력해 주세요.');
  const type = $('#sType').value, count = searchCount();
  if (!count) return toast(`결과 수를 1~${SEARCH_MAX} 사이로 입력해 주세요.`);
  // YouTube 검색은 비슷한 말까지 넓게 잡으므로(예: 페이 → 페이커) 위치별 제외 단어로 결과를 거른다
  const words = sel => unique($(sel).value.split(',').map(s => norm(s).trim()).filter(Boolean));
  const ex = {
    title: words('#sExTitle'),
    desc: words('#sExDesc'),
    tags: type === 'video' ? words('#sExTags') : [],
    channel: words('#sExChannel'),
  };
  const hasAny = (text, list) => list.length > 0 && list.some(w => norm(text).includes(w));
  // YouTube의 -단어 연산자는 제목·설명·태그 어디에 있든 빼므로, 세 칸 모두에 넣은 단어만 보내 검색 낭비를 줄인다
  const everywhere = type === 'video'
    ? ex.title.filter(w => ex.desc.includes(w) && ex.tags.includes(w))
    : [];
  // 쉼표로 나눈 검색어는 "하나라도 포함"(YouTube의 | 연산자)으로 보낸다
  const orQuery = q.split(/[,|]/).map(s => s.trim()).filter(Boolean).join(' | ');
  const apiQuery = orQuery + everywhere.map(w => ` -${/\s/.test(w) ? `"${w}"` : w}`).join('');
  const excludeCount = ex.title.length + ex.desc.length + ex.tags.length + ex.channel.length;
  const period = $('#sPeriod').value, kind = $('#sKind').value, order = $('#sOrder').value;
  let publishedAfter, publishedBefore;
  if (period === 'custom') {
    const from = $('#sFrom').value, to = $('#sTo').value;
    if (!from && !to) return toast('기간을 입력해 주세요.');
    if (from && to && from > to) return toast('시작일이 종료일보다 늦습니다.');
    // 입력한 날짜는 내 시간대 기준 하루 전체로 본다
    if (from) publishedAfter = new Date(`${from}T00:00:00`).toISOString();
    if (to) publishedBefore = new Date(`${to}T23:59:59.999`).toISOString();
  } else if (period) {
    // "최근 N일"은 N일 전 날짜의 0시(내 시간대)부터 지금까지로 본다
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    start.setDate(start.getDate() - +period);
    publishedAfter = start.toISOString();
  }

  const session = {
    q, type, kind, terms: q.split(/[,|]/).map(t => t.trim()).filter(Boolean),
    params: {
      part: 'snippet', type, q: apiQuery,
      order,
      regionCode: $('#sRegion').value,
      relevanceLanguage: $('#sRegion').value === 'KR' ? 'ko' : undefined,
      publishedAfter,
      publishedBefore,
      // 쇼츠 필터가 없어 쇼츠만 찾을 땐 4분 미만으로 후보를 좁히고, 아래에서 쇼츠 판별로 다시 거른다
      videoDuration: type === 'video' && kind === 'short' ? 'short' : undefined,
    },
    filtering: excludeCount > 0 || (type === 'video' && kind !== 'all'),
    keep: type === 'video'
      ? v => (hasAny(v.title, ex.title) || hasAny(v.description, ex.desc) || hasAny(v.tags, ex.tags) || hasAny(v.channelTitle, ex.channel) ? 'excluded'
        : kind !== 'all' && (kind === 'short') !== v.isShort ? 'kind' : 'ok')
      : c => (hasAny(c.description, ex.desc) || hasAny(`${c.title} ${c.handle}`, ex.channel) ? 'excluded' : 'ok'),
    results: [],
    seen: new Set(),      // 이미 받은 결과(직접 삭제한 것 포함)는 다시 가져오지 않는다
    buffer: [],           // 받아 놓고 아직 쓰지 않은 결과 (다음 "더 검색" 때 먼저 쓴다)
    pageToken: undefined,
    started: false,
    dropped: 0, kindDropped: 0, removed: 0,
    undo: [],             // 삭제 취소용: [{ item, index }]
    sel: new Set(),       // 보내기용으로 체크한 결과 id
    sort: {},
  };
  const { quotaMsg } = await searchMore(session, count);
  if (!session.results.length) {
    if (quotaMsg) throw new ApiError(explainError(403, { errors: [{ reason: 'quotaExceeded' }] }), 'quotaExceeded');
    setStatus('#sStatus', '조건에 맞는 검색 결과가 없습니다.', '');
    $('#sResult').innerHTML = '';
    return;
  }
  searchSession = session;
  renderSearch();
  addRecent('search', `“${q}” ${type === 'video' ? '영상' : '채널'} 검색`);
  if (quotaMsg) quotaNotice('#sStatus', quotaMsg);
}

// 조건에 맞는 결과를 n건 더 모은다. 제외·종류 조건으로 빠진 만큼 다음 페이지에서 채우되,
// 검색 1회가 100 유닛이라 조건이 너무 좁을 때 할당량을 다 쓰지 않도록 추가 검색은 3페이지까지만 한다.
async function searchMore(session, n) {
  const added = [];
  const take = it => {
    session.seen.add(it.id);
    const r = session.keep(it);
    if (r === 'excluded') session.dropped++;
    else if (r === 'kind') session.kindDropped++;
    else added.push(it);
  };
  while (session.buffer.length && added.length < n) take(session.buffer.shift());
  const maxPages = Math.ceil(n / 50) + (session.filtering ? 3 : 0);
  let pages = 0, quotaMsg = '';
  try {
    while (added.length < n && pages < maxPages && (!session.started || session.pageToken)) {
      setStatus('#sStatus', `검색 중… ${added.length}/${n}건`, 'busy');
      const want = session.filtering ? 50 : Math.min(50, n - added.length);
      const d = await yt('search', { ...session.params, maxResults: want, pageToken: session.pageToken });
      session.started = true;
      pages++;
      session.pageToken = d.nextPageToken;
      const ids = d.items.map(i => (session.type === 'video' ? i.id.videoId : i.id.channelId)).filter(id => id && !session.seen.has(id));
      ids.forEach(id => session.seen.add(id));
      if (!ids.length) continue;
      const items = session.type === 'video' ? await fetchVideos(ids) : await fetchChannels(ids);
      for (const it of items) {
        if (added.length < n) take(it); else session.buffer.push(it);
      }
    }
  } catch (e) {
    if (!isQuotaError(e)) throw e;
    quotaMsg = `${n}건 중 ${added.length}건까지만 검색했습니다.`;
  }
  if (session.type === 'video' && added.length && !quotaMsg) {
    setStatus('#sStatus', '구독자 수 불러오는 중…', 'busy');
    try { await attachChannelStats(added); }
    catch (e) {
      if (!isQuotaError(e)) throw e;
      quotaMsg = '검색 결과는 불러왔지만 구독자 수는 불러오지 못했습니다.';
    }
  }
  session.results.push(...added);
  session.shortfall = !quotaMsg && added.length < n;
  return { added: added.length, quotaMsg };
}

const searchChannelCols = [
  channelCol,
  { key: 'subs', label: '구독자', type: 'num' },
  { key: 'totalViews', label: '총 조회수', type: 'num' },
  { key: 'videoCount', label: '총 영상', type: 'num' },
  { key: 'lifetimeAvgViews', label: '영상당 평균 조회수(누적)', type: 'num' },
  { key: 'createdAt', label: '개설일', type: 'date' },
  { key: 'country', label: '국가', type: 'text' },
];
// 표에서 체크한 행만 골라 보내기. sel은 고른 id를 담는 Set (정렬·다시 그리기에도 유지)
const selectCol = (sel, list) => ({
  key: '_sel', label: '선택', type: 'text', sortable: false, cls: 'sel',
  headHtml: () => {
    const n = list().filter(r => sel.has(r.id)).length;
    return `<label class="sel-box" title="전체 선택/해제"><input type="checkbox" class="sel-all" aria-label="전체 선택" ${n && n === list().length ? 'checked' : ''} data-partial="${n > 0 && n < list().length ? 1 : ''}"></label>`;
  },
  html: r => `<label class="sel-box"><input type="checkbox" class="sel-one" data-sel="${esc(r.id)}" aria-label="선택" ${sel.has(r.id) ? 'checked' : ''}></label>`,
});

function bindSelect(tableEl, sel, list, onChange) {
  const syncHead = () => {
    const all = $('.sel-all', tableEl);
    if (!all) return;
    const n = list().filter(r => sel.has(r.id)).length;
    all.checked = n > 0 && n === list().length;
    all.indeterminate = n > 0 && n < list().length;
  };
  tableEl.addEventListener('change', e => {
    if (e.target.matches('.sel-one')) {
      if (e.target.checked) sel.add(e.target.dataset.sel); else sel.delete(e.target.dataset.sel);
    } else if (e.target.matches('.sel-all')) {
      const on = e.target.checked;
      list().forEach(r => (on ? sel.add(r.id) : sel.delete(r.id)));
      tableEl.querySelectorAll('.sel-one').forEach(c => { c.checked = on; });
    } else return;
    syncHead();
    onChange();
  });
  // 정렬로 표를 다시 그리면 머리 체크박스의 '일부 선택' 상태를 다시 맞춘다
  new MutationObserver(syncHead).observe(tableEl, { childList: true });
  syncHead();
}

// 고른 게 있으면 고른 것만, 없으면 전체
const picked = (list, sel) => { const p = list.filter(r => sel.has(r.id)); return p.length ? p : list; };
const pickLabel = (list, sel, unit) => { const n = list.filter(r => sel.has(r.id)).length; return n ? `선택한 ${unit} ${n}개` : `전체 ${unit} ${list.length}개`; };

const deleteCol = {
  key: '_del', label: '삭제', type: 'text', sortable: false, cls: 'del',
  html: r => `<button type="button" class="row-del" data-del="${esc(r.id)}" title="목록에서 삭제" aria-label="목록에서 삭제">×</button>`,
};

// 쉼표로 여러 키워드를 검색했을 때만, 키워드마다 그 말이 들어간 결과끼리 묶어 비교한다
function keywordCompare(s) {
  if (s.terms.length < 2) return '';
  const isVideo = s.type === 'video';
  const rows = s.terms.map(term => {
    const t = norm(term);
    const hit = s.results.filter(r => norm(`${r.title} ${r.description || ''} ${r.tags || ''} ${r.handle || ''}`).includes(t));
    const views = hit.map(r => (isVideo ? r.views : r.subs)).filter(v => v != null);
    const er = isVideo ? (() => { const tv = sum(hit.map(r => r.views)); return tv ? sum(hit.map(r => (r.likes || 0) + (r.comments || 0))) / tv : null; })() : null;
    return { term, n: hit.length, avg: mean(views), med: median(views), er };
  });
  const maxAvg = Math.max(...rows.map(r => r.avg || 0), 1);
  return `
    <div class="compare kw-compare">
      <div class="compare-head"><strong>키워드별 비교</strong><span class="muted">제목·설명·태그에 그 키워드가 들어간 결과끼리 묶은 값 (한 결과가 여러 키워드에 들어갈 수 있음)</span></div>
      <table class="plain kw-table">
        <thead><tr><th>키워드</th><th class="num">결과 수</th><th>${isVideo ? '평균 조회수' : '평균 구독자'}</th><th class="num">${isVideo ? '중앙값 조회수' : '중앙값 구독자'}</th>${isVideo ? '<th class="num">참여율</th>' : ''}</tr></thead>
        <tbody>${rows.map(r => `<tr>
          <td><strong>${esc(r.term)}</strong></td>
          <td class="num">${fmt.num(r.n)}</td>
          <td><span class="kw-bar"><span class="compare-bar" style="width:${r.avg ? Math.max(2, (r.avg / maxAvg) * 100).toFixed(1) : 0}%"></span></span><span class="compare-val">${fmt.num(r.avg)}</span></td>
          <td class="num">${fmt.num(r.med)}</td>
          ${isVideo ? `<td class="num">${fmt.pct(r.er)}</td>` : ''}
        </tr>`).join('')}</tbody>
      </table>
    </div>`;
}

function renderSearch() {
  const s = searchSession;
  const list = s.results;
  searchResults = list;
  const isVideo = s.type === 'video';
  const cols = isVideo ? videoCols(true) : searchChannelCols;
  const exhausted = s.started && !s.pageToken && !s.buffer.length;
  const notes = [
    s.dropped ? `제외 단어가 들어간 ${s.dropped}건` : '',
    s.kindDropped ? `${s.kind === 'short' ? '쇼츠' : '일반 영상'}가 아닌 ${s.kindDropped}건` : '',
  ].filter(Boolean);
  const sub = [
    notes.length ? `${notes.join(', ')}을 빼고 다시 채웠습니다` : '',
    s.removed ? `직접 삭제한 ${s.removed}건` : '',
    exhausted ? '더 이상 검색 결과가 없습니다' : s.shortfall ? '조건에 맞는 결과가 적어 요청한 수보다 적게 찾았습니다' : '',
    isVideo ? '' : '정확한 최근 성과는 “채널 비교·분석으로 보내기” 후 확인하세요.',
  ].filter(Boolean).join(' · ');
  const csvCols = isVideo
    ? [...cols, ...videoCsvExtra]
    : [{ key: 'title', label: '채널명', type: 'text' }, { key: 'handle', label: '핸들', type: 'text' }, { key: 'id', label: '채널ID', type: 'text' }, { key: 'url', label: 'URL', type: 'text' }, ...cols.slice(1)];
  const body = block($('#sResult'), {
    title: `“${s.q}” ${isVideo ? '영상' : '채널'} 검색 결과 ${list.length}건`,
    sub,
    actions: [
      ...(isVideo ? [
        { label: '여러 영상 비교로 보내기', run: () => sendToVideos(picked(list, s.sel).map(v => v.id)) },
        { label: '채널 비교·분석으로 보내기', run: () => sendToChannels(picked(list, s.sel).map(v => v.channelId)) },
      ] : [
        { label: '채널 비교·분석으로 보내기', run: () => sendToChannels(picked(list, s.sel).map(c => c.id)) },
      ]),
      { label: '엑셀 다운로드', run: () => downloadTable(`${isVideo ? '검색' : '채널검색'}_${s.q}`, '검색 결과', csvCols, list) },
    ],
  });
  body.innerHTML = `
    <div class="more-bar">
      <label class="inline">결과
        <select id="sMoreN"><option>10</option><option selected>25</option><option>50</option></select>
        건 <button type="button" id="sMore" class="ghost small" ${exhausted ? 'disabled' : ''}>더 검색하기</button>
      </label>
      <span class="muted">${exhausted ? '더 가져올 결과가 없습니다' : '이미 받은 결과와 삭제한 결과는 다시 나오지 않습니다 · 검색 1회 100 유닛'}</span>
    </div>
    ${keywordCompare(s)}
    <div class="undo-bar">
      <button type="button" id="sUndo" class="ghost small" ${s.undo.length ? '' : 'disabled'}>↶ 삭제 취소${s.undo.length ? ` (${s.undo.length})` : ''}</button>
      <span class="muted">${s.undo.length ? '마지막으로 삭제한 결과부터 되돌립니다' : '표 왼쪽 × 버튼으로 결과를 삭제할 수 있습니다'}</span>
    </div>
    <div class="stable"></div>`;
  const tableEl = $('.stable', body);
  const table = renderTable(tableEl, [selectCol(s.sel, () => list), deleteCol, ...cols], list, s.sort);
  const card = $('#sResult .card');
  const syncLabels = () => {
    if (isVideo) {
      const what = pickLabel(list, s.sel, '영상');
      $('[data-a="0"]', card).textContent = `${what} → 여러 영상 비교로 보내기`;
      $('[data-a="1"]', card).textContent = `${what}의 채널 → 채널 비교·분석으로 보내기`;
    } else {
      $('[data-a="0"]', card).textContent = `${pickLabel(list, s.sel, '채널')} → 채널 비교·분석으로 보내기`;
    }
  };
  bindSelect(tableEl, s.sel, () => list, syncLabels);
  syncLabels();
  tableEl.addEventListener('click', e => {
    const btn = e.target.closest('[data-del]');
    if (!btn) return;
    s.sort = table.sortState();
    const index = s.results.findIndex(r => r.id === btn.dataset.del);
    if (index < 0) return;
    s.undo.push({ item: s.results[index], index });
    s.results.splice(index, 1);
    s.sel.delete(btn.dataset.del);
    s.removed++;
    renderSearch();
  });
  $('#sUndo', body).onclick = () => {
    const last = s.undo.pop();
    if (!last) return;
    s.sort = table.sortState();
    s.results.splice(Math.min(last.index, s.results.length), 0, last.item);
    s.removed--;
    renderSearch();
  };
  $('#sMore', body).onclick = () => run($('#sMore', body), '#sStatus', async () => {
    s.sort = table.sortState();
    const n = +$('#sMoreN', body).value;
    const { added, quotaMsg } = await searchMore(s, n);
    renderSearch();
    if (quotaMsg) return added ? quotaNotice('#sStatus', quotaMsg) : setStatus('#sStatus', explainError(403, { errors: [{ reason: 'quotaExceeded' }] }), 'error');
    setStatus('#sStatus', added ? `${added}건을 더 찾았습니다.` : '조건에 맞는 결과를 더 찾지 못했습니다.', added ? 'ok' : '');
  });
}

function sendToChannels(ids) {
  $('#chInput').value = unique(ids).join('\n');
  switchTab('channels');
  toast(`채널 ${unique(ids).length}개를 입력했습니다. “분석하기”를 눌러 주세요.`);
}

function sendToVideos(ids) {
  $('#vInput').value = unique(ids).map(id => `https://www.youtube.com/watch?v=${id}`).join('\n');
  switchTab('videos');
  toast(`영상 ${unique(ids).length}개를 입력했습니다. “분석하기”를 눌러 주세요.`);
}

/* ---------------- 홈: 지금 인기 영상 ---------------- */

let trendData = null;

async function runTrending() {
  const regionCode = $('#trRegion').value, cat = $('#trCategory').value, want = +$('#trCount').value;
  const vids = [];
  let pageToken, quotaMsg = '';
  try {
    do {
      setStatus('#trStatus', `인기 영상 불러오는 중… ${vids.length}개`, 'busy');
      const d = await yt('videos', { part: 'snippet,statistics,contentDetails,player', chart: 'mostPopular', regionCode, videoCategoryId: cat, maxResults: 50, maxWidth: 1000, pageToken });
      vids.push(...d.items.map(normVideo));
      pageToken = d.nextPageToken;
    } while (pageToken && vids.length < want);
  } catch (e) {
    if (!isQuotaError(e) || !vids.length) throw e;
    quotaMsg = `${vids.length}위까지만 불러왔습니다.`;
  }
  if (!vids.length) throw new Error('불러올 인기 영상이 없습니다. 다른 국가나 카테고리를 골라 주세요.');
  const list = vids.slice(0, want).map((v, i) => ({ ...v, rank: i + 1 }));
  if (!quotaMsg) {
    setStatus('#trStatus', '채널 구독자 수 조회 중…', 'busy');
    try { await attachChannelStats(list); }
    catch (e) { if (!isQuotaError(e)) throw e; quotaMsg = '순위는 모두 불러왔지만 구독자 수는 불러오지 못했습니다.'; }
  }
  trendData = {
    list,
    sel: new Set(),
    region: $('#trRegion').selectedOptions[0].textContent,
    category: $('#trCategory').selectedOptions[0].textContent,
    at: new Date(),
  };
  renderTrending();
  if (quotaMsg) quotaNotice('#trStatus', quotaMsg);
}

function renderTrending() {
  if (!trendData) return;
  const { list, region, category, at, sel } = trendData;
  const cols = [{ key: 'rank', label: '순위', type: 'num' }, ...videoCols(true)];
  const views = list.map(v => v.views);
  const tv = sum(views);
  const shorts = list.filter(v => v.isShort).length;
  const body = block($('#trResult'), {
    title: `${region} · ${category} 인기 영상 ${list.length}위`,
    sub: `${at.toLocaleString('ko-KR', { month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' })} 기준 · 열 제목을 누르면 정렬`,
    actions: [
      { label: '엑셀 다운로드', run: () => downloadXLSX(`인기영상_${region}_${category}`, [
        { name: '조건', rows: [['항목', '내용'], ['국가', region], ['카테고리', category], ['순위 수', list.length], ['불러온 시각', at.toLocaleString('sv-SE')]], widths: [16, 30], header: true },
        sheetFrom('인기 영상', [...cols, ...videoCsvExtra], list),
      ]) },
      { label: '여러 영상 비교로 보내기', run: () => sendToVideos(picked(list, sel).map(v => v.id)) },
      { label: '채널 비교·분석으로 보내기', run: () => sendToChannels(picked(list, sel).map(v => v.channelId)) },
    ],
  });
  const card = $('#trResult .card');
  const syncLabels = () => {
    const what = pickLabel(list, sel, '영상');
    $('[data-a="1"]', card).textContent = `${what} → 여러 영상 비교로 보내기`;
    $('[data-a="2"]', card).textContent = `${what}의 채널 → 채널 비교·분석으로 보내기`;
  };
  body.innerHTML = statCards([
    ['평균 조회수', fmt.compact(mean(views)), `중앙값 ${fmt.compact(median(views))}`],
    ['전체 참여율', fmt.pct(tv ? sum(list.map(v => (v.likes || 0) + (v.comments || 0))) / tv : null), '(좋아요+댓글) ÷ 조회수'],
    ['쇼츠 비중', fmt.pct(list.length ? shorts / list.length : null), `쇼츠 ${shorts}개 · 일반 영상 ${list.length - shorts}개`],
    ['게시 후 경과', `${fmt.dec(median(list.map(v => v.ageDays)))}일`, '중앙값'],
    ['채널 수', `${unique(list.map(v => v.channelId)).length}개`, '순위에 오른 서로 다른 채널'],
  ]) + '<div class="trtbl"></div>';
  const tableEl = $('.trtbl', body);
  renderTable(tableEl, [selectCol(sel, () => list), ...cols], list, { sortKey: 'rank', dir: 1 });
  bindSelect(tableEl, sel, () => list, syncLabels);
  syncLabels();
}

/* ---------------- 탭: 댓글 수집 ---------------- */

let commentData = { video: null, comments: [] };

const STOPWORDS = new Set(('그리고 그래서 그런데 근데 하지만 그냥 진짜 정말 너무 완전 이거 저거 그거 이건 저건 그건 이게 그게 저게 여기 거기 저는 제가 나는 내가 우리 이런 저런 그런 있는 없는 하는 해서 하고 같아요 같은 있어요 합니다 입니다 ' +
  'the and to is of a in it this that for you i my me so are was be on with just not but have its your').split(' '));

const tokenize = t => norm(t).split(/[^\p{L}\p{N}]+/u);

function topWords(texts, limit = 40) {
  const freq = new Map();
  for (const t of texts) {
    const seen = new Set();
    for (const w of tokenize(t)) {
      if (w.length < 2 || STOPWORDS.has(w) || /^[ㅋㅎㅠㅜ]+$/.test(w) || /^\d+$/.test(w) || seen.has(w)) continue;
      seen.add(w);
      freq.set(w, (freq.get(w) || 0) + 1);
    }
  }
  return [...freq].sort((a, b) => b[1] - a[1]).slice(0, limit);
}

async function runComments() {
  const id = parseVideoId($('#oVideo').value);
  if (!id) return toast('영상 URL이나 ID를 입력해 주세요.');
  const all = $('#cMax').value === 'all';
  const max = all ? Infinity : +$('#cMax').value, order = $('#cOrder').value;

  setStatus('#cStatus', '영상 정보 확인 중…', 'busy');
  const [video] = await fetchVideos([id]);
  if (!video) throw new Error('영상을 찾을 수 없습니다.');
  setSingleVideo(video);
  // 댓글 100개당 1 유닛이라 댓글이 아주 많은 영상은 전체 수집 전에 확인을 받는다 (댓글 수에는 답글도 포함돼 실제보다 크게 잡힌다)
  const estimate = Math.ceil((video.comments || 0) / 100);
  if (all && estimate > 200 && !confirm(`이 영상은 댓글이 약 ${fmt.num(video.comments)}개라 전체 수집에 할당량이 최대 ${fmt.num(estimate)} 유닛 정도 쓰일 수 있습니다. 계속할까요?`)) {
    setStatus('#cStatus', '댓글 수집을 취소했습니다.', '');
    return;
  }

  const comments = [];
  let pageToken, quotaHit = false;
  try {
    do {
      setStatus('#cStatus', `댓글 수집 중… ${comments.length.toLocaleString()}개`, 'busy');
      const d = await yt('commentThreads', { part: 'snippet', videoId: id, maxResults: 100, order, textFormat: 'plainText', pageToken });
      for (const it of d.items) {
        const s = it.snippet.topLevelComment.snippet;
        comments.push({
          id: it.id,
          author: s.authorDisplayName,
          authorUrl: s.authorChannelUrl,
          text: s.textOriginal ?? s.textDisplay ?? '',
          likes: s.likeCount || 0,
          replies: it.snippet.totalReplyCount || 0,
          publishedAt: new Date(s.publishedAt),
          edited: s.updatedAt !== s.publishedAt,
        });
      }
      pageToken = d.nextPageToken;
    } while (pageToken && comments.length < max);
  } catch (e) {
    if (!isQuotaError(e) || !comments.length) throw e;
    quotaHit = true;
  }

  aiStop();
  commentData = { video, comments: comments.slice(0, max), filter: null, order };
  renderComments();
  if (quotaHit) quotaNotice('#cStatus', `댓글 ${fmt.num(comments.length)}개까지만 수집했습니다.`);
  addRecent('single', video.title);
}

const filterLabel = f => ({
  word: `“${f.value}” 포함`,
  kw: `“${f.value}” 언급`,
  sent: `AI 감성 “${f.value}”`,
  asp: `속성 “${f.value}” 언급`,
  pw: `긍정어 “${f.value}”`,
  nw: `부정어 “${f.value}”`,
  ad: '광고 언급',
}[f.kind] || '');

function renderComments() {
  const { video, comments } = commentData;
  if (!video) return;
  const keywords = $('#cKeywords').value.split(',').map(s => s.trim()).filter(Boolean);
  const lower = comments.map(c => norm(c.text));
  const mentions = keywords.map(k => {
    const kl = norm(k);
    const n = lower.filter(t => t.includes(kl)).length;
    return [k, n];
  });

  const cols = [
    { key: 'author', label: '작성자', type: 'text', html: r => r.authorUrl ? `<a href="${esc(r.authorUrl)}" target="_blank" rel="noopener">${esc(r.author)}</a>` : esc(r.author) },
    { key: 'text', label: '댓글', type: 'text', cls: 'text' },
    { key: 'likes', label: '좋아요', type: 'num' },
    { key: 'replies', label: '답글', type: 'num' },
    { key: 'publishedAt', label: '작성일', type: 'date' },
  ];
  const hasAi = comments.some(c => c.ai);
  const tableCols = hasAi ? [...cols.slice(0, 2), ...aiCols, ...cols.slice(2)] : cols;
  const csvCols = [
    ...cols.slice(0, 2),
    ...(hasAi ? aiCsvCols : []),
    ...keywords.map(k => ({ key: 'kw_' + k, label: `언급:${k}`, type: 'text', csv: r => (norm(r.text).includes(norm(k)) ? 1 : 0) })),
    ...cols.slice(2),
    { key: 'authorUrl', label: '작성자 채널', type: 'text' },
    { key: 'id', label: '댓글ID', type: 'text' },
  ];

  const body = block($('#cResult'), {
    title: `댓글 ${fmt.num(comments.length)}개`,
    sub: `전체 댓글 ${fmt.num(video.comments)}개(답글 포함) 중 ${fmt.num(comments.length)}개 수집${{ relevance: ' · 인기순', time: ' · 최신순' }[commentData.order] || ''}`,
    actions: [{ label: '엑셀 다운로드', run: () => download(true) }, { label: '전체 다운로드', run: () => download(false) }],
  });
  // 필터를 걸면 첫 버튼이 "필터 결과만" 버튼으로 바뀌고, 옆에 전체 다운로드 버튼이 생긴다
  const syncDownload = () => {
    const f = commentData.filter, [main, all] = document.querySelectorAll('#cResult .block-actions [data-a]');
    if (!main) return;
    main.classList.toggle('dl-filtered', !!f);
    main.textContent = f ? `${filterLabel(f)} 댓글 ${fmt.num(visible().length)}개만 엑셀 다운로드` : `엑셀 다운로드 · 전체 ${fmt.num(comments.length)}개`;
    all.hidden = !f;
    all.textContent = `전체 ${fmt.num(comments.length)}개 다운로드`;
  };
  function download(useFilter) {
        const f = useFilter ? commentData.filter : null, rows = f ? visible() : comments;
        const orderName = { relevance: '인기순', time: '최신순' }[commentData.order] || '';
        const info = [
          ['항목', '내용'],
          ['영상 제목', video.title],
          ['영상 URL', video.url],
          ['채널', video.channelTitle],
          ['채널 URL', `https://www.youtube.com/channel/${video.channelId}`],
          ['게시일', csvVal.date(video.publishedAt)],
          ['길이', fmt.dur(video.duration)],
          ['조회수', video.views ?? ''],
          ['좋아요', video.likes ?? ''],
          ['댓글 수(답글 포함)', video.comments ?? ''],
          ['수집 댓글 수', comments.length],
          ...(orderName ? [['수집 순서', orderName]] : []),
          ...(f ? [['필터', `${filterLabel(f)} 댓글 ${rows.length}개만`]] : []),
          ...(keywords.length ? [['언급 키워드', keywords.join(', ')]] : []),
          ['내려받은 날짜', new Date().toLocaleString('sv-SE')],
        ];
        const name = (video.title || video.id).replace(/\s+/g, ' ').trim().slice(0, 80);
        downloadXLSX(`${name}_댓글${f ? '_' + (f.kind === 'ad' ? '광고언급' : f.value) : ''}`, [
          { name: '영상 정보', rows: info, widths: [20, 80], header: true },
          sheetFrom('댓글', csvCols, rows),
          ...aiSheets(),
        ]);
  }

  // 단어(토큰 일치) 또는 언급 키워드(부분 일치)로 댓글 거르기. 자주 쓰인 단어의 개수와 같은 기준이다.
  const tokenSets = comments.map(c => new Set(tokenize(c.text)));
  const matches = (f, i) => {
    const a = comments[i].ai;
    switch (f.kind) {
      case 'word': return tokenSets[i].has(f.value);
      case 'kw': return lower[i].includes(norm(f.value));
      case 'sent': return a?.s === f.value;
      case 'asp': return !!a && a.aspects.some(x => aspName(x.a) === f.value);
      case 'pw': return !!a && a.pos.some(w => cleanWord(w) === f.value);
      case 'nw': return !!a && a.neg.some(w => cleanWord(w) === f.value);
      case 'ad': return !!a?.ad;
      default: return true;
    }
  };
  const visible = () => {
    const f = commentData.filter;
    return f ? comments.filter((_, i) => matches(f, i)) : comments;
  };
  if (commentData.filter?.kind === 'kw' && !keywords.includes(commentData.filter.value)) commentData.filter = null;
  if (['sent', 'asp', 'pw', 'nw', 'ad'].includes(commentData.filter?.kind) && !hasAi) commentData.filter = null;

  const likes = comments.map(c => c.likes);
  const words = topWords(comments.map(c => c.text));
  body.innerHTML = statCards([
    ['수집 댓글', fmt.num(comments.length)],
    ['댓글 좋아요 합계', fmt.compact(sum(likes)), `평균 ${fmt.dec(mean(likes))}`],
    ['답글 합계', fmt.num(sum(comments.map(c => c.replies)))],
    ['답글 달린 댓글', fmt.pct(comments.length ? comments.filter(c => c.replies > 0).length / comments.length : null), '대화가 일어나는 비율'],
    ['영상 댓글율', fmt.pct(video.commentRate), '댓글 ÷ 조회수'],
  ]) + `
    <div class="two-col">
      <div><h4>자주 쓰인 단어 <span class="muted">(댓글 수 기준)</span></h4>
        <div class="chips">${words.map(([w, n]) => `<button type="button" class="chip" data-kind="word" data-value="${esc(w)}">${esc(w)}<b>${n}</b></button>`).join('') || '<span class="muted">-</span>'}</div></div>
      <div><h4>언급 키워드</h4>
        ${keywords.length ? `<div class="chips">${mentions.map(([k, n]) => `<button type="button" class="chip" data-kind="kw" data-value="${esc(k)}">${esc(k)}<b>${n}개 · ${fmt.pct(comments.length ? n / comments.length : 0)}</b></button>`).join('')}</div>`
          : '<span class="muted">위 “언급 키워드” 칸에 특정 단어를 입력하면 해당 단어가 언급된 댓글 수와 비율을 보여줍니다. 입력 후 데이터를 다시 수집할 필요는 없습니다.</span>'}</div>
    </div>
    <p class="muted chint">단어를 누르면 그 단어가 들어간 댓글만 볼 수 있습니다.</p>
    ${canUseAi() ? '<div class="cai"></div>' : ''}
    <div class="cfilter"></div>
    <div class="ctable"></div>`;

  const applyFilter = () => {
    const f = commentData.filter;
    syncFilterChips(body);
    const rows = visible();
    $('.cfilter', body).innerHTML = f
      ? `<span>${esc(filterLabel(f)).replace(/“(.*)”/, '<b>“$1”</b>')} 댓글 ${fmt.num(rows.length)}개 표시 중</span><button type="button" class="ghost small" data-clear>필터 해제</button>`
      : '';
    renderTable($('.ctable', body), tableCols, rows);
    syncDownload();
  };
  renderAiBox();
  body.onchange = e => {
    if (e.target.matches('input[data-ai="model"]')) { store('claude_model', e.target.value); renderAiBox(); }
  };
  body.onclick = e => {
    const act = e.target.closest('button[data-ai]')?.dataset.ai;
    if (act === 'run') return runAi();
    if (act === 'restart') return runAi({ restart: true });
    if (act === 'stop') return aiRun.ctrl?.abort();
    const chip = e.target.closest('[data-kind][data-value]');
    if (!chip) return;
    const f = commentData.filter;
    const same = f && f.kind === chip.dataset.kind && f.value === chip.dataset.value;
    commentData.filter = same ? null : { kind: chip.dataset.kind, value: chip.dataset.value };
    applyFilter();
    // AI 결과에서 누르면 걸러진 댓글 표로 바로 내려간다
    if (commentData.filter && chip.closest('.cai')) $('.cfilter', body).scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  $('.cfilter', body).onclick = e => {
    if (e.target.closest('[data-clear]')) { commentData.filter = null; applyFilter(); }
  };
  applyFilter();
}

/* ---------------- 서버 API (로그인 · Claude) ---------------- */

// AI 키는 서버에만 있다. 브라우저는 로그인 쿠키로 우리 서버(/api)를 부른다.
async function api(path, body, { signal } = {}) {
  let res;
  try {
    res = await fetch('/api/' + path, body === undefined
      ? { credentials: 'same-origin', signal }
      : { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal });
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    throw new Error('서버에 연결하지 못했습니다. 인터넷 연결을 확인해 주세요.');
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    if (!data) {
      throw new Error(res.status === 404 ? '서버 기능을 찾을 수 없습니다. Vercel에 배포된 주소로 접속해 주세요.'
        : res.status === 504 ? '서버 처리 시간(5분)을 넘겼습니다. 잠시 후 다시 시도해 주세요. (504)'
        : `서버 오류 (${res.status})`);
    }
    const err = new Error(data.error || `서버 오류 (${res.status})`);
    err.status = res.status;
    err.login = !!data.login;
    if (data.login && path !== 'me' && path !== 'login') showLogin(data.error);
    throw err;
  }
  return data;
}

/* ---------------- 로그인 (팀원 허용제) ---------------- */

let currentUser = null;

function showLogin(msg = '') {
  const wasOpen = !$('#loginGate').hidden;
  currentUser = null;
  acctQuota.on = false;
  clearTimeout(recentAcct.timer);
  Object.assign(recentAcct, { on: false, items: [] });
  renderStatus();
  $('#loginGate').hidden = false;
  if (!wasOpen && !$('#loginButton').firstChild) renderGoogleButton();
  document.body.classList.add('modal-open');
  $('#loginMsg').textContent = msg;
  renderAccount();
}

function hideLogin() {
  $('#loginGate').hidden = true;
  document.body.classList.remove('modal-open');
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.async = true;
    s.onload = resolve;
    s.onerror = () => reject(new Error('구글 로그인 버튼을 불러오지 못했습니다. 새로고침해 주세요.'));
    document.head.append(s);
  });
}

async function initLogin() {
  try {
    currentUser = (await api('me')).user;
    hideLogin();
    renderAccount();
    if (!getKey()) openKeyModal();
    return;
  } catch (e) {
    if (!e.login) {
      showLogin(e.message); // 서버가 없거나 설정이 안 끝난 경우
      return;
    }
    showLogin(e.status === 403 ? e.message : '');
  }
  await renderGoogleButton();
}

let googleReady = null;
async function renderGoogleButton() {
  try {
    googleReady ||= (async () => {
      const { googleClientId } = await api('config');
      await loadScript('https://accounts.google.com/gsi/client');
      google.accounts.id.initialize({ client_id: googleClientId, callback: onGoogleCredential });
    })().catch(e => { googleReady = null; throw e; });
    await googleReady;
    google.accounts.id.renderButton($('#loginButton'), { theme: 'outline', size: 'large', text: 'signin_with', locale: 'ko' });
  } catch (e) {
    $('#loginMsg').textContent = e.message;
  }
}

async function onGoogleCredential({ credential }) {
  $('#loginMsg').textContent = '확인 중…';
  try {
    currentUser = (await api('login', { credential })).user;
    hideLogin();
    renderAccount();
    toast(`${currentUser.name || currentUser.email}님, 환영합니다.`);
    if (!getKey()) openKeyModal();
  } catch (e) {
    $('#loginMsg').textContent = e.message;
  }
}

const canUseAi = () => !!currentUser?.ai;

function renderAccount() {
  applyAccess();
  loadHistory();
  loadVisionHistory();
  loadQuota();
  loadRecentAccount();
  const el = $('#accountInfo');
  if (!el) return;
  el.innerHTML = currentUser
    ? `<div class="account-row">${currentUser.picture ? `<img src="${esc(currentUser.picture)}" alt="" referrerpolicy="no-referrer">` : ''}<div><b>${esc(currentUser.name || currentUser.email)}</b><div class="muted">${esc(currentUser.email)}</div></div>
      ${currentUser.ai ? '<span class="sent s-pos">댓글 AI 분석 사용 가능</span>' : '<span class="sent s-neu" title="필요하면 관리자에게 이 이메일을 알려 주세요.">댓글 AI 분석 권한 없음</span>'}</div>`
    : '<span class="muted">로그인하지 않았습니다.</span>';
  $('#logoutBtn').hidden = !currentUser;
}

// 허용된 계정에만 댓글 분석 탭에 AI 분석 칸을 보여 준다. 실제 차단은 서버가 한다.
let aiShown = null;
function applyAccess() {
  const ok = canUseAi();
  document.querySelectorAll('[data-tab="vision"], .ai-only').forEach(el => { el.hidden = !ok; });
  if (!ok && $('#tab-single .subtabs [data-sub="vision"]')?.classList.contains('active')) showSub('overview');
  if (ok === aiShown) return;
  aiShown = ok;
  if (!ok) aiStop();
  if (commentData.video) renderComments();
}

async function logout() {
  await Promise.all([flushQuota(), flushRecent()]);
  try { await api('logout', {}); } catch { /* 쿠키만 지우면 되므로 무시 */ }
  window.google?.accounts?.id?.disableAutoSelect?.();
  showLogin('로그아웃했습니다.');
  await renderGoogleButton();
}

/* ---------------- 댓글 AI 감성 분석 (Claude, 서버 경유) ---------------- */

// 가격은 1M 토큰당 달러(2026-11 목록가). 예상 비용 표시에만 쓴다.
// AI가 근거 댓글을 "a", "b" 또는 a / b 처럼 여러 개 붙여 줄 때 따옴표를 떼고 나눈다.
function splitQuotes(t) {
  const s = String(t || '').trim();
  const quoted = [...s.matchAll(/["“”]([^"“”]{2,}?)["“”]/g)].map(m => m[1].trim()).filter(Boolean);
  const parts = quoted.length ? quoted : s.split(/\s+\/\s+/);
  return parts.map(x => x.replace(/^["“”'\s]+|["“”'\s]+$/g, '')).filter(Boolean).slice(0, 3);
}
const AI_MODELS = [
  { id: 'claude-opus-5-5', label: 'Opus 5.5 · 가장 정확', in: 4, out: 20 },
  { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5 · 중간', in: 2, out: 10 },
  { id: 'claude-haiku-5-5', label: 'Haiku 5.5 · 가장 저렴', in: 0.1, out: 0.5 },
];
const KRW_PER_USD = 1400;
const AI_BATCH = 100;     // 요청 1번에 넣는 댓글 수
const AI_PARALLEL = 4;    // 동시에 보내는 요청 수
const SENTS = ['긍정', '부정', '복합', '중립'];
const SENT_CLS = { 긍정: 'pos', 부정: 'neg', 복합: 'mix', 중립: 'neu' };

const aiModel = () => AI_MODELS.find(m => m.id === store('claude_model')) || AI_MODELS[0];
const modelLabel = id => AI_MODELS.find(m => m.id === id)?.label.split(' · ')[0] || id;

// 실행 상태 (화면을 다시 그려도 유지). 댓글·영상·종합 분석이 각자 따로 돈다.
const aiRun = { active: false, ctrl: null, msg: '', kind: '' };

function runSetStatus(run, sel, msg, kind = '') {
  run.msg = msg;
  run.kind = kind;
  if ($(sel)) setStatus(sel, msg, kind);
}
const aiSetStatus = (msg, kind) => runSetStatus(aiRun, '#aiStatus', msg, kind);

function aiStop() {
  aiRun.ctrl?.abort();
  aiRun.msg = '';
  aiRun.kind = '';
}

const cleanWord = w => String(w ?? '').normalize('NFC').trim().replace(/\s+/g, ' ');

// 요약 단계에서 묶은 속성 이름으로 바꾼다 (묶음이 없으면 원래 이름)
function aspName(raw) {
  const r = cleanWord(raw);
  return commentData.ai?.groupMap?.get(r) || r;
}

function aiAggregate(comments) {
  const counts = Object.fromEntries(SENTS.map(s => [s, 0]));
  const asp = new Map(), pw = new Map(), nw = new Map();
  let analyzed = 0, ad = 0;
  for (const c of comments) {
    const a = c.ai;
    if (!a) continue;
    analyzed++;
    counts[a.s]++;
    if (a.ad) ad++;
    const seen = new Set();
    for (const x of a.aspects) {
      const name = aspName(x.a);
      const o = asp.get(name) || { name, n: 0, pos: 0, neg: 0 };
      asp.set(name, o);
      if (!seen.has(name)) o.n++;
      seen.add(name);
      o[x.s === '긍정' ? 'pos' : 'neg']++;
    }
    for (const [list, m] of [[a.pos, pw], [a.neg, nw]]) {
      for (const w of new Set(list.map(cleanWord).filter(Boolean))) m.set(w, (m.get(w) || 0) + 1);
    }
  }
  const top = (m, n) => [...m].sort((a, b) => b[1] - a[1]).slice(0, n);
  return {
    analyzed, ad, counts,
    aspects: [...asp.values()].sort((a, b) => b.n - a.n),
    posWords: top(pw, 30),
    negWords: top(nw, 30),
  };
}

// 토큰 수는 한국어 1자 ≈ 1토큰 남짓으로 넉넉히 잡은 대략값이다
function aiEstimateKrw(model, list) {
  if (!list.length) return 0;
  const batches = Math.ceil(list.length / AI_BATCH);
  const inTok = sum(list.map(c => c.text.length)) * 1.2 + list.length * 12 + batches * 900 + 6000;
  const outTok = list.length * 60 + batches * 500 + 3000;
  return (inTok * model.in + outTok * model.out) / 1e6 * KRW_PER_USD;
}

function fmtKrw(v) {
  if (v < 10) return '10원 미만';
  const p = 10 ** Math.max(0, Math.floor(Math.log10(v)) - 1); // 유효숫자 2자리
  return `약 ${(Math.round(v / p) * p).toLocaleString('ko-KR')}원`;
}

const usageKrw = (u, model) => (u.in * model.in + u.out * model.out) / 1e6 * KRW_PER_USD;

const aiContext = () => {
  const v = commentData.video;
  return { title: v.title, channel: v.channelTitle, keywords: $('#cKeywords').value.trim() };
};

// 종합 분석에 넘기는 댓글 분석 요약
function commentDigest(agg) {
  const { comments } = commentData;
  const pick = (s, n) => comments.filter(c => c.ai?.s === s).sort((a, b) => b.likes - a.likes).slice(0, n).map(c => ({ likes: c.likes, t: c.text }));
  return {
    분석_댓글수: agg.analyzed,
    감성별_댓글수: agg.counts,
    광고_언급_댓글수: agg.ad,
    속성별_언급: agg.aspects.slice(0, 80).map(a => ({ 속성: a.name, 댓글수: a.n, 긍정: a.pos, 부정: a.neg })),
    자주_나온_긍정어: agg.posWords.slice(0, 20),
    자주_나온_부정어: agg.negWords.slice(0, 20),
    좋아요_많은_긍정_댓글: pick('긍정', 15),
    좋아요_많은_부정_댓글: pick('부정', 15),
    좋아요_많은_복합_댓글: pick('복합', 8),
  };
}

async function runAi({ restart = false } = {}) {
  const { video, comments } = commentData;
  if (!video || aiRun.active) return;
  if (restart) {
    if (!confirm('지금까지의 댓글 AI 분석 결과를 지우고 처음부터 다시 분석할까요?')) return;
    comments.forEach(c => { delete c.ai; });
    commentData.ai = null;
  }
  const model = aiModel();
  const ai = commentData.ai ||= { models: new Set(), usage: { in: 0, out: 0, krw: 0 }, summary: null, groupMap: null };
  ai.models.add(model.id);
  ai.summary = null; // 결과가 바뀌므로 요약은 다시 만든다
  ai.groupMap = null;

  const mine = commentData;
  const ctrl = new AbortController();
  Object.assign(aiRun, { active: true, ctrl });
  renderAiBox();

  const call = async (task, input) => {
    const r = await api('claude', { task, model: model.id, input }, { signal: ctrl.signal });
    ai.usage.in += r.usage.in;
    ai.usage.out += r.usage.out;
    ai.usage.krw += usageKrw(r.usage, model);
    return r.data;
  };
  const context = aiContext();

  const doBatch = async idxs => {
    const seenAspects = [...new Set(comments.flatMap(c => c.ai?.aspects.map(x => cleanWord(x.a)) || []))].slice(0, 60);
    const data = await call('comments_batch', { context, seenAspects, comments: idxs.map(i => comments[i].text) });
    if (commentData !== mine) return;
    for (const r of data.results || []) {
      const ci = idxs[r.i];
      if (ci == null || !SENTS.includes(r.s)) continue;
      comments[ci].ai = {
        s: r.s,
        aspects: (r.aspects || []).filter(x => cleanWord(x.a) && (x.s === '긍정' || x.s === '부정')).slice(0, 3),
        pos: (r.pos || []).map(cleanWord).filter(Boolean).slice(0, 3),
        neg: (r.neg || []).map(cleanWord).filter(Boolean).slice(0, 3),
        ad: !!r.ad,
      };
    }
  };

  const pool = async batches => {
    let next = 0, failed = null;
    const worker = async () => {
      while (next < batches.length && !failed && !ctrl.signal.aborted) {
        const b = batches[next++];
        try {
          await doBatch(b);
        } catch (e) {
          failed ||= e;
          return;
        }
        aiSetStatus(`AI 분석 중… ${fmt.num(comments.filter(c => c.ai).length)} / ${fmt.num(comments.length)}개`, 'busy');
        renderAiBox();
      }
    };
    await Promise.all(Array.from({ length: Math.min(AI_PARALLEL, batches.length) }, worker));
    if (failed) throw failed;
  };

  try {
    aiSetStatus(`AI 분석 중… ${fmt.num(comments.filter(c => c.ai).length)} / ${fmt.num(comments.length)}개`, 'busy');
    const todo = () => comments.map((c, i) => (c.ai ? -1 : i)).filter(i => i >= 0);
    let batches = chunk(todo(), AI_BATCH);
    // 첫 묶음을 먼저 보내 속성 이름을 정한 뒤 나머지를 동시에 보낸다 (속성 이름이 묶음마다 달라지는 것을 줄인다)
    if (batches.length > 1 && !comments.some(c => c.ai)) {
      await pool(batches.slice(0, 1));
      batches = batches.slice(1);
    }
    await pool(batches);
    // AI가 빠뜨린 댓글은 한 번만 다시 보낸다
    const missed = todo();
    if (missed.length && !ctrl.signal.aborted) await pool(chunk(missed, AI_BATCH));
    if (ctrl.signal.aborted) throw new DOMException('중지', 'AbortError');
    if (commentData !== mine) return;

    aiSetStatus('AI가 요약하는 중…', 'busy');
    const data = await call('comments_summary', { context, description: commentData.video.description, stats: commentDigest(aiAggregate(comments)) });
    if (commentData !== mine) return;
    const groupMap = new Map();
    for (const g of data.aspect_groups || []) {
      const name = cleanWord(g.name);
      if (!name) continue;
      for (const m of g.members || []) groupMap.set(cleanWord(m), name);
    }
    ai.groupMap = groupMap;
    ai.summary = {
      summary: String(data.summary || ''),
      strengths: (data.strengths || []).slice(0, 5),
      weaknesses: (data.weaknesses || []).slice(0, 5),
      ad: { level: data.ad?.level || '낮음', reasons: (data.ad?.reasons || []).slice(0, 4) },
    };
    aiSetStatus('댓글 분석 완료', 'ok');
  } catch (e) {
    console.error(e);
    if (commentData !== mine) return;
    const done = comments.filter(c => c.ai).length;
    const aborted = e.name === 'AbortError';
    aiSetStatus(`${aborted ? '중지했습니다.' : e.message}${done ? ` 지금까지 분석한 ${fmt.num(done)}개는 남겨 두었고, “이어서 분석”으로 나머지를 분석할 수 있습니다.` : ''}`, aborted ? 'stopped' : 'error');
  } finally {
    if (aiRun.ctrl === ctrl) Object.assign(aiRun, { active: false, ctrl: null });
    if (commentData === mine) renderComments();
  }
  // 분석한 결과가 있으면 (중지·오류로 일부만 끝났어도) 계정에 저장해 두고, 나중에 불러와 이어서 분석할 수 있게 한다
  if (commentData === mine && comments.some(c => c.ai)) {
    const msg = aiRun.msg, kind = aiRun.kind;
    const r = await saveHistory(mine);
    if (commentData === mine && !aiRun.active) aiSetStatus(`${msg} ${r.ok ? '· 내 계정에 저장했습니다.' : `· ${r.error}`}`, kind);
  }
}

/* ---------------- 내 분석 기록 (계정에 저장) ----------------
 * AI 분석이 끝나면 영상 정보·댓글(작성자 이름 제외)·AI 결과를 서버 DB에 계정별로 저장한다.
 * 같은 영상 링크를 넣으면 불러오기를 안내하고, 불러오면 토큰 없이 그대로 다시 볼 수 있다. */
const hist = { items: null, error: '', noDb: false, busy: false };
const fmtSaved = d => new Date(d).toLocaleString('ko-KR', { year: 'numeric', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' });

async function loadHistory() {
  if (!canUseAi()) { hist.items = null; renderHistory(); updateSavedHint(); return; }
  try {
    hist.items = (await api('history')).items || [];
    hist.error = ''; hist.noDb = false;
  } catch (e) {
    hist.items = null;
    hist.error = e.message;
    hist.noDb = e.status === 503;
  }
  renderHistory();
  updateSavedHint();
}

function renderHistory() {
  const el = $('#cHistory');
  if (!el) return;
  el.hidden = !canUseAi() || (!hist.items && !hist.error);
  if (el.hidden) return;
  const items = hist.items || [];
  const open = el.querySelector('details')?.open;
  el.innerHTML = `<details ${open ? 'open' : ''}>
    <summary><span class="chist-title">내 분석 기록</span> <span class="muted">${hist.items ? `${fmt.num(items.length)}개 · 이 계정에 저장된 댓글 AI 분석` : ''}</span></summary>
    ${hist.error ? `<p class="muted chist-empty">${esc(hist.noDb ? '분석 기록 저장소가 아직 연결되지 않아 기록을 저장할 수 없습니다. (관리자: Vercel에 데이터베이스 연결)' : hist.error)}</p>`
      : items.length ? `<ul class="chist-list">${items.map(it => `
        <li>
          <div class="chist-main"><b>${esc(it.title || it.video_id)}</b>
            <span class="muted">${esc(it.channel)} · 댓글 ${fmt.num(it.comment_count)}개 · ${fmtSaved(it.saved_at)}${it.complete ? '' : ' · <em>분석 중단됨</em>'}</span></div>
          <div class="chist-acts"><button type="button" class="ghost small" data-hopen="${esc(it.video_id)}">불러오기</button>
            <button type="button" class="ghost small chist-del" data-hdel="${esc(it.video_id)}" aria-label="삭제">삭제</button></div>
        </li>`).join('')}</ul>`
      : '<p class="muted chist-empty">아직 저장된 분석이 없습니다. 댓글 AI 분석을 하면 자동으로 저장됩니다.</p>'}
  </details>`;
}

function updateSavedHint() {
  const el = $('#cSavedHint');
  if (!el) return;
  const id = parseVideoId($('#oVideo').value);
  const it = id && canUseAi() && hist.items?.find(x => x.video_id === id);
  const showing = commentData.video?.id === id && commentData.comments.some(c => c.ai);
  el.hidden = !it || showing;
  if (el.hidden) return;
  el.innerHTML = `<span>이 영상은 <b>${fmtSaved(it.saved_at)}</b>에 분석해 저장한 기록이 있습니다 (댓글 ${fmt.num(it.comment_count)}개). 불러오면 할당량과 AI 비용 없이 바로 볼 수 있습니다.</span>
    <button type="button" class="primary small" data-hopen="${esc(it.video_id)}">불러오기</button>`;
}

function historyPayload(d) {
  const { video, comments, ai, order } = d;
  return {
    videoId: video.id,
    title: video.title,
    channel: video.channelTitle,
    complete: !!ai?.summary && comments.every(c => c.ai),
    data: {
      v: 1,
      video,
      order,
      keywords: $('#cKeywords').value,
      // 작성자 이름·채널 주소는 저장하지 않는다
      comments: comments.map(({ author, authorUrl, ...c }) => c),
      ai: ai && { models: [...ai.models], usage: ai.usage, summary: ai.summary, groupMap: ai.groupMap ? [...ai.groupMap] : null },
    },
  };
}

async function saveHistory(d) {
  if (!canUseAi() || hist.noDb) return { ok: false, error: hist.noDb ? '기록 저장소가 연결되지 않아 저장하지 못했습니다.' : '' };
  const body = historyPayload(d);
  if (JSON.stringify(body).length > 3_900_000) return { ok: false, error: '댓글이 너무 많아 계정에 저장하지 못했습니다(약 4MB 초과).' };
  try {
    await api('history', body);
    loadHistory();
    return { ok: true };
  } catch (e) {
    if (e.status === 503) { hist.noDb = true; renderHistory(); }
    return { ok: false, error: `저장하지 못했습니다: ${e.message}` };
  }
}

async function openSaved(videoId) {
  if (aiRun.active && !confirm('AI 분석이 진행 중입니다. 멈추고 저장된 분석을 불러올까요?')) return;
  setStatus('#cStatus', '저장된 분석을 불러오는 중…', 'busy');
  try {
    const { item } = await api(`history?video=${encodeURIComponent(videoId)}`);
    const d = item.data;
    const video = { ...d.video, publishedAt: new Date(d.video.publishedAt) };
    const comments = d.comments.map(c => ({ ...c, author: '', authorUrl: '', publishedAt: new Date(c.publishedAt) }));
    aiStop();
    setSingleVideo(video);
    commentData = {
      video, comments, filter: null, order: d.order,
      ai: d.ai && { models: new Set(d.ai.models || []), usage: d.ai.usage || { in: 0, out: 0, krw: 0 }, summary: d.ai.summary || null, groupMap: d.ai.groupMap ? new Map(d.ai.groupMap) : null },
    };
    if (d.keywords != null) $('#cKeywords').value = d.keywords;
    if (d.order) $('#cOrder').value = d.order;
    renderComments();
    updateSavedHint();
    setStatus('#cStatus', `${fmtSaved(item.saved_at)}에 저장한 분석을 불러왔습니다. 댓글 작성자 이름은 저장하지 않아 비어 있습니다.`, 'ok');
    if (!comments.every(c => c.ai) || !commentData.ai?.summary) aiSetStatus('분석이 끝나지 않은 기록입니다. “이어서 분석”으로 나머지를 분석할 수 있습니다.', 'stopped');
    $('#cResult').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (e) {
    setStatus('#cStatus', e.message, 'error');
  }
}

async function deleteSaved(videoId) {
  const it = hist.items?.find(x => x.video_id === videoId);
  if (!confirm(`“${it?.title || videoId}” 분석 기록을 계정에서 삭제할까요? 되돌릴 수 없습니다.`)) return;
  try {
    await api('history', { action: 'delete', videoId });
    toast('분석 기록을 삭제했습니다.');
  } catch (e) {
    toast(e.message);
  }
  loadHistory();
}

/* ---------------- 탭: 단일 영상 분석 (지표 · 댓글 분석 · 영상 AI 분석) ---------------- */

// 링크 칸 하나를 댓글 분석과 영상 AI 분석이 같이 쓴다. 지금 보고 있는 영상은 singleVideo.
let singleVideo = null;

function showSub(name) {
  if (name === 'vision' && !canUseAi()) name = 'overview';
  document.querySelectorAll('#tab-single .subtabs [data-sub]').forEach(b => {
    const on = b.dataset.sub === name;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', String(on));
  });
  document.querySelectorAll('#tab-single [data-subpanel]').forEach(p => p.classList.toggle('active', p.dataset.subpanel === name));
}

// 다른 영상으로 바뀌면 이전 영상의 댓글·AI 결과는 지운다. 같은 영상이면 그대로 둔다.
function setSingleVideo(video) {
  const id = video.id;
  if (commentData.video && commentData.video.id !== id) {
    aiStop();
    commentData = { video: null, comments: [] };
    $('#cResult').innerHTML = '';
    setStatus('#cStatus', '');
  }
  if (vision.video && vision.video.id !== id) {
    vision.ctrl?.abort();
    Object.assign(vision, { video: null, result: null });
    $('#gResult').innerHTML = '';
    $('#gCheckResult').innerHTML = '';
    setStatus('#gStatus', '');
  }
  // 구독자 수까지 불러온 정보가 있으면 덜 자세한 정보로 덮어쓰지 않는다
  if (!(singleVideo?.id === id && singleVideo.subs != null && video.subs == null)) singleVideo = video;
  if (parseVideoId($('#oVideo').value) !== id) $('#oVideo').value = `https://www.youtube.com/watch?v=${id}`;
  renderSingle();
  updateSavedHint();
  updateVisionHint();
}

function renderSingle() {
  const v = singleVideo;
  if (!v) {
    $('#oHead').innerHTML = '';
    $('#oOverview').innerHTML = '<p class="empty-note">위에 영상 링크를 넣고 “불러오기”를 누르면 영상 지표가 나옵니다. 댓글 분석이나 영상 AI 분석 탭에서 바로 시작해도 됩니다.</p>';
    return;
  }
  const thumb = v.thumbs?.medium?.url || v.thumbs?.high?.url || v.thumb;
  $('#oHead').innerHTML = `<div class="ohead">
    ${thumb ? `<a href="${esc(v.url)}" target="_blank" rel="noopener" class="ohead-thumb"><img src="${esc(thumb)}" alt=""></a>` : ''}
    <div class="ohead-main">
      <h3><a href="${esc(v.url)}" target="_blank" rel="noopener">${esc(v.title)}</a></h3>
      <p class="muted"><a href="https://www.youtube.com/channel/${esc(v.channelId)}" target="_blank" rel="noopener">${esc(v.channelTitle)}</a>${v.subs != null ? ` · 구독자 ${fmt.compact(v.subs)}` : ''} · 게시 ${esc(csvVal.date(v.publishedAt))} · 길이 ${esc(v.isLive ? '라이브' : fmt.durKo(v.duration))}${v.format ? ` · ${esc(v.format)}` : ''}</p>
    </div>
  </div>`;
  const body = block($('#oOverview'), {
    title: '지표',
    sub: '불러온 시점 기준',
    actions: [{ label: '엑셀 다운로드', run: () => downloadTable('영상분석', '영상', [...videoCols(true), ...videoCsvExtra], [singleVideo]) }],
  });
  const er = v.views ? ((v.likes || 0) + (v.comments || 0)) / v.views : null;
  body.innerHTML = statCards([
    ['조회수', fmt.compact(v.views), fmt.num(v.views)],
    ['좋아요', fmt.compact(v.likes), fmt.num(v.likes)],
    ['댓글', fmt.compact(v.comments), fmt.num(v.comments)],
    ['참여율', fmt.pct(v.er ?? er), '(좋아요+댓글) ÷ 조회수'],
    ['일평균 조회수', fmt.num(v.viewsPerDay)],
    ['구독자 대비 조회율', fmt.pct(v.reach), v.subs == null ? '“불러오기”를 누르면 계산됩니다' : ''],
  ]) + `<div class="odesc">
    <h4>영상 설명</h4>
    ${v.description ? `<p>${esc(v.description).replace(/\n/g, '<br>')}</p>` : '<p class="muted">설명이 없습니다.</p>'}
    ${v.tags ? `<h4>태그</h4><p class="otags">${v.tags.split(', ').map(t => `<span class="tag">${esc(t)}</span>`).join('')}</p>` : ''}
  </div>`;
}

async function runSingle() {
  const id = parseVideoId($('#oVideo').value);
  if (!id) return toast('영상 URL이나 ID를 입력해 주세요.');
  setStatus('#oStatus', '영상 정보 확인 중…', 'busy');
  const [video] = await fetchVideos([id]);
  if (!video) throw new Error('영상을 찾을 수 없습니다. 비공개이거나 삭제된 영상일 수 있습니다.');
  try { await attachChannelStats([video]); } catch (e) { if (!isQuotaError(e)) throw e; }
  setSingleVideo(video);
  addRecent('single', video.title);
}

// 여러 영상 비교 표에서 영상 하나를 단일 영상 분석 탭으로 보낸다
function goSingle(id) {
  switchTab('single');
  window.scrollTo({ top: 0 });
  if (singleVideo?.id === id) return;
  $('#oVideo').value = `https://www.youtube.com/watch?v=${id}`;
  showSub('overview');
  run($('#oRun'), '#oStatus', runSingle);
}

/* ---------------- (Beta) 영상 AI 분석 (Gemini, 서버 경유) ---------------- */
const vision = { video: null, result: null, ctrl: null, timer: null };

function timeLink(t, id) {
  const parts = String(t || '').trim().split(':').map(Number);
  if (!parts.length || parts.some(isNaN)) return esc(t);
  const secs = parts.reduce((a, b) => a * 60 + b, 0);
  return `<a class="tlink" href="https://www.youtube.com/watch?v=${esc(id)}&t=${secs}s" target="_blank" rel="noopener">${esc(t)}</a>`;
}

const elapsedKo = s => (s < 60 ? `${s}초` : `${Math.floor(s / 60)}분 ${s % 60}초`);

function visionBusy(on) {
  $('#gRun').textContent = on ? '중지' : '영상 분석하기';
  $('#gRun').classList.toggle('ghost', on);
  $('#gRun').classList.toggle('primary', !on);
  $('#gCheck').disabled = on;
}

async function checkVision() {
  const id = parseVideoId($('#oVideo').value);
  const el = $('#gCheckResult');
  $('#gCheck').disabled = true;
  const t0 = Date.now();
  const tick = setInterval(() => setStatus('#gStatus', `연결 점검 중… ${Math.round((Date.now() - t0) / 1000)}초 (키 → 모델 → 텍스트 → 유튜브 영상 순서로 확인합니다)`, 'busy'), 1000);
  setStatus('#gStatus', '연결 점검 중…', 'busy');
  try {
    const { steps, model } = await api('gemini', { action: 'check', videoId: id || undefined });
    if (model) store('gemini_model', model); // 답이 온 모델을 기억했다가 분석할 때 쓴다
    const ok = steps.every(s => s.ok);
    setStatus('#gStatus', ok ? '연결 점검 완료 · 모두 정상입니다.' : '연결 점검 완료 · 실패한 단계가 있습니다. 아래 내용을 확인해 주세요.', ok ? 'ok' : 'error');
    el.innerHTML = `<div class="card vcheck"><h4>Gemini 연결 점검 결과</h4><ol>${steps.map(s => `
      <li class="${s.ok ? 'ok' : 'fail'}"><span class="vc-mark">${s.ok ? '✓' : '✕'}</span><div><b>${esc(s.name)}</b>${s.ms != null ? ` <span class="muted">${(s.ms / 1000).toFixed(1)}초</span>` : ''}<div class="vc-detail">${esc(s.detail)}</div></div></li>`).join('')}</ol>
      <p class="muted">실패한 단계의 문구를 그대로 복사해 전달해 주시면 원인을 찾는 데 도움이 됩니다.</p></div>`;
  } catch (e) {
    setStatus('#gStatus', e.message, 'error');
  } finally {
    clearInterval(tick);
    $('#gCheck').disabled = false;
  }
}

async function runVision() {
  if (vision.ctrl) { vision.ctrl.abort(); return; }
  const id = parseVideoId($('#oVideo').value);
  if (!id) return toast('영상 URL이나 ID를 입력해 주세요.');
  const ctrl = new AbortController();
  vision.ctrl = ctrl;
  visionBusy(true);
  const t0 = Date.now();
  try {
    setStatus('#gStatus', '영상 정보 확인 중…', 'busy');
    const [video] = await fetchVideos([id]);
    if (!video) throw new Error('영상을 찾을 수 없습니다.');
    vision.video = null;
    setSingleVideo(video);
    vision.video = video;
    vision.result = null;
    renderVision();
    const tick = () => setStatus('#gStatus', `Gemini가 영상을 보고 듣는 중… ${elapsedKo(Math.round((Date.now() - t0) / 1000))} 경과 (영상 길이 ${fmt.durKo(video.duration)})`, 'busy');
    tick();
    vision.timer = setInterval(tick, 1000);
    const r = await api('gemini', { videoId: id, title: video.title, description: (video.description || '').slice(0, 4000), detail: $('#gDetail').value, model: store('gemini_model') || undefined }, { signal: ctrl.signal });
    vision.result = { ...r, detail: $('#gDetail').value };
    if (r.model) store('gemini_model', r.model);
    const doneMsg = `영상 분석 완료 · ${elapsedKo(Math.round(r.ms / 1000))} 걸림`;
    setStatus('#gStatus', doneMsg, 'ok');
    addRecent('single', video.title);
    saveVision().then(res => { if (vision.video?.id === video.id && !vision.ctrl) setStatus('#gStatus', `${doneMsg} ${res.ok ? '· 내 계정에 저장했습니다.' : res.error ? `· ${res.error}` : ''}`, 'ok'); });
  } catch (e) {
    setStatus('#gStatus', e.name === 'AbortError' ? '중지했습니다.' : e.message, e.name === 'AbortError' ? 'stopped' : 'error');
  } finally {
    clearInterval(vision.timer);
    vision.ctrl = null;
    visionBusy(false);
    renderVision();
  }
}

function renderVision() {
  const v = vision.video, r = vision.result, d = r?.data;
  if (!v) { $('#gResult').innerHTML = ''; return; }
  const body = block($('#gResult'), {
    title: '영상 AI 분석 결과',
    sub: `Gemini가 영상의 화면과 소리를 보고 정리한 내용${r?.detail === 'high' ? ' · 자세히' : r ? ' · 빠르게' : ''}`,
    actions: d ? [{ label: '엑셀 다운로드', run: downloadVision }] : [],
  });
  if (!d) { body.innerHTML = vision.ctrl ? '<p class="muted">분석이 끝나면 여기에 결과가 나옵니다. 영상 길이에 따라 1~5분 정도 걸릴 수 있습니다.</p>' : ''; return; }
  const T = t => timeLink(t, v.id);
  const arr = x => (Array.isArray(x) ? x : []);
  const list = (items, f) => (arr(items).length ? `<ul class="vlist">${arr(items).map(f).join('')}</ul>` : '<p class="muted">-</p>');
  const sp = d.sponsorship || {}, af = d.affiliate || {};
  const ds = descSignals(v.description);
  const spOn = sp.disclosed || ds.paid.length > 0, afOn = af.has || ds.aff.length > 0 || ds.links.length > 0;
  // 근거 목록: Gemini가 찾은 것(시각 링크 또는 [설명란]) + 설명란에서 글자로 직접 찾은 것
  const evList = (items, found) => {
    const li = [...arr(items).map(x => `<li>${x.time ? T(x.time) : ''}<span>${x.kind ? `<em class="vsp-kind">${esc(x.kind)}</em>` : ''}${esc(x.text)}</span></li>`),
      ...found.map(t => `<li><span><em class="vsp-kind">설명란</em>${esc(t)}</span></li>`)];
    return li.length ? `<ul class="vlist">${li.join('')}</ul>` : '<p class="muted">-</p>';
  };
  body.innerHTML = `
    <div class="cvid vbody">
      <p class="ai-summary">${esc(d.overview)}</p>
      <div class="vid-meta">
        ${d.video_type ? `<span><b>유형</b>${esc(d.video_type)}</span>` : ''}
        ${d.tone ? `<span><b>태도</b>${esc(d.tone)}</span>` : ''}
        ${arr(d.products).length ? `<span><b>브랜드·제품</b>${arr(d.products).map(p => esc(brandName(p))).join(', ')}</span>` : ''}
      </div>
      <h4>구간별 내용</h4>
      <div class="tablewrap"><table class="data vid-seg"><thead><tr><th>구간</th><th>주제</th><th>내용</th></tr></thead>
        <tbody>${arr(d.segments).map(s => `<tr><td class="nowrap vtime">${T(s.start)}<span class="vt-sep">–</span>${T(s.end)}</td><td><b>${esc(s.title)}</b></td><td class="text">${esc(s.summary)}</td></tr>`).join('')}</tbody></table></div>
      <div class="two-col ai-sw">${[['pos', '영상 속 긍정 포인트', d.reviewer_pros], ['neg', '영상 속 부정 포인트', d.reviewer_cons]].map(([k, t, items]) => `
        <div class="op op-${k}"><h4><span class="dot s-${k}"></span>${t}</h4>
          ${arr(items).length ? `<ol class="op-list">${arr(items).map((x, i) => `
            <li class="op-card"><span class="op-no">${String(i + 1).padStart(2, '0')}</span><div>
              <b>${esc(x.point)}</b>${x.time ? `<div class="op-time">${T(x.time)}</div>` : ''}</div></li>`).join('')}</ol>` : '<p class="muted">-</p>'}
        </div>`).join('')}
      </div>
      <div class="vquotes">
        <h4>핵심 발언</h4>
        ${arr(d.key_quotes).length ? `<div class="vq-grid">${arr(d.key_quotes).map(x => `
          <figure class="vq-card"><blockquote>${esc(x.quote)}</blockquote>${x.time ? `<figcaption>${T(x.time)}</figcaption>` : ''}</figure>`).join('')}</div>` : '<p class="muted">-</p>'}
      </div>
      <h4>협찬·제휴 여부<span class="info-wrap"><button type="button" class="info-btn info-sm" data-pop="vspInfo" aria-label="협찬·제휴 판단 기준" aria-expanded="false" aria-controls="vspInfo">i</button><div id="vspInfo" class="info-pop align-left" role="dialog" aria-label="협찬·제휴 판단 기준" hidden>영상 아래의 유튜브 쇼핑 제품 태그(“○개 제품 · 수수료를 받습니다”)는 YouTube API로 가져올 수 없어 반영되지 않습니다. 영상과 설명란에서 찾은 근거만 보여 줍니다.</div></span></h4>
      <div class="two-col vsp">
        <div class="ai-ad">
          <h4>협찬·광고 <span class="sent s-${spOn ? 'mix' : 'neu'}">${spOn ? '있음' : '찾지 못함'}</span></h4>
          <p class="muted vsp-def">업체에서 돈·제품·지원을 받았거나 브랜드가 직접 만든 광고라는 표기</p>
          ${evList(sp.evidence, ds.paid)}
        </div>
        <div class="ai-ad">
          <h4>제휴 수수료 <span class="sent s-${afOn ? 'mix' : 'neu'}">${afOn ? '있음' : '찾지 못함'}</span></h4>
          <p class="muted vsp-def">링크로 구매가 일어나면 수수료를 받는 구조 (쿠팡 파트너스 등)</p>
          ${evList(af.evidence, [...ds.aff, ...(ds.links.length ? [`제휴 링크 ${ds.links.length}개 (${linkSummary(ds.links)})`] : [])])}
        </div>
      </div>

      <p class="muted ai-foot">분석 모델: ${esc(r.model)} · ${r.detail === 'high' ? '자세히' : '빠르게'} · 시각을 누르면 유튜브에서 그 장면부터 재생됩니다. AI가 놓치거나 잘못 볼 수 있으니 중요한 내용은 영상에서 확인해 주세요.</p>
    </div>`;
}

const brandName = p => (p.name && p.brand && p.name.includes(p.brand) ? p.name : [p.brand, p.name].filter(Boolean).join(' '));

// 설명란에서 협찬·제휴 신호를 글자로 직접 찾는다 (AI가 놓쳐도 잡히도록)
const AFF_HOSTS = /^(link\.coupang\.com|coupa\.ng|ali\.ski|s\.click\.aliexpress\.com|amzn\.to|amzn\.asia|link\.11st\.co\.kr)$/i;
function descSignals(desc) {
  const text = String(desc || '');
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
  const pick = re => [...new Set(lines.filter(l => re.test(l)).map(l => l.slice(0, 160)))].slice(0, 5);
  const links = [];
  for (const m of text.matchAll(/https?:\/\/[^\s)<>"']+/g)) {
    try {
      const u = new URL(m[0]);
      if (AFF_HOSTS.test(u.hostname) || /[?&](tag|aff(iliate)?_?id|af_id|partner(s)?_?id)=/i.test(u.search)) links.push({ host: u.hostname, url: m[0] });
    } catch { /* 주소가 아니면 넘어간다 */ }
  }
  return {
    paid: pick(/유료\s*광고|협찬|광고\s*포함|제품을?\s*제공\s*받|지원을?\s*받아|소정의\s*(원고료|광고료|수수료)|sponsored|#광고|#ad\b/i),
    aff: pick(/파트너스\s*활동|수수료를?\s*(제공\s*)?받|제휴\s*(링크|마케팅)|어필리에이트|affiliate|할인\s*코드|쿠폰\s*코드|프로모션\s*코드|promo\s*code/i),
    links: links.slice(0, 30),
  };
}
const linkSummary = links => Object.entries(links.reduce((m, l) => ((m[l.host] = (m[l.host] || 0) + 1), m), {})).map(([h, n]) => `${h} ${n}개`).join(', ');

/* 영상 AI 분석 기록 (계정에 저장) — 댓글 분석 기록과 같은 방식 */
const vHist = { items: null, error: '', noDb: false };

async function loadVisionHistory() {
  if (!canUseAi()) { vHist.items = null; renderVisionHistory(); updateVisionHint(); return; }
  try {
    vHist.items = (await api('vision-history')).items || [];
    vHist.error = ''; vHist.noDb = false;
  } catch (e) {
    vHist.items = null; vHist.error = e.message; vHist.noDb = e.status === 503;
  }
  renderVisionHistory();
  updateVisionHint();
}

function renderVisionHistory() {
  const el = $('#gHistory');
  if (!el) return;
  el.hidden = !canUseAi() || (!vHist.items && !vHist.error);
  if (el.hidden) return;
  const items = vHist.items || [];
  const open = el.querySelector('details')?.open;
  el.innerHTML = `<details ${open ? 'open' : ''}>
    <summary><span class="chist-title">내 분석 기록</span> <span class="muted">${vHist.items ? `${fmt.num(items.length)}개 · 이 계정에 저장된 영상 AI 분석` : ''}</span></summary>
    ${vHist.error ? `<p class="muted chist-empty">${esc(vHist.noDb ? '분석 기록 저장소가 아직 연결되지 않아 기록을 저장할 수 없습니다.' : vHist.error)}</p>`
      : items.length ? `<ul class="chist-list">${items.map(it => `
        <li>
          <div class="chist-main"><b>${esc(it.title || it.video_id)}</b>
            <span class="muted">${esc(it.channel)}${it.duration ? ` · 길이 ${esc(fmt.durKo(it.duration))}` : ''} · ${fmtSaved(it.saved_at)}</span></div>
          <div class="chist-acts"><button type="button" class="ghost small" data-vopen="${esc(it.video_id)}">불러오기</button>
            <button type="button" class="ghost small chist-del" data-vdel="${esc(it.video_id)}">삭제</button></div>
        </li>`).join('')}</ul>`
      : '<p class="muted chist-empty">아직 저장된 분석이 없습니다. 영상 분석을 하면 자동으로 저장됩니다.</p>'}
  </details>`;
}

function updateVisionHint() {
  const el = $('#gSavedHint');
  if (!el) return;
  const id = parseVideoId($('#oVideo').value);
  const it = id && canUseAi() && vHist.items?.find(x => x.video_id === id);
  el.hidden = !it || (vision.video?.id === id && !!vision.result);
  if (el.hidden) return;
  el.innerHTML = `<span>이 영상은 <b>${fmtSaved(it.saved_at)}</b>에 분석해 저장한 기록이 있습니다. 불러오면 비용 없이 바로 볼 수 있습니다.</span>
    <button type="button" class="primary small" data-vopen="${esc(it.video_id)}">불러오기</button>`;
}

async function saveVision() {
  const v = vision.video, r = vision.result;
  if (!canUseAi() || vHist.noDb || !v || !r) return { ok: false, error: vHist.noDb ? '기록 저장소가 연결되지 않아 저장하지 못했습니다.' : '' };
  try {
    await api('vision-history', { videoId: v.id, title: v.title, channel: v.channelTitle, duration: v.duration, data: { v: 1, video: v, result: r } });
    loadVisionHistory();
    return { ok: true };
  } catch (e) {
    if (e.status === 503) { vHist.noDb = true; renderVisionHistory(); }
    return { ok: false, error: `저장하지 못했습니다: ${e.message}` };
  }
}

async function openVision(videoId) {
  if (vision.ctrl && !confirm('영상 분석이 진행 중입니다. 멈추고 저장된 분석을 불러올까요?')) return;
  vision.ctrl?.abort();
  setStatus('#gStatus', '저장된 분석을 불러오는 중…', 'busy');
  try {
    const { item } = await api(`vision-history?video=${encodeURIComponent(videoId)}`);
    const d = item.data;
    const sv = { ...d.video, publishedAt: new Date(d.video.publishedAt) };
    setSingleVideo(sv);
    vision.video = sv;
    vision.result = d.result;
    if (d.result?.detail) $('#gDetail').value = d.result.detail;
    renderVision();
    updateVisionHint();
    setStatus('#gStatus', `${fmtSaved(item.saved_at)}에 저장한 분석을 불러왔습니다.`, 'ok');
    $('#gResult').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (e) {
    setStatus('#gStatus', e.message, 'error');
  }
}

async function deleteVision(videoId) {
  const it = vHist.items?.find(x => x.video_id === videoId);
  if (!confirm(`“${it?.title || videoId}” 영상 분석 기록을 계정에서 삭제할까요? 되돌릴 수 없습니다.`)) return;
  try {
    await api('vision-history', { action: 'delete', videoId });
    toast('분석 기록을 삭제했습니다.');
  } catch (e) {
    toast(e.message);
  }
  loadVisionHistory();
}

function downloadVision() {
  const v = vision.video, d = vision.result?.data;
  if (!d) return;
  const arr = x => (Array.isArray(x) ? x : []);
  const rows = (head, items, f) => [head, ...arr(items).map(f)];
  const sp = d.sponsorship || {}, af = d.affiliate || {};
  const ds = descSignals(v.description);
  const evRows = (kind, items, found) => [...arr(items).map(x => [kind, x.kind || '', x.time || '', x.text]), ...found.map(t => [kind, '설명란', '', t])];
  downloadXLSX(`${(v.title || v.id).replace(/\s+/g, ' ').trim().slice(0, 80)}_영상분석`, [
    { name: '개요', header: true, widths: [18, 100], rows: [
      ['항목', '내용'], ['영상 제목', v.title], ['영상 URL', v.url], ['채널', v.channelTitle], ['길이', fmt.dur(v.duration)],
      ['요약', d.overview || ''], ['유형', d.video_type || ''], ['태도', d.tone || ''],
      ['브랜드·제품', arr(d.products).map(brandName).join(', ')],
      ['협찬·광고', sp.disclosed || ds.paid.length ? '있음' : '찾지 못함'],
      ['제휴 수수료', af.has || ds.aff.length || ds.links.length ? '있음' : '찾지 못함'],
      ['분석 모델', vision.result.model],
    ] },
    { name: '구간별 내용', header: true, widths: [10, 10, 30, 90], rows: rows(['시작', '끝', '주제', '내용'], d.segments, s => [s.start, s.end, s.title, s.summary]) },
    { name: '긍정·부정 포인트', header: true, widths: [10, 10, 90], rows: [['구분', '시각', '내용'], ...arr(d.reviewer_pros).map(x => ['긍정', x.time, x.point]), ...arr(d.reviewer_cons).map(x => ['부정', x.time, x.point])] },
    { name: '핵심 발언', header: true, widths: [10, 100], rows: rows(['시각', '발언'], d.key_quotes, x => [x.time, x.quote]) },
    { name: '협찬·제휴', header: true, widths: [12, 10, 10, 90], rows: [['구분', '위치', '시각', '내용'],
      ...evRows('협찬·광고', sp.evidence, ds.paid),
      ...evRows('제휴 수수료', af.evidence, [...ds.aff, ...ds.links.map(l => l.url)])] },
  ]);
}

const sentTag = s => `<span class="sent s-${SENT_CLS[s]}">${esc(s)}</span>`;

function renderAiBox() {
  const el = $('#cResult .cai');
  if (!el) return;
  const { comments, ai } = commentData;
  const model = aiModel();
  const done = comments.filter(c => c.ai).length;
  const left = comments.filter(c => !c.ai);
  const complete = done === comments.length && !!ai?.summary;

  let btn;
  if (aiRun.active) btn = '<button type="button" class="ghost small" data-ai="stop">중지</button>';
  else if (!done) btn = '<button type="button" class="primary small" data-ai="run">댓글 AI 분석하기</button>';
  else if (left.length || !ai?.summary) btn = `<button type="button" class="primary small" data-ai="run">${left.length ? `남은 ${fmt.num(left.length)}개 이어서 분석` : '요약 다시 만들기'}</button><button type="button" class="ghost small" data-ai="restart">처음부터 다시</button>`;
  else btn = '<button type="button" class="ghost small" data-ai="restart">처음부터 다시 분석</button>';

  const head = `
    <div class="ai-head">
      <div><h4>댓글 AI 분석 <span class="muted">Claude</span></h4>
        <p class="muted">AI가 댓글을 하나씩 읽고 긍정·부정, 평가한 속성, 긍정어·부정어, 광고 언급을 판단합니다. 결과를 누르면 해당 댓글만 아래 표에 보여줍니다.</p></div>
      <div class="ai-controls">
        <div class="ai-model" role="radiogroup" aria-label="분석 모델">${AI_MODELS.map(m => { const [name, sub] = m.label.split(' · '); return `
          <label class="ai-opt${m.id === model.id ? ' on' : ''}${aiRun.active ? ' off' : ''}"><input type="radio" name="aiModel" data-ai="model" value="${m.id}" ${m.id === model.id ? 'checked' : ''} ${aiRun.active ? 'disabled' : ''}><b>${esc(name)}</b><small>${esc(sub || '')}</small></label>`; }).join('')}
        </div>
        ${btn}
      </div>
    </div>
    <div id="aiStatus" class="status-line"></div>`;

  if (!done) {
    el.innerHTML = head;
    setStatus('#aiStatus', aiRun.msg, aiRun.kind);
    return;
  }

  const agg = aiAggregate(comments);
  const n = agg.analyzed;
  const pct = v => fmt.pct(n ? v / n : 0);
  const s = ai?.summary;
  const chip = (kind, value, label, count) => `<button type="button" class="chip" data-kind="${kind}" data-value="${esc(value)}">${label}<b>${count}</b></button>`;
  const maxAsp = Math.max(1, ...agg.aspects.map(a => a.pos + a.neg));
  const adLevelCls = { 낮음: 'neu', 보통: 'mix', 높음: 'neg' };

  el.innerHTML = head + `
    ${s ? `<p class="ai-summary">${esc(s.summary)}</p>` : `<p class="muted">${left.length ? `댓글 ${fmt.num(n)}개까지 분석했습니다. ` : ''}요약·장단점·광고 가능성은 모든 댓글 분석이 끝나면 만들어집니다.</p>`}
    <div class="ai-sent">
      <div class="sbar" role="img" aria-label="감성 비율 ${SENTS.map(x => `${x} ${pct(agg.counts[x])}`).join(', ')}">
        ${SENTS.map(x => (agg.counts[x] ? `<button type="button" class="seg s-${SENT_CLS[x]}" style="flex:${agg.counts[x]}" data-kind="sent" data-value="${x}" title="${x} ${agg.counts[x]}개 (${pct(agg.counts[x])})"></button>` : '')).join('')}
      </div>
      <div class="chips">${SENTS.map(x => chip('sent', x, `<i class="dot s-${SENT_CLS[x]}"></i>${x}`, `${fmt.num(agg.counts[x])} · ${pct(agg.counts[x])}`)).join('')}</div>
    </div>
    <div class="two-col">
      <div><h4>긍정어 <span class="muted">(댓글 수 기준)</span></h4>
        <div class="chips">${agg.posWords.map(([w, c]) => chip('pw', w, esc(w), c)).join('') || '<span class="muted">-</span>'}</div></div>
      <div><h4>부정어 <span class="muted">(댓글 수 기준)</span></h4>
        <div class="chips">${agg.negWords.map(([w, c]) => chip('nw', w, esc(w), c)).join('') || '<span class="muted">-</span>'}</div></div>
    </div>
    ${agg.aspects.length ? `
    <h4>속성별 반응 <span class="muted">(속성을 누르면 해당 댓글만 표시)</span></h4>
    <div class="tablewrap"><table class="data ai-asp">
      <thead><tr><th>속성</th><th class="num">언급 댓글</th><th class="num">긍정</th><th class="num">부정</th><th class="num">긍정 비율</th><th>반응</th></tr></thead>
      <tbody>${agg.aspects.slice(0, 15).map(a => `<tr>
        <td>${chip('asp', a.name, esc(a.name), '')}</td>
        <td class="num">${fmt.num(a.n)}</td><td class="num">${fmt.num(a.pos)}</td><td class="num">${fmt.num(a.neg)}</td>
        <td class="num">${fmt.pct(a.pos + a.neg ? a.pos / (a.pos + a.neg) : null)}</td>
        <td><div class="abar"><span class="s-pos" style="width:${(a.pos / maxAsp) * 100}%"></span><span class="s-neg" style="width:${(a.neg / maxAsp) * 100}%"></span></div></td>
      </tr>`).join('')}</tbody>
    </table></div>` : ''}
    ${s ? `
    <div class="two-col ai-sw">${[['pos', '댓글 긍정 의견', s.strengths], ['neg', '댓글 부정 의견', s.weaknesses]].map(([k, t, list]) => `
      <div class="op op-${k}"><h4><span class="dot s-${k}"></span>${t}</h4>
        ${list.length ? `<ol class="op-list">${list.map((x, i) => `
          <li class="op-card"><span class="op-no">${String(i + 1).padStart(2, '0')}</span><div>
            <b>${esc(x.point)}</b>
            <div class="op-quotes">${splitQuotes(x.evidence).map(q => `<q>${esc(q)}</q>`).join('')}</div></div></li>`).join('')}</ol>` : '<p class="muted">-</p>'}
      </div>`).join('')}
    </div>
    <div class="ai-ad">
      <h4>광고·협찬 가능성 <span class="muted">(댓글·설명란 기준)</span> <span class="sent s-${adLevelCls[s.ad.level] || 'neu'}">${esc(s.ad.level)}</span></h4>
      <ul>${s.ad.reasons.map(r => `<li>${esc(r)}</li>`).join('')}</ul>
      ${agg.ad ? chip('ad', '1', '광고를 언급한 댓글', fmt.num(agg.ad)) : '<span class="muted">광고를 언급한 댓글은 없습니다.</span>'}
      <p class="muted">AI의 추정입니다. 유료 광고 여부는 영상의 “유료 광고 포함” 표시와 설명란을 직접 확인해 주세요.</p>
    </div>` : ''}
    <p class="muted ai-foot">분석 모델: ${[...(ai?.models || [])].map(id => esc(modelLabel(id))).join(', ')}</p>`;
  setStatus('#aiStatus', aiRun.msg, aiRun.kind);
  syncFilterChips($('#cResult'));
}

function syncFilterChips(root) {
  const f = commentData.filter;
  root.querySelectorAll('.chip[data-kind]').forEach(c => {
    const on = !!f && c.dataset.kind === f.kind && c.dataset.value === f.value;
    c.classList.toggle('on', on);
    c.setAttribute('aria-pressed', on);
  });
}

// AI 결과를 엑셀 시트로
function aiSheets() {
  const { comments, ai } = commentData;
  const sheets = [];
  const kv = (name, rows) => sheets.push({ name, rows: [['항목', '내용'], ...rows], widths: [22, 100], header: true });

  if (comments.some(c => c.ai)) {
    const agg = aiAggregate(comments);
    const n = agg.analyzed, s = ai?.summary;
    const share = k => `${agg.counts[k]} (${n ? Math.round((agg.counts[k] / n) * 1000) / 10 : 0}%)`;
    kv('댓글 AI 요약', [
      ['분석 모델', [...(ai?.models || [])].join(', ')],
      ['분석 댓글 수', n],
      ...SENTS.map(k => [k, share(k)]),
      ['광고 언급 댓글', agg.ad],
      ...(s ? [
        ['요약', s.summary],
        ...s.strengths.map((x, i) => [`긍정 의견 ${i + 1}`, `${x.point} — ${splitQuotes(x.evidence).map(q => `“${q}”`).join(', ')}`]),
        ...s.weaknesses.map((x, i) => [`부정 의견 ${i + 1}`, `${x.point} — ${splitQuotes(x.evidence).map(q => `“${q}”`).join(', ')}`]),
        ['광고·협찬 가능성', s.ad.level],
        ...s.ad.reasons.map((r, i) => [`광고 판단 근거 ${i + 1}`, r]),
      ] : [['요약', '모든 댓글 분석이 끝나지 않아 요약이 없습니다.']]),
      ['긍정어 상위', agg.posWords.map(([w, c]) => `${w}(${c})`).join(', ')],
      ['부정어 상위', agg.negWords.map(([w, c]) => `${w}(${c})`).join(', ')],
    ]);
    sheets.push(sheetFrom('댓글 속성별 반응', [
      { key: 'name', label: '속성', type: 'text' },
      { key: 'n', label: '언급 댓글', type: 'num' },
      { key: 'pos', label: '긍정', type: 'num' },
      { key: 'neg', label: '부정', type: 'num' },
      { key: 'rate', label: '긍정 비율', type: 'pct', get: a => (a.pos + a.neg ? a.pos / (a.pos + a.neg) : null) },
    ], agg.aspects));
  }
  return sheets;
}

const aiCols = [
  { key: 'aiS', label: 'AI 감성', type: 'text', get: r => r.ai?.s ?? '', html: r => (r.ai ? sentTag(r.ai.s) : '<span class="muted">-</span>') },
  { key: 'aiAsp', label: 'AI 속성', type: 'text', cls: 'text', get: r => (r.ai ? r.ai.aspects.map(x => `${aspName(x.a)}(${x.s})`).join(', ') : '') },
];
const aiCsvCols = [
  ...aiCols.map(c => ({ ...c, html: undefined })),
  { key: 'aiPos', label: 'AI 긍정어', type: 'text', get: r => r.ai?.pos.join(', ') ?? '' },
  { key: 'aiNeg', label: 'AI 부정어', type: 'text', get: r => r.ai?.neg.join(', ') ?? '' },
  { key: 'aiAd', label: 'AI 광고 언급', type: 'text', csv: r => (r.ai ? (r.ai.ad ? 1 : 0) : '') },
];

/* ---------------- 탭: 썸네일 다운로드 ---------------- */

let thumbResults = [];
const THUMB_SIZES = [['maxres', '최대'], ['standard', '고화질'], ['high', '높음'], ['medium', '중간'], ['default', '작게']];

// API가 알려준 실제로 있는 크기만 큰 것부터 (maxres는 영상에 따라 없을 수 있다)
const thumbOptions = v => THUMB_SIZES
  .filter(([k]) => v.thumbs[k]?.url)
  .map(([k, label]) => ({ key: k, label, ...v.thumbs[k] }));

const thumbFileName = (v, o) => `${(v.title.replace(/[\\/:*?"<>|\n\r]+/g, ' ').trim().slice(0, 80) || v.id)}_${o.width}x${o.height}.jpg`;

// 다른 사이트 이미지는 a[download]로 바로 저장되지 않아 blob으로 받아 저장한다.
// 브라우저가 막으면(CORS) 새 탭으로 열어 직접 저장하게 한다.
async function downloadImage(url, filename) {
  try {
    const res = await fetch(url, { mode: 'cors' });
    if (!res.ok) throw new Error(String(res.status));
    const blob = await res.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    return true;
  } catch {
    window.open(url, '_blank', 'noopener');
    toast('바로 저장이 막혀 새 탭으로 열었습니다. 이미지를 우클릭해 저장해 주세요.');
    return false;
  }
}

async function runThumbs() {
  const lines = $('#tInput').value.split('\n').map(s => s.trim()).filter(Boolean);
  const ids = unique(lines.map(parseVideoId).filter(Boolean));
  const bad = lines.filter(l => !parseVideoId(l));
  if (!ids.length) return toast('영상 URL이나 ID를 입력해 주세요.');

  const vids = [];
  let checked = 0, quotaHit = false;
  try {
    for (const part of chunk(ids, 50)) {
      setStatus('#tStatus', `영상 ${ids.length}개 확인 중… ${checked}개 완료`, 'busy');
      vids.push(...await fetchVideos(part));
      checked += part.length;
    }
  } catch (e) {
    if (!isQuotaError(e) || !vids.length) throw e;
    quotaHit = true;
  }
  thumbResults = vids;
  const missing = checked - vids.length;

  const body = block($('#tResult'), {
    title: `썸네일 ${vids.length}개`,
    sub: [missing ? `비공개·삭제 등으로 ${missing}개를 불러오지 못했습니다` : '', bad.length ? `인식하지 못한 줄 ${bad.length}개` : ''].filter(Boolean).join(' · '),
    actions: vids.length > 1 ? [{
      label: '전체를 가장 큰 크기로 받기',
      run: async () => {
        for (const v of thumbResults) {
          const best = thumbOptions(v)[0];
          if (!best) continue;
          // 한 번이라도 막히면 탭이 여러 개 열리지 않도록 멈춘다
          if (!await downloadImage(best.url, thumbFileName(v, best))) break;
          await new Promise(r => setTimeout(r, 300));
        }
      },
    }] : [],
  });
  body.innerHTML = `<div class="thumb-grid">${vids.map((v, i) => {
    const opts = thumbOptions(v);
    const best = opts[0];
    return `<figure class="thumb-card">
      ${best ? `<a href="${esc(best.url)}" target="_blank" rel="noopener" class="thumb-img"><img src="${esc(best.url)}" alt="" loading="lazy"></a>` : '<div class="thumb-img empty">썸네일 없음</div>'}
      <figcaption>
        <a class="thumb-title" href="${esc(v.url)}" target="_blank" rel="noopener">${esc(v.title)}</a>
        <div class="muted">${esc(v.channelTitle)}</div>
        <div class="thumb-sizes">${opts.map(o => `<button type="button" class="ghost small" data-i="${i}" data-size="${o.key}">${o.label} ${o.width}×${o.height}</button>`).join('')}</div>
      </figcaption>
    </figure>`;
  }).join('')}</div>`;
  body.onclick = e => {
    const btn = e.target.closest('[data-size]');
    if (!btn) return;
    const v = thumbResults[+btn.dataset.i];
    const o = thumbOptions(v).find(x => x.key === btn.dataset.size);
    if (o) downloadImage(o.url, thumbFileName(v, o));
  };
  if (quotaHit) quotaNotice('#tStatus', `영상 ${ids.length}개 중 ${checked}개까지만 불러왔습니다.`);
  if (vids.length) addRecent('thumbs', vids.length > 1 ? `${vids[0].title} 외 ${vids.length - 1}개` : vids[0].title);
}

/* ---------------- 탭: 설정 ---------------- */

function initSettings() {
  const input = $('#keyInput');
  input.value = getKey();
  $('#keyRemember').checked = store('yt_api_key') !== null || !memKey;
  $('#keyShow').onclick = () => {
    input.type = input.type === 'password' ? 'text' : 'password';
    $('#keyShow').textContent = input.type === 'password' ? '보기' : '숨기기';
  };
  $('#keySave').onclick = () => {
    const k = input.value.trim();
    if (!k) return setStatus('#keyMsg', 'API 키를 입력해 주세요.', 'error');
    memKey = k;
    store('yt_api_key', $('#keyRemember').checked ? k : null);
    renderStatus();
    setStatus('#keyMsg', '저장했습니다. “연결 테스트”로 확인해 보세요.', 'ok');
  };
  $('#keyTest').onclick = () => run($('#keyTest'), '#keyMsg', async () => {
    if (input.value.trim() && input.value.trim() !== getKey()) $('#keySave').onclick();
    setStatus('#keyMsg', '테스트 중…', 'busy');
    await yt('videos', { part: 'id', id: 'dQw4w9WgXcQ' });
    setStatus('#keyMsg', '연결 성공! 이제 다른 탭에서 데이터를 추출할 수 있습니다.', 'ok');
  });
  $('#keyDelete').onclick = () => {
    memKey = '';
    store('yt_api_key', null);
    input.value = '';
    renderStatus();
    setStatus('#keyMsg', 'API 키를 삭제했습니다.', '');
  };
}

/* ---------------- 첫 방문 API 키 팝업 ---------------- */

// 테스트 호출이 통과하면 키를 확정한다. 할당량 초과는 키 자체는 유효하다는 뜻이라 통과로 본다.
async function verifyKey(k) {
  const prev = memKey;
  memKey = k;
  try {
    await yt('videos', { part: 'id', id: 'dQw4w9WgXcQ' });
  } catch (e) {
    if (e.reason !== 'quotaExceeded') { memKey = prev; throw e; }
  }
}

function openKeyModal() {
  if (!$('#mSteps').firstChild) $('#mSteps').append($('#tab-settings .steps').cloneNode(true));
  $('#keyModal').hidden = false;
  document.body.classList.add('modal-open');
  setTimeout(() => $('#mKey').focus(), 50);
}

function closeKeyModal() {
  $('#keyModal').hidden = true;
  document.body.classList.remove('modal-open');
}

function initKeyModal() {
  $('#mSave').onclick = () => run($('#mSave'), '#mMsg', async () => {
    const k = $('#mKey').value.trim();
    if (!k) throw new Error('API 키를 입력해 주세요.');
    setStatus('#mMsg', '키 확인 중…', 'busy');
    await verifyKey(k);
    store('yt_api_key', $('#mRemember').checked ? k : null);
    $('#keyInput').value = k;
    renderStatus();
    closeKeyModal();
    toast('API 키가 연결되었습니다.');
  });
  $('#mKey').onkeydown = e => { if (e.key === 'Enter') $('#mSave').click(); };
  $('#mClose').onclick = closeKeyModal;
  $('#keyModal').onclick = e => { if (e.target === $('#keyModal')) closeKeyModal(); };
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('#keyModal').hidden) closeKeyModal(); });
  $('#keyStatus').onclick = () => (getKey() ? switchTab('settings') : openKeyModal());
}

/* ---------------- 배경 눈 (서울) ----------------
 * Open-Meteo(키 불필요)로 서울의 현재 날씨를 받아 눈이 올 때만 배경에 눈을 내린다. 그 밖의 날씨는 배경을 바꾸지 않는다.
 * 주소에 ?weather=snow를 붙이면 눈 내리는 배경을 미리 볼 수 있다.
 */
const SEOUL = { lat: 37.5665, lon: 126.978 };
const WEATHER_TTL = 20 * 60 * 1000;

// WMO 날씨 코드 → 눈의 세기 (0 = 눈 아님)
function snowLevel(code) {
  if (code === 71 || code === 77) return 1;
  if (code === 73 || code === 85) return 2;
  if (code === 75 || code === 86) return 3;
  return 0;
}

const SnowFx = (() => {
  const canvas = $('#weatherFx');
  const ctx = canvas.getContext('2d');
  let level = 0, flakes = [], raf = 0, running = false, w = 0, h = 0;

  function resize() {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    w = innerWidth; h = innerHeight;
    canvas.width = w * dpr; canvas.height = h * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    seed();
  }
  function make(anywhere) {
    const r = Math.random;
    return { x: r() * w, y: anywhere ? r() * h : -10, s: 1.2 + r() * 2.8, v: .5 + r() * 1.1, p: r() * Math.PI * 2, a: .5 + r() * .45 };
  }
  function seed() {
    const count = [0, 70, 130, 210][level] * (w * h) / (1440 * 900);
    flakes = Array.from({ length: Math.round(count) }, () => make(true));
  }
  function frame(t) {
    ctx.clearRect(0, 0, w, h);
    for (const f of flakes) {
      f.y += f.v; f.x += Math.sin(t / 1400 + f.p) * 0.45;
      if (f.y > h + 10) Object.assign(f, make(false));
      ctx.fillStyle = `rgba(255,255,255,${f.a})`;
      ctx.beginPath(); ctx.arc(f.x, f.y, f.s, 0, Math.PI * 2); ctx.fill();
    }
    raf = requestAnimationFrame(frame);
  }
  function start() {
    if (running || !flakes.length || document.hidden) return;
    running = true; raf = requestAnimationFrame(frame);
  }
  function stop() {
    running = false; cancelAnimationFrame(raf); ctx.clearRect(0, 0, w, h);
  }
  addEventListener('resize', () => { resize(); if (running) { stop(); start(); } });
  document.addEventListener('visibilitychange', () => (document.hidden ? stop() : motionOn() && start()));
  resize();
  return {
    set(lv) { stop(); level = lv; seed(); if (motionOn()) start(); },
    start, stop,
  };
})();

const motionOn = () => !document.body.classList.contains('motion-off');

// 배경 빛이 화면 전체를 천천히 떠다니게 한다. 빛마다 주기가 다른 사인파 두 개를 겹쳐
// 서로 맞물리지 않는 느린 경로를 만들고, 밝기도 따로 숨 쉬듯 바뀐다.
const LightDrift = (() => {
  const TAU = Math.PI * 2;
  const rnd = (a, b) => a + Math.random() * (b - a);
  const lights = [...document.querySelectorAll('.ambient span, .ambient i')].map(el => {
    const small = el.tagName === 'I';
    const px = small ? rnd(25, 45) : rnd(45, 90);   // 가로로 한 번 오가는 데 걸리는 초
    const py = px * rnd(0.7, 1.3);
    return {
      el, small, w: 0, h: 0,
      x: [px, px * rnd(0.3, 0.45), rnd(0, TAU), rnd(0, TAU)],
      y: [py, py * rnd(0.3, 0.45), rnd(0, TAU), rnd(0, TAU)],
      glow: [small ? rnd(6, 11) : rnd(14, 24), rnd(0, TAU)],
    };
  });
  let raf = 0, running = false;
  const measure = () => lights.forEach(l => { l.w = l.el.offsetWidth; l.h = l.el.offsetHeight; });
  // 0~1 범위를 약간 넘나들어 가장자리 밖까지 흘러갔다 돌아온다
  const path = ([p1, p2, a, b], t) => 0.5 + 0.44 * Math.sin(TAU * t / p1 + a) + 0.12 * Math.sin(TAU * t / p2 + b);
  function render(ms) {
    const t = ms / 1000, W = innerWidth, H = innerHeight;
    for (const l of lights) {
      const x = path(l.x, t) * W - l.w / 2, y = path(l.y, t) * H - l.h / 2;
      const g = 0.5 + 0.5 * Math.sin(TAU * t / l.glow[0] + l.glow[1]);
      l.el.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0)`;
      l.el.style.opacity = (l.small ? 0.2 + 0.8 * g : 0.55 + 0.45 * g).toFixed(3);
    }
  }
  function frame(ms) { render(ms); raf = requestAnimationFrame(frame); }
  addEventListener('resize', () => { measure(); render(performance.now()); });
  document.addEventListener('visibilitychange', () => (document.hidden ? stop() : motionOn() && start()));
  function start() { if (!running && !document.hidden) { running = true; raf = requestAnimationFrame(frame); } }
  function stop() { running = false; cancelAnimationFrame(raf); }
  measure();
  render(performance.now()); // 꺼진 상태에서도 빛이 화면 곳곳에 놓이도록 한 번 그린다
  return { start, stop };
})();

function setMotion(on) {
  document.body.classList.toggle('motion-off', !on);
  const btn = $('#motionToggle');
  btn.textContent = on ? '배경 움직임 끄기' : '배경 움직임 켜기';
  btn.setAttribute('aria-pressed', String(!on));
  store('yt_motion', on ? 'on' : 'off');
  if (on) { SnowFx.start(); LightDrift.start(); } else { SnowFx.stop(); LightDrift.stop(); }
}

function applySnow(level) {
  SnowFx.set(level);
  $('#motionToggle').title = level ? '서울에 눈이 와서 배경에도 눈이 내립니다' : '';
}

async function loadWeather() {
  if (new URLSearchParams(location.search).get('weather') === 'snow') return applySnow(2);
  try {
    const cached = JSON.parse(store('yt_weather') || 'null');
    if (cached && Date.now() - cached.at < WEATHER_TTL) return applySnow(snowLevel(cached.code));
  } catch { /* 캐시가 깨졌으면 새로 받는다 */ }
  try {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${SEOUL.lat}&longitude=${SEOUL.lon}&current=weather_code&timezone=Asia%2FSeoul`;
    const code = (await (await fetch(url)).json()).current?.weather_code;
    if (code == null) return;
    store('yt_weather', JSON.stringify({ at: Date.now(), code }));
    applySnow(snowLevel(code));
  } catch { /* 날씨를 못 받으면 눈 없이 기본 배경 그대로 둔다 */ }
}

/* ---------------- 홈 · 최근 작업 ----------------
 * 분석을 실행할 때마다 그 탭의 입력값을 통째로 저장해 두고(로그인한 계정에, 서버에 못 닿으면 이 브라우저에), 홈에서 누르면 다시 채워 준다.
 * 다시 실행은 하지 않는다 (할당량이 쓰이므로 직접 누르게 한다).
 */
const RECENT_MAX = 8;
const TAB_NAMES = { channels: '채널 비교·분석', single: '단일 영상 분석', videos: '여러 영상 비교', search: '키워드 검색', comments: '단일 영상 분석', vision: '단일 영상 분석', thumbs: '썸네일' };

// on이면 계정(서버)에 저장된 목록을 쓴다. 서버에 못 닿으면 예전처럼 브라우저에 저장한다.
const recentAcct = { on: false, items: [], timer: null };

function localRecent() {
  try { return JSON.parse(store('yt_recent') || '[]'); } catch { return []; }
}

function loadRecent() {
  return recentAcct.on ? recentAcct.items.map(r => ({ ...r })) : localRecent();
}

function saveRecent(list) {
  list = list.slice(0, RECENT_MAX);
  if (!recentAcct.on) { store('yt_recent', list.length ? JSON.stringify(list) : null); return; }
  recentAcct.items = list;
  clearTimeout(recentAcct.timer);
  recentAcct.timer = setTimeout(flushRecent, 400);
}

function flushRecent() {
  if (!recentAcct.timer) return Promise.resolve();
  clearTimeout(recentAcct.timer);
  recentAcct.timer = null;
  return api('recent', { items: recentAcct.items }).catch(e => console.warn('최근 작업 저장 실패', e.message));
}

// 로그인하면 계정의 목록을 불러온다. 이 브라우저에만 있던 기록은 처음 한 번 계정으로 옮긴다.
async function loadRecentAccount() {
  recentAcct.on = false;
  if (!currentUser) return renderRecent();
  try {
    const { items } = await api('recent');
    recentAcct.items = Array.isArray(items) ? items : [];
    recentAcct.on = true;
    const local = localRecent();
    const merged = dedupeRecent([...recentAcct.items, ...local]).slice(0, RECENT_MAX);
    if (local.length || merged.length !== recentAcct.items.length) saveRecent(merged);
    if (local.length) store('yt_recent', null);
  } catch {
    recentAcct.on = false;
  }
  renderRecent();
}

function snapshotPanel(name) {
  const values = {};
  $('#tab-' + name).querySelectorAll('input[id], textarea[id], select[id]').forEach(el => {
    values[el.id] = el.type === 'checkbox' || el.type === 'radio' ? el.checked : el.value;
  });
  return values;
}

// 같은 기록인지 가리는 기준. 단일 영상 분석은 옵션이 달라도 같은 영상이면 같은 기록으로 본다(예전 댓글·영상 AI 탭 기록 포함).
function recentKey(r) {
  if (['single', 'comments', 'vision'].includes(r.tab)) {
    const id = parseVideoId(r.values?.oVideo || r.values?.cVideo || r.values?.gVideo || '');
    if (id) return 'single:' + id;
  }
  return JSON.stringify([r.tab, r.values]);
}

// 최신 순으로 두고 같은 기록은 가장 최근 1건만 남긴다
function dedupeRecent(list) {
  const seen = new Set();
  return [...list].sort((a, b) => b.at - a.at).filter(r => { const k = recentKey(r); if (seen.has(k)) return false; seen.add(k); return true; });
}

function addRecent(tab, label) {
  const item = { tab, label: String(label || '').slice(0, 80), values: snapshotPanel(tab), at: Date.now() };
  saveRecent(dedupeRecent([item, ...loadRecent()]));
}

function restoreRecent(item) {
  // 예전 탭(댓글 분석, 영상 AI 분석) 기록은 단일 영상 분석으로 연다
  if (item.tab === 'comments' || item.tab === 'vision') {
    const v = item.values.cVideo || item.values.gVideo || '';
    item = { ...item, tab: 'single', values: { ...item.values, oVideo: v } };
  }
  resetPanel(item.tab);
  for (const [id, v] of Object.entries(item.values)) {
    const el = document.getElementById(id);
    if (!el) continue;
    if (el.type === 'checkbox' || el.type === 'radio') el.checked = v; else el.value = v;
  }
  if (item.tab === 'search') updateSearchCost();
  if (item.tab === 'channels') { syncChTypeInfo(); syncChScope(); }
  if (item.tab === 'single') { updateSavedHint(); updateVisionHint(); }
  switchTab(item.tab);
  window.scrollTo({ top: 0 });
  toast('그때 입력한 내용을 채웠습니다. 실행 버튼을 눌러 주세요.');
}

function timeAgo(ms) {
  const m = Math.round((Date.now() - ms) / 60000);
  if (m < 1) return '방금';
  if (m < 60) return `${m}분 전`;
  if (m < 60 * 24) return `${Math.round(m / 60)}시간 전`;
  if (m < 60 * 24 * 7) return `${Math.round(m / 1440)}일 전`;
  return fmt.date(ms);
}

function renderRecent() {
  const list = loadRecent();
  $('#recentClear').hidden = !list.length;
  $('#recentList').innerHTML = list.length
    ? `<ul class="recent">${list.map((r, i) => `
        <li>
          <button type="button" class="recent-item" data-i="${i}">
            <span class="tag">${esc(TAB_NAMES[r.tab] || r.tab)}</span>
            <span class="recent-label">${esc(r.label)}</span>
            <span class="muted recent-time">${timeAgo(r.at)}</span>
          </button>
          <button type="button" class="row-del" data-del="${i}" title="기록에서 삭제" aria-label="기록에서 삭제">×</button>
        </li>`).join('')}</ul>`
    : '<p class="empty-note">아직 기록이 없습니다. 분석을 실행하면 여기에 모입니다.</p>';
}

function renderHomeSteps() {
  const el = $('#stepKeyState');
  if (!el) return;
  el.innerHTML = getKey()
    ? '<span class="tag done">완료</span>'
    : '<button type="button" class="ghost small" id="stepKeyBtn">연결하기</button>';
  $('#stepKey').classList.toggle('done', !!getKey());
  const btn = $('#stepKeyBtn');
  if (btn) btn.onclick = openKeyModal;
}

function initHome() {
  $('#tab-home .feature-grid').onclick = e => {
    const f = e.target.closest('[data-go]');
    if (!f) return;
    switchTab(f.dataset.go);
    window.scrollTo({ top: 0 });
  };
  $('#recentList').onclick = e => {
    const del = e.target.closest('[data-del]');
    const list = loadRecent();
    if (del) {
      list.splice(+del.dataset.del, 1);
      saveRecent(list);
      return renderRecent();
    }
    const item = e.target.closest('.recent-item');
    if (item && list[+item.dataset.i]) restoreRecent(list[+item.dataset.i]);
  };
  $('#recentClear').onclick = () => {
    if (!confirm('최근 작업 기록을 모두 지울까요?')) return;
    saveRecent([]);
    renderRecent();
  };
  $('#homeLink').onclick = e => {
    e.preventDefault();
    switchTab('home');
    window.scrollTo({ top: 0 });
  };
}

/* ---------------- 탭 전환 · 초기화 ---------------- */

// 탭 이름을 누르면 그 탭의 입력값·결과를 처음 상태로 되돌린다 (API 키 설정 탭은 키가 지워지지 않도록 제외)
const PANEL_RESULTS = {
  channels: ['#chResult', '#chDetail'],
  videos: ['#vResult'],
  search: ['#sResult'],
  single: ['#oHead', '#oOverview', '#cResult', '#gResult', '#gCheckResult'],
  thumbs: ['#tResult'],
};

function resetPanel(name) {
  if (!PANEL_RESULTS[name]) return;
  const panel = $('#tab-' + name);
  panel.querySelectorAll('input, textarea, select').forEach(el => {
    if (el.tagName === 'SELECT') el.selectedIndex = Math.max(0, [...el.options].findIndex(o => o.defaultSelected));
    else if (el.type === 'checkbox' || el.type === 'radio') el.checked = el.defaultChecked;
    else el.value = el.defaultValue;
  });
  panel.querySelectorAll('.status-line').forEach(el => setStatus('#' + el.id, ''));
  PANEL_RESULTS[name].forEach(sel => { $(sel).innerHTML = ''; });
  window.dispatchEvent(new CustomEvent('panelreset', { detail: name }));
  if (name === 'channels') {
    channelResults = [];
    $('#chMore').hidden = true;
    $('#chMoreBtn').setAttribute('aria-expanded', 'false');
    syncChTypeInfo();
    syncChScope();
  }
  if (name === 'videos') videoResults = [];
  if (name === 'search') { searchSession = null; searchResults = []; updateSearchCost(); }
  if (name === 'single') {
    vision.ctrl?.abort(); Object.assign(vision, { video: null, result: null, ctrl: null, timer: null });
    aiStop(); commentData = { video: null, comments: [] };
    singleVideo = null;
    renderSingle();
    showSub('overview');
    setTimeout(() => { updateVisionHint(); updateSavedHint(); });
  }
  if (name === 'thumbs') thumbResults = [];
}

function switchTab(name) {
  document.querySelectorAll('.tabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === name));
  document.querySelectorAll('.panel').forEach(p => p.classList.toggle('active', p.id === 'tab-' + name));
  if (name === 'home') renderRecent();
}

function init() {
  document.querySelectorAll('.tabs button').forEach(b => {
    b.onclick = () => {
      switchTab(b.dataset.tab);
      window.scrollTo({ top: 0 });
    };
  });
  $('#chRun').onclick = () => run($('#chRun'), '#chStatus', runChannels);
  $('#chMoreBtn').onclick = () => {
    const open = $('#chMore').hidden;
    $('#chMore').hidden = !open;
    $('#chMoreBtn').setAttribute('aria-expanded', String(open));
  };
  ['#chVideoOn', '#chN', '#chTopN', '#chSort', '#chScopeCount', '#chFrom', '#chTo', '#chModeRecent', '#chModeDate', '#chModeTop', '#chModeAll'].forEach(sel => { $(sel).onchange = syncChScope; });
  $('#chType').addEventListener('change', syncChScope);
  syncChScope();
  $('#chType').onchange = syncChTypeInfo;
  $('#vRun').onclick = () => run($('#vRun'), '#vStatus', runVideos);
  $('#vResult').addEventListener('click', e => {
    const b = e.target.closest('[data-to-single]');
    if (b) goSingle(b.dataset.toSingle);
  });
  $('#trRun').onclick = () => run($('#trRun'), '#trStatus', runTrending);
  $('#sRun').onclick = () => run($('#sRun'), '#sStatus', runSearch);
  $('#cRun').onclick = () => run($('#cRun'), '#cStatus', runComments);
  $('#tRun').onclick = () => run($('#tRun'), '#tStatus', runThumbs);
  ['#sQuery', '#sExTitle', '#sExDesc', '#sExTags', '#sExChannel'].forEach(s => {
    $(s).onkeydown = e => { if (e.key === 'Enter') $('#sRun').click(); };
  });
  $('#oRun').onclick = () => run($('#oRun'), '#oStatus', runSingle);
  $('#oVideo').onkeydown = e => { if (e.key === 'Enter') $('#oRun').click(); };
  $('#oVideo').addEventListener('input', () => { updateVisionHint(); updateSavedHint(); });
  $('#tab-single .subtabs').onclick = e => { const b = e.target.closest('[data-sub]'); if (b) showSub(b.dataset.sub); };
  renderSingle();
  $('#tab-single').addEventListener('click', e => {
    const o = e.target.closest('[data-vopen]'), d = e.target.closest('[data-vdel]');
    if (o) openVision(o.dataset.vopen);
    if (d) deleteVision(d.dataset.vdel);
  });
  $('#gRun').onclick = () => runVision();
  $('#gCheck').onclick = () => checkVision();
  $('#tab-single').addEventListener('click', e => {
    const o = e.target.closest('[data-hopen]'), d = e.target.closest('[data-hdel]');
    if (o) openSaved(o.dataset.hopen);
    if (d) deleteSaved(d.dataset.hdel);
  });
  $('#cKeywords').oninput = () => renderComments();
  ['#sType', '#sCount', '#sPeriod'].forEach(s => { $(s).onchange = updateSearchCost; });
  $('#sCountCustom').oninput = updateSearchCost;
  // 결과 화면에 나중에 그려지는 ⓘ 버튼도 동작하도록 문서 전체에서 받는다
  document.addEventListener('click', e => {
    const btn = e.target.closest('.info-btn[data-pop]');
    if (btn) { e.preventDefault(); toggleInfo(btn.dataset.pop); return; }
    if (!e.target.closest('.info-pop')) closeInfos();
  });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeInfos(); });
  $('#sCountCustom').onkeydown = e => { if (e.key === 'Enter') $('#sRun').click(); };
  updateSearchCost();
  initSettings();
  $('#logoutBtn').onclick = logout;
  initKeyModal();
  initHome();
  const pickers = {
    channels: initPicker($('#tab-channels .picker'), { type: 'channel', target: '#chInput', toUrl: id => `https://www.youtube.com/channel/${id}` }),
    videos: initPicker($('#tab-videos .picker'), { type: 'video', target: '#vInput', toUrl: id => `https://www.youtube.com/watch?v=${id}` }),
    thumbs: initPicker($('#tab-thumbs .picker'), { type: 'video', target: '#tInput', toUrl: id => `https://www.youtube.com/watch?v=${id}` }),
    single: initPicker($('#tab-single .picker'), { type: 'video', target: '#oVideo', toUrl: id => `https://www.youtube.com/watch?v=${id}`, single: true }),
  };
  window.addEventListener('panelreset', e => pickers[e.detail]?.reset());
  // 탭을 오가도 결과는 남겨 두고, 지우고 싶을 때만 "새로 시작"으로 그 탭을 처음 상태로 돌린다
  Object.keys(PANEL_RESULTS).forEach(name => {
    // 첫 입력칸 안내 문구 바로 옆에 둔다
    const head = $(`#tab-${name} .card .field > span`);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'restart';
    btn.textContent = '↺ 새로 시작';
    btn.title = '이 탭의 입력값과 결과를 모두 지웁니다';
    btn.onclick = e => {
      e.preventDefault(); // label 안에 있어 입력칸으로 포커스가 넘어가지 않게 한다
      const hasResult = PANEL_RESULTS[name].some(sel => $(sel).innerHTML.trim());
      if (hasResult && !confirm('이 탭의 입력값과 결과를 모두 지우고 새로 시작할까요?')) return;
      resetPanel(name);
      toast('새로 시작합니다.');
    };
    head.append(btn);
  });
  const savedMotion = store('yt_motion');
  setMotion(savedMotion ? savedMotion === 'on' : !matchMedia('(prefers-reduced-motion: reduce)').matches);
  $('#motionToggle').onclick = () => setMotion(!motionOn());
  loadWeather();
  setInterval(loadWeather, WEATHER_TTL);
  renderStatus();
  switchTab('home');
  initLogin();
}

init();
