/*!
 * 時程表：畫面與互動
 * - 訪客只能看：資料直接從 GitHub repo 裡的 schedule.json 讀取
 * - 只有管理者能改：用「只對這個 repo 有寫入權限」的 GitHub 權杖登入，
 *   變更會直接存回 repo，所有人重新整理（或等自動更新）就會看到
 */
(() => {
  'use strict';
  const C = window.ScheduleCore;
  const { DAY, HOUR, MIN, pad } = C;

  // ================= 設定 =================
  const BASE = new URL('.', (document.currentScript && document.currentScript.src) || location.href);
  const CFG = (() => {
    const c = Object.assign({ owner: '', repo: '', branch: 'main', path: 'schedule.json', pollSeconds: 90 }, window.SCHEDULE_CONFIG || {});
    const m = /^([a-z0-9-]+)\.github\.io$/i.exec(location.hostname);
    if (m) {
      if (!c.owner) c.owner = m[1];
      if (!c.repo) {
        const seg = location.pathname.split('/').filter(Boolean)[0];
        c.repo = seg && !/\.html?$/i.test(seg) ? decodeURIComponent(seg) : m[1] + '.github.io';
      }
    }
    c.pollSeconds = Math.max(30, Number(c.pollSeconds) || 90);
    return c;
  })();
  const REPO = CFG.owner && CFG.repo ? CFG.owner + '/' + CFG.repo : '';
  const API = 'https://api.github.com';
  const KEY_TOKEN = 'schedule.token:' + REPO.toLowerCase();
  const KEY_OPS = 'schedule.ops:' + REPO.toLowerCase();
  const KEY_LASTCAT = 'schedule.lastcat:' + REPO.toLowerCase();

  const store = {
    get(k) { try { return localStorage.getItem(k) || sessionStorage.getItem(k); } catch (e) { return null; } },
    set(k, v, sessionOnly) { try { (sessionOnly ? sessionStorage : localStorage).setItem(k, v); } catch (e) { /* 無痕模式等 */ } },
    del(k) { try { localStorage.removeItem(k); sessionStorage.removeItem(k); } catch (e) { /* ignore */ } }
  };

  // ================= 狀態 =================
  const S = {
    remote: null,      // GitHub 上的版本
    sha: null,         // 檔案版本（存檔時需要）
    ops: [],           // 還沒存上去的變更
    data: null,        // 畫面上顯示的 = remote + ops
    token: '', owner: false,
    sync: 'saved', syncMsg: '', saving: false, saveAgain: false, saveTimer: 0,
    loadError: '', loadedAt: 0, fetchSeq: 0, dataVersion: 0,
    needScroll: true, today: null, sum: null, sumAt: 0, nowBoundary: Infinity,
    tl: null, firstTarget: null, dragJustEnded: false, toastTimer: 0, pollTimer: 0,
    mode: null, sel: new Map(), clip: null, toastAction: false
  };

  // ================= DOM 小工具 =================
  const $ = (sel, root) => (root || document).querySelector(sel);
  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    if (props) {
      for (const k of Object.keys(props)) {
        const v = props[k];
        if (v == null || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k === 'style') {
          for (const sk of Object.keys(v)) {
            if (v[sk] == null || v[sk] === '') continue;
            if (sk.startsWith('--')) el.style.setProperty(sk, v[sk]); else el.style[sk] = v[sk];
          }
        } else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
        else if (k === 'value') el.value = v;
        else if (k === 'checked' || k === 'disabled' || k === 'hidden') el[k] = !!v;
        else if (v === true) el.setAttribute(k, '');
        else el.setAttribute(k, String(v));
      }
    }
    add(el, kids);
    return el;
  }
  function add(el, kids) {
    for (const c of kids) {
      if (c == null || c === false || c === '') continue;
      if (Array.isArray(c)) add(el, c);
      else el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
  }
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const finePointer = () => window.matchMedia && matchMedia('(pointer: fine)').matches;

  function linkify(text) {
    const frag = document.createDocumentFragment();
    const re = /https?:\/\/[^\s<>"'）)】」]+/g;
    let last = 0, m;
    while ((m = re.exec(text))) {
      frag.append(text.slice(last, m.index));
      frag.append(h('a', { href: m[0], target: '_blank', rel: 'noopener noreferrer nofollow' }, m[0]));
      last = m.index + m[0].length;
    }
    frag.append(text.slice(last));
    return frag;
  }
  function toast(msg, isErr, action) {
    const t = $('#toast');
    t.textContent = '';
    t.append(h('span', null, msg));
    if (action) {
      t.append(h('button', { type: 'button', class: 'toast__btn', onclick: () => {
        t.classList.remove('is-on'); S.toastAction = false; action.run();
      } }, action.label));
    }
    S.toastAction = !!action;
    t.classList.toggle('is-err', !!isErr);
    t.classList.toggle('has-action', !!action);
    t.classList.add('is-on');
    clearTimeout(S.toastTimer);
    S.toastTimer = setTimeout(() => { t.classList.remove('is-on'); S.toastAction = false; }, action ? 8000 : isErr ? 6500 : 2800);
  }

  // ================= 時間與文字 =================
  const tz = () => ((S.data || S.remote) ? (S.data || S.remote).meta.timeZone : 'Asia/Taipei');
  const now = () => C.nowIn(tz());
  const tzName = () => (tz() === 'Asia/Taipei' ? '台灣時間' : tz().split('/').pop().replace(/_/g, ' ') + ' 時間');
  function isoNow() {
    const n = now(), real = Math.floor(Date.now() / 1000);
    const off = Math.round((n - real) / 60), a = Math.abs(off);
    return C.dateTimeStr(n) + (off >= 0 ? '+' : '-') + pad(Math.floor(a / 60)) + ':' + pad(a % 60);
  }
  function relWord(sec) {
    const d = C.dayOf(sec) - C.dayOf(now());
    return d === 0 ? '今天' : d === 1 ? '明天' : d === 2 ? '後天' : d === -1 ? '昨天' : '';
  }
  const dayLabel = sec => relWord(sec) || C.fmtMD(sec);
  const tm = sec => C.timeStr(sec, C.hasSec(sec));
  function rangeText(o) {
    if (o.ev.allDay) {
      const n = Math.round((o.e - o.s) / DAY);
      return n <= 1 ? C.fmtMD(o.s) + ' 整天' : C.fmtMD(o.s) + ' – ' + C.fmtMD(o.e - DAY) + '（' + n + ' 天）';
    }
    const ws = C.hasSec(o.s) || C.hasSec(o.e);
    if (C.dayOf(o.s) === C.dayOf(o.e - 1)) return C.fmtMD(o.s) + ' ' + C.timeStr(o.s, ws) + '–' + C.timeStr(o.e, ws);
    return C.fmtMD(o.s) + ' ' + C.timeStr(o.s, ws) + ' – ' + C.fmtMD(o.e) + ' ' + C.timeStr(o.e, ws);
  }
  function blockTime(o, t0, t1) {
    const ws = C.hasSec(o.s) || C.hasSec(o.e) || (t1 - t0) <= MIN;
    const a = (C.dayOf(o.s) === C.dayOf(t0) ? '' : C.fmtMD(o.s) + ' ') + C.timeStr(o.s, ws);
    const b = (C.dayOf(o.e - 1) === C.dayOf(t0) ? '' : C.fmtMD(o.e) + ' ') + C.timeStr(o.e, ws);
    return a + '–' + b;
  }
  const endLabel = (e, t) => (C.dayOf(e - 1) === C.dayOf(t) ? tm(e) : dayLabel(e) + ' ' + tm(e));
  function freeRange(o) {
    if (o.ev.allDay) return dayLabel(o.s) + ' 整天';
    return dayLabel(o.s) + ' ' + tm(o.s) + '–' + (C.dayOf(o.e - 1) === C.dayOf(o.s) ? tm(o.e) : dayLabel(o.e) + ' ' + tm(o.e));
  }
  function untilText(o, t) {
    if (o.ev.allDay) return o.e - t > DAY ? '整天，到 ' + C.fmtMD(o.e - DAY) + ' 為止' : '今天整天';
    const left = o.e - t;
    return '到 ' + endLabel(o.e, t) + '，還有 ' + C.fmtDuration(left, left < 600);
  }

  const FALLBACK_CAT = { id: '', name: '未分類', icon: '', color: '#8792A6', bookable: false };
  const catOf = id => (S.data && S.data.categories.find(c => c.id === id)) || FALLBACK_CAT;
  const labelOf = ev => ev.title || catOf(ev.cat).name;
  const iconName = cat => (cat.icon ? cat.icon + ' ' : '') + cat.name;
  const lastCat = () => {
    const v = store.get(KEY_LASTCAT);
    return v && S.data.categories.some(c => c.id === v) ? v : S.data.categories[0].id;
  };

  // ================= 網址（每一層都能分享） =================
  // #/2026-12（月）  #/2026-12-05（日）  #/2026-12-05/14（時）  #/2026-12-05/14/30（分）
  function parseRoute() {
    const raw = decodeURIComponent(location.hash.replace(/^#\/?/, ''));
    let m = /^(\d{4})-(\d{2})$/.exec(raw);
    if (m && +m[2] >= 1 && +m[2] <= 12) return { level: 'month', y: +m[1], mo: +m[2] };
    m = /^(\d{4}-\d{2}-\d{2})(?:\/(\d{1,2})(?:\/(\d{1,2}))?)?$/.exec(raw);
    if (m) {
      const d = C.parse(m[1]);
      if (!isNaN(d)) {
        const hh = m[2] == null ? null : +m[2], mm = m[3] == null ? null : +m[3];
        if (hh != null && mm != null && hh < 24 && mm < 60) return { level: 'minute', t0: d + hh * HOUR + mm * MIN };
        if (hh != null && hh < 24) return { level: 'hour', t0: d + hh * HOUR };
        return { level: 'day', t0: d };
      }
    }
    const p = C.parts(now());
    return { level: 'month', y: p.y, mo: p.mo };
  }
  function hrefFor(level, t) {
    const p = C.parts(t);
    if (level === 'month') return '#/' + p.y + '-' + pad(p.mo);
    if (level === 'day') return '#/' + C.dateStr(t);
    if (level === 'hour') return '#/' + C.dateStr(t) + '/' + pad(p.h);
    return '#/' + C.dateStr(t) + '/' + pad(p.h) + '/' + pad(p.mi);
  }
  function go(href, force) {
    if (location.hash !== href) location.hash = href;
    else if (force) render(true);
  }

  // ================= GitHub =================
  const encPath = p => p.split('/').map(encodeURIComponent).join('/');
  const contentsUrl = () => API + '/repos/' + encodeURIComponent(CFG.owner) + '/' + encodeURIComponent(CFG.repo) +
    '/contents/' + encPath(CFG.path) + '?ref=' + encodeURIComponent(CFG.branch);
  const authHeaders = extra => Object.assign({ Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + S.token }, extra || {});

  async function apiError(res) {
    let msg = '';
    try { msg = (await res.json()).message || ''; } catch (e) { /* ignore */ }
    const err = new Error();
    if (res.status === 401) { err.code = 'auth'; err.message = '權杖無效或已過期，請重新登入。'; }
    else if (/rate limit/i.test(msg)) err.message = 'GitHub 暫時限制了請求次數，請過幾分鐘再試。';
    else if (res.status === 403 || res.status === 404) {
      err.code = 'perm';
      err.message = '權杖沒有寫入權限：建立權杖時，Repository access 要選 ' + REPO + '，Contents 要設成「Read and write」。';
    } else err.message = 'GitHub 回應錯誤（' + res.status + (msg ? '：' + msg : '') + '）';
    return err;
  }

  // 訪客：同時向 GitHub API（最新）和網站上的檔案（GitHub Pages，約晚 1 分鐘）讀取，用比較新的那份
  async function loadPublic() {
    const tasks = [];
    if (REPO) {
      tasks.push(fetch(contentsUrl(), { headers: { Accept: 'application/vnd.github.raw+json' }, cache: 'no-store' })
        .then(r => { if (!r.ok) throw new Error('GitHub ' + r.status); return r.text(); })
        .then(t => ({ src: 'github', data: JSON.parse(t) })));
    }
    tasks.push(fetch(new URL(CFG.path, BASE).href + '?t=' + Date.now(), { cache: 'no-store' })
      .then(r => { if (!r.ok) throw new Error('site ' + r.status); return r.json(); })
      .then(d => ({ src: 'site', data: d })));
    const res = await Promise.allSettled(tasks);
    const ok = res.filter(r => r.status === 'fulfilled').map(r => r.value);
    if (!ok.length) throw new Error('連不上資料來源，請確認網路後再試一次。');
    const rev = x => Number(x.data && x.data.rev) || 0;
    ok.sort((a, b) => (rev(b) - rev(a)) || (a.src === 'github' ? -1 : 1));
    return ok[0];
  }

  // 管理者：用權杖讀，順便拿到檔案的 sha（存檔需要）
  async function loadOwner() {
    const r = await fetch(contentsUrl(), { headers: authHeaders(), cache: 'no-store' });
    if (r.status === 404) return { data: null, sha: null };
    if (!r.ok) throw await apiError(r);
    const j = await r.json();
    let text = '';
    if (j.encoding === 'base64' && j.content) text = C.base64ToUtf8(j.content);
    else if (j.size > 0) {
      const r2 = await fetch(contentsUrl(), { headers: authHeaders({ Accept: 'application/vnd.github.raw+json' }), cache: 'no-store' });
      if (!r2.ok) throw await apiError(r2);
      text = await r2.text();
    }
    let data = null;
    if (text.trim()) {
      try { data = JSON.parse(text); } catch (e) { throw new Error(CFG.path + ' 的格式壞掉了，請到 GitHub 檢查這個檔案。'); }
    }
    return { data, sha: j.sha || null };
  }

  const defaults = () => ({});

  async function refresh(manual) {
    const seq = ++S.fetchSeq, ver = S.dataVersion;
    try {
      let raw;
      if (S.owner && S.token) {
        const f = await loadOwner();
        if (seq !== S.fetchSeq || ver !== S.dataVersion || S.saving) return; // 存檔期間抓到的舊資料就不用了
        raw = f.data; S.sha = f.sha;
      } else {
        const r = await loadPublic();
        if (seq !== S.fetchSeq) return;
        raw = r.data;
      }
      const n = C.normalize(raw || {}, defaults());
      if (!(S.remote && !S.owner && n.rev < S.remote.rev)) S.remote = n; // 不要被比較舊的快取蓋掉
      S.loadError = ''; S.loadedAt = Date.now();
      S.data = C.applyOps(S.remote, S.owner ? S.ops : []);
      render();
      if (manual) toast('已更新到最新');
      if (S.owner && S.ops.length) scheduleSave(600);
    } catch (e) {
      if (seq !== S.fetchSeq) return;
      if (e.code === 'auth') { handleAuthError(); return; }
      S.loadError = e.message || '讀取失敗';
      if (!S.data) render(); else renderFoot();
      if (manual) toast(S.loadError, true);
    }
  }

  function schedulePoll() {
    clearTimeout(S.pollTimer);
    S.pollTimer = setTimeout(() => {
      if (document.visibilityState === 'visible' && !S.saving && !(S.owner && S.ops.length)) refresh();
      schedulePoll();
    }, CFG.pollSeconds * 1000);
  }

  // ----- 登入／登出 -----
  async function login(token, remember) {
    const t = String(token || '').trim();
    if (!t) throw new Error('請先貼上權杖。');
    if (!/^[A-Za-z0-9_]+$/.test(t)) throw new Error('權杖格式不對，請確認有完整複製（通常以 github_pat_ 開頭）。');
    if (!REPO) throw new Error('找不到 repo 設定，請在 config.js 填入 owner 和 repo。');
    let r;
    try {
      r = await fetch(API + '/repos/' + encodeURIComponent(CFG.owner) + '/' + encodeURIComponent(CFG.repo), {
        headers: { Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + t }, cache: 'no-store'
      });
    } catch (e) { throw new Error('連不上 GitHub，請確認網路後再試一次。'); }
    if (r.status === 401) throw new Error('權杖無效或已過期，請重新建立一個。');
    if (r.status === 404) throw new Error('這個權杖看不到 ' + REPO + '。建立權杖時，Repository access 要選這個 repo。');
    if (!r.ok) throw await apiError(r);
    const repo = await r.json();
    if (repo.permissions && repo.permissions.push === false) throw new Error('這個 GitHub 帳號沒有 ' + REPO + ' 的寫入權限。');
    store.del(KEY_TOKEN);
    store.set(KEY_TOKEN, t, !remember);
    S.token = t; S.owner = true;
    loadStoredOps();
    setSync(S.ops.length ? 'pending' : 'saved');
    await refresh();
  }
  function loadStoredOps() {
    try { const v = JSON.parse(store.get(KEY_OPS) || '[]'); S.ops = Array.isArray(v) ? v : []; } catch (e) { S.ops = []; }
  }
  function persistOps() { if (S.ops.length) store.set(KEY_OPS, JSON.stringify(S.ops)); else store.del(KEY_OPS); }

  function handleAuthError() {
    store.del(KEY_TOKEN);
    S.token = ''; S.owner = false; S.sha = null;
    clearTimeout(S.saveTimer);
    if (S.remote) S.data = C.applyOps(S.remote, []);
    render();
    openLogin('權杖無效或已過期，請貼上新的權杖。' + (S.ops.length ? '還沒儲存的變更仍留在這台裝置上，登入後會自動儲存。' : ''));
  }

  async function flushSaves() {
    while (S.saving) await sleep(200);
    if (S.ops.length) await saveNow();
    while (S.saving) await sleep(200);
  }
  async function logout() {
    if (S.ops.length || S.saving) {
      const c = await ask({
        title: '還有變更沒有儲存', text: '要先儲存到 GitHub 再登出嗎？',
        choices: [{ value: 'save', label: '儲存後登出', kind: 'primary' }, { value: 'drop', label: '放棄這些變更並登出', kind: 'danger' }]
      });
      if (!c) return;
      if (c === 'save') {
        await flushSaves();
        if (S.ops.length) { toast('還沒有儲存成功，先不登出', true); return; }
      }
    }
    S.ops = []; persistOps();
    S.mode = null; S.sel.clear();
    store.del(KEY_TOKEN);
    clearTimeout(S.saveTimer);
    S.token = ''; S.owner = false; S.sha = null;
    if (S.remote) S.data = C.applyOps(S.remote, []);
    render();
    toast('已登出');
    refresh();
  }

  // ----- 儲存 -----
  function setSync(state, msg) { S.sync = state; S.syncMsg = msg || ''; renderTop(); }
  function commit(ops, msg, opts) {
    if (!ops || !ops.length) return;
    const inv = opts && opts.undo && S.data ? C.inverseOps(S.data, ops) : null;
    S.ops.push(...ops);
    persistOps();
    S.data = C.applyOps(S.remote, S.ops);
    render();
    setSync('pending');
    scheduleSave(1200);
    if (inv) toast(msg || '已更新', false, { label: '復原', run: () => commit(inv, '已復原') });
    else toast((msg || '已更新') + '，正在儲存到 GitHub…');
  }
  function scheduleSave(ms) { clearTimeout(S.saveTimer); S.saveTimer = setTimeout(saveNow, ms == null ? 1200 : ms); }

  async function saveNow() {
    clearTimeout(S.saveTimer);
    if (!S.owner || !S.token) return;
    if (!S.ops.length) { setSync('saved'); return; }
    if (S.saving) { S.saveAgain = true; return; }
    S.saving = true;
    setSync('saving');
    const batch = S.ops.slice();
    try {
      for (let attempt = 0; ; attempt++) {
        if (!S.remote) {
          const f = await loadOwner();
          S.remote = C.normalize(f.data || {}, defaults()); S.sha = f.sha;
        }
        const next = C.applyOps(S.remote, batch);
        next.rev = (S.remote.rev || 0) + 1;
        next.updatedAt = isoNow();
        const body = { message: C.commitMessage(S.remote, batch), content: C.utf8ToBase64(C.serialize(next)), branch: CFG.branch };
        if (S.sha) body.sha = S.sha;
        let res;
        try {
          res = await fetch(contentsUrl().split('?')[0], {
            method: 'PUT', headers: authHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(body)
          });
        } catch (e) { throw new Error('連不上 GitHub，變更先留在這台裝置，恢復連線後會再儲存。'); }
        if (res.ok) {
          const j = await res.json().catch(() => ({}));
          S.remote = next;
          S.sha = (j.content && j.content.sha) || null;
          S.dataVersion++;
          S.ops.splice(0, batch.length);
          persistOps();
          S.data = C.applyOps(S.remote, S.ops);
          break;
        }
        if ((res.status === 409 || res.status === 422) && attempt < 3) {
          // 別的裝置剛改過：拿最新版，再把這次的變更套上去
          await sleep(500 * (attempt + 1));
          const f = await loadOwner();
          S.remote = C.normalize(f.data || {}, defaults()); S.sha = f.sha;
          continue;
        }
        throw await apiError(res);
      }
      setSync(S.ops.length ? 'pending' : 'saved');
      renderFoot();
      if (!S.ops.length && !S.toastAction) toast('已儲存，其他人大約 1 分鐘內就會看到');
    } catch (e) {
      setSync('error', e.message);
      toast(e.message, true);
      if (e.code === 'auth') handleAuthError();
    } finally {
      S.saving = false;
      if (S.saveAgain || (S.ops.length && S.sync !== 'error')) { S.saveAgain = false; if (S.ops.length) scheduleSave(400); }
    }
  }

  // ================= 畫面 =================
  function render(routeChanged) {
    if (routeChanged) S.needScroll = true;
    document.body.classList.toggle('is-owner', S.owner);
    // 沒有標題時，訪客看不到最上面那一條；管理者登入時才出現（放編輯工具）
    document.documentElement.classList.toggle('no-top', !(S.owner || (S.data && S.data.meta.title)));
    renderTop();
    renderFoot();
    if (!S.data) { renderLoading(); return; }
    const meta = S.data.meta;
    $('#siteTitle').textContent = meta.title;
    document.title = meta.title || '時程表';
    S.today = C.dayOf(now());
    renderSide();
    renderNotice();
    renderLegend();
    const level = renderView();
    if (S.needScroll) { S.needScroll = false; autoScroll(level); }
  }
  function renderView() {
    if (!S.owner) { S.mode = null; S.sel.clear(); }
    document.body.classList.toggle('is-mode-del', S.mode === 'delete');
    document.body.classList.toggle('is-mode-paste', S.mode === 'paste');
    const r = parseRoute();
    const key = location.hash || '#';
    const old = $('.tl-scroll');
    const keepTop = old && S.viewKey === key ? old.scrollTop : null;   // 自動更新時不要跳回最上面
    if (r.level === 'month') renderMonth(r.y, r.mo); else renderTimeline(r.level, r.t0);
    S.viewKey = key;
    $('#main').classList.toggle('is-tl', r.level !== 'month');
    fitTimeline();
    const box = $('.tl-scroll');
    if (box && keepTop != null) box.scrollTop = keepTop;
    return r.level;
  }
  const isDesktop = () => window.matchMedia('(min-width: 1000px)').matches;
  const topBarH = () => (document.documentElement.classList.contains('no-top') || !$('.top') ? 0 : $('.top').offsetHeight);
  // 時間軸的框剛好填滿畫面剩下的高度
  const appLayout = () => window.matchMedia('(min-width: 1000px) and (min-height: 600px)').matches;
  function fitTimeline() {
    const box = $('.tl-scroll');
    if (!box) return;
    if (appLayout()) { box.style.height = ''; return; }   // 電腦版由版面自動撐滿
    const above = box.getBoundingClientRect().top - $('#main').getBoundingClientRect().top;
    const h = window.innerHeight - topBarH() - (isDesktop() ? 22 : 8) - above - (isDesktop() ? 22 : 10);
    box.style.height = Math.max(280, Math.round(h)) + 'px';
  }
  function renderLoading() {
    $('#bar').textContent = '';
    const v = $('#view');
    v.textContent = '';
    if (S.loadError) {
      v.append(h('div', { class: 'state' }, h('p', null, '讀不到時程資料：' + S.loadError),
        h('button', { type: 'button', class: 'btn', onclick: () => refresh(true) }, '再試一次')));
      const n = $('#now');
      n.textContent = '';
      n.append(h('div', { class: 'now__status' }, h('span', { class: 'dot', 'aria-hidden': 'true' }), '暫時讀不到'));
    } else v.append(h('p', { class: 'state' }, '正在載入時程…'));
  }

  function renderTop() {
    const box = $('#topTools');
    if (!box) return;
    box.textContent = '';
    if (!S.owner) return;
    const labels = { saved: '已儲存', pending: '等待儲存', saving: '儲存中…', error: '儲存失敗，點這裡重試' };
    box.append(
      h('span', { class: 'editing' }, '編輯中'),
      h('button', {
        type: 'button', class: 'sync is-' + S.sync, title: S.syncMsg || (S.sync === 'saved' ? '點一下重新整理' : '點一下立刻儲存'),
        onclick: () => (S.sync === 'saved' ? refresh(true) : saveNow())
      }, labels[S.sync] || ''),
      h('button', { type: 'button', class: 'btn btn--small', onclick: openSettings, disabled: !S.data }, '設定'));
  }

  function renderSide() {
    const t = now();
    const sum = S.sum = C.nowSummary(S.data, t);
    S.sumAt = t;
    const marks = sum.current.map(o => o.e);
    if (sum.upcoming[0]) marks.push(sum.upcoming[0].s);
    S.nowBoundary = marks.length ? Math.min(...marks) : Infinity;
    renderNow(sum, t);
    renderUpcoming(sum);
  }

  function renderNow(sum, t) {
    const el = $('#now');
    el.textContent = '';
    const cur = sum.current[0];
    const cat = cur ? catOf(cur.ev.cat) : null;
    el.classList.toggle('has-status', !!cur);
    if (cat) { el.style.setProperty('--c', cat.color); el.style.setProperty('--t', C.textOn(cat.color)); }
    else { el.style.removeProperty('--c'); el.style.removeProperty('--t'); }
    const p = C.parts(t);
    el.append(h('div', { class: 'now__clock' },
      h('span', { class: 'now__label' }, '現在'),
      h('span', { class: 'now__time num', id: 'nowClock' }, pad(p.h) + ':' + pad(p.mi), h('span', { class: 'sec' }, ':' + pad(p.s))),
      h('span', { class: 'now__tz' }, tzName())));
    // 有打標題時，大字顯示「在做什麼」，類別改成上面的小字
    const headline = cur ? (cur.ev.title || iconName(cat)) : '目前沒有安排';
    if (cur && cur.ev.title) el.append(h('div', { class: 'now__cat' }, iconName(cat)));
    el.append(h('div', { class: 'now__status' + (headline.length > 10 ? ' is-long' : '') },
      h('span', { class: 'dot', 'aria-hidden': 'true' }), headline));
    if (cur) {
      el.append(h('div', { class: 'now__until', id: 'nowUntil' }, untilText(cur, t)));
      if (sum.current.length > 1) {
        el.append(h('div', { class: 'now__also' }, '同時：' + sum.current.slice(1, 3)
          .map(o => iconName(catOf(o.ev.cat)) + (o.ev.title ? '「' + o.ev.title + '」' : '')).join('、')));
      }
    } else if (sum.upcoming[0]) {
      const u = sum.upcoming[0];
      el.append(h('div', { class: 'now__until' }, '下一個安排：' + dayLabel(u.s) + ' ' + (u.ev.allDay ? '整天' : tm(u.s)) + '　' + labelOf(u.ev)));
    }
    if (S.data.categories.some(c => c.bookable)) {
      let nf = sum.nextFree, label = '下一個可預約時段';
      if (nf && cur && nf.key === cur.key) {
        label = '之後的可預約時段';
        nf = sum.upcoming.find(o => catOf(o.ev.cat).bookable) || null;
      }
      let val;
      if (!nf) val = '還沒有排定';
      else if (nf.s <= t) val = ['現在就可以', h('small', null, '到 ' + endLabel(nf.e, t))];
      else val = freeRange(nf);
      el.append(h('button', {
        type: 'button', class: 'now__next', disabled: !nf,
        onclick: nf ? () => go(hrefFor('day', Math.max(nf.s, t))) : null
      }, h('span', { class: 'now__nextlabel' }, label), h('span', { class: 'now__nextval' }, val)));
    }
    if (S.owner) {
      const s0 = Math.floor(t / MIN) * MIN;
      el.append(h('button', { type: 'button', class: 'now__add', onclick: () => openEditor({ preset: { s: s0, e: s0 + HOUR } }) }, '＋ 從現在開始新增'));
    }
  }

  function renderUpcoming(sum) {
    const el = $('#upcoming');
    el.textContent = '';
    el.append(h('h2', { class: 'blockhead' }, '接下來'));
    const list = sum.upcoming.slice(0, 6);
    if (!list.length) {
      el.append(h('p', { class: 'up__empty' }, S.data.events.length ? '近期沒有其他安排。'
        : S.owner ? '還沒有任何安排。點月曆上的日期就能開始新增。' : '還沒有任何安排。'));
      return;
    }
    el.append(h('ul', { class: 'up' }, list.map(o => {
      const cat = catOf(o.ev.cat);
      return h('li', null, h('button', { type: 'button', class: 'up__item', style: { '--c': cat.color }, onclick: () => openOcc(o) },
        h('span', { class: 'up__when' }, dayLabel(o.s), h('b', null, o.ev.allDay ? '整天' : tm(o.s))),
        h('span', { class: 'up__what' }, h('span', { class: 'up__bar', 'aria-hidden': 'true' }),
          h('span', null, iconName(cat) + (o.ev.title ? '：' + o.ev.title : '')))));
    })));
  }

  function renderNotice() {
    const el = $('#notice');
    const txt = S.data.meta.notice;
    el.textContent = '';
    el.hidden = !txt;
    if (txt) el.append(linkify(txt));
  }

  function renderLegend() {
    const el = $('#legend');
    el.textContent = '';
    el.append(h('h2', { class: 'blockhead' }, '顏色代表'),
      h('ul', { class: 'legend__list' }, S.data.categories.map(c =>
        h('li', null, h('span', { class: 'sw', style: { '--c': c.color } }), iconName(c)))));
  }

  function renderFoot() {
    const el = $('#foot');
    el.textContent = '';
    const zone = tz();
    let viewerTz = '';
    try { viewerTz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) { /* ignore */ }
    const differs = viewerTz && C.validTimeZone(viewerTz) && C.tzOffsetLabel(viewerTz) !== C.tzOffsetLabel(zone);
    el.append(h('span', null, '時間都是' + tzName() + '（' + C.tzOffsetLabel(zone) + '）' + (differs ? '，和你裝置的時區不同' : '')));
    if (S.data && S.data.updatedAt) {
      const ms = Date.parse(S.data.updatedAt);
      if (!isNaN(ms)) { const w = C.nowIn(zone, ms); el.append(h('span', null, '最後修改：' + dayLabel(w) + ' ' + C.timeStr(w))); }
    }
    if (S.loadError && S.data) el.append(h('span', null, '暫時連不上 GitHub，顯示的可能不是最新內容'));
    el.append(h('button', { type: 'button', class: 'linkbtn', onclick: () => refresh(true) }, '重新整理'));
    if (S.owner) {
      el.append(h('a', { href: 'https://github.com/' + REPO + '/commits/' + encodeURIComponent(CFG.branch) + '/' + encPath(CFG.path), target: '_blank', rel: 'noopener' }, '修改紀錄'));
      el.append(h('button', { type: 'button', class: 'linkbtn', onclick: logout }, '登出'));
    } else if (REPO) {
      el.append(h('button', { type: 'button', class: 'linkbtn', onclick: () => openLogin() }, '管理者登入'));
    }
  }

  // ----- 工具列 -----
  function renderBar(r) {
    const bar = $('#bar');
    bar.textContent = '';
    const crumbs = h('nav', { class: 'crumbs', 'aria-label': '目前位置' });
    let title, rel = '', prev, next, todayHref, todayText = '今天', prevLabel, nextLabel;
    if (r.level === 'month') {
      title = r.y + ' 年 ' + r.mo + ' 月';
      const a = C.addMonths(r.y, r.mo, -1), b = C.addMonths(r.y, r.mo, 1);
      prev = '#/' + a.y + '-' + pad(a.mo); next = '#/' + b.y + '-' + pad(b.mo);
      prevLabel = '上個月'; nextLabel = '下個月';
      todayHref = hrefFor('month', now());
      crumbs.append(h('span', null, '點日期，可以看那天每個小時的安排'));
    } else {
      const p = C.parts(r.t0), span = LV[r.level].span;
      const items = [[p.y + ' 年 ' + p.mo + ' 月', hrefFor('month', r.t0)]];
      if (r.level !== 'day') items.push([C.fmtLongDate(r.t0), hrefFor('day', r.t0)]);
      if (r.level === 'minute') items.push([pad(p.h) + ' 時', hrefFor('hour', r.t0)]);
      items.forEach(([txt, href], i) => {
        if (i) crumbs.append(h('span', { class: 'crumbs__sep', 'aria-hidden': 'true' }, '›'));
        crumbs.append(h('a', { href }, txt));
      });
      title = r.level === 'day' ? C.fmtLongDate(r.t0)
        : r.level === 'hour' ? C.timeStr(r.t0) + ' – ' + C.timeStr(r.t0 + HOUR)
          : C.timeStr(r.t0, true) + ' – ' + C.timeStr(r.t0 + MIN, true);
      rel = relWord(r.t0);
      prev = hrefFor(r.level, r.t0 - span); next = hrefFor(r.level, r.t0 + span);
      prevLabel = { day: '前一天', hour: '前一小時', minute: '前一分鐘' }[r.level];
      nextLabel = { day: '後一天', hour: '後一小時', minute: '後一分鐘' }[r.level];
      todayHref = hrefFor(r.level, now());
      todayText = r.level === 'day' ? '今天' : '現在';
    }
    const jumpVal = r.level === 'month' ? C.dateStr(C.wall(r.y, r.mo, 1)) : C.dateStr(r.t0);
    const jump = h('input', {
      type: 'date', value: jumpVal, 'aria-label': '跳到日期', title: '跳到日期',
      onchange: e => { const d = C.parse(e.target.value); if (!isNaN(d)) go(r.level === 'month' ? hrefFor('month', d) : hrefFor('day', d)); }
    });
    add(bar, [crumbs,
      h('div', { class: 'period' },
        h('a', { class: 'btn btn--icon', href: prev, 'data-nav': 'prev', 'aria-label': prevLabel, title: prevLabel }, '‹'),
        h('h2', null, title, rel ? h('span', { class: 'rel' }, rel) : null),
        h('a', { class: 'btn btn--icon', href: next, 'data-nav': 'next', 'aria-label': nextLabel, title: nextLabel }, '›')),
      h('span', { class: 'bar__spacer' }),
      h('a', { class: 'btn', href: todayHref, 'data-nav': 'today', onclick: e => { e.preventDefault(); go(todayHref, true); } }, todayText),
      h('label', { class: 'jump' }, h('span', { class: 'sr' }, '跳到日期'), jump),
      S.owner ? h('button', { type: 'button', class: 'btn btn--primary', onclick: () => openEditor({ preset: presetFor(r) }) }, '＋ 新增') : null,
      S.owner ? h('button', {
        type: 'button', class: 'btn' + (S.mode === 'delete' ? ' btn--danger' : ''), 'aria-pressed': S.mode === 'delete' ? 'true' : 'false',
        onclick: () => setMode(S.mode === 'delete' ? null : 'delete')
      }, S.mode === 'delete' ? '結束選取' : '選取刪除') : null]);
  }

  function presetFor(r) {
    const t = now();
    if (r.level === 'month' || r.level === 'day') {
      let day;
      if (r.level === 'day') day = r.t0;
      else { const p = C.parts(t); day = p.y === r.y && p.mo === r.mo ? C.startOfDay(t) : C.wall(r.y, r.mo, 1); }
      const s = day === C.startOfDay(t) ? Math.ceil((t + 1) / HOUR) * HOUR : day + 12 * HOUR;
      return { s, e: s + HOUR };
    }
    return { s: r.t0, e: r.t0 + LV[r.level].def };
  }

  // ----- 月曆 -----
  function renderMonth(y, mo) {
    renderBar({ level: 'month', y, mo });
    S.tl = null;
    const view = $('#view');
    view.textContent = '';
    const ws = S.data.meta.weekStart;
    const first = C.wall(y, mo, 1);
    const offset = C.mod(C.parts(first).wd - ws, 7);
    const rows = Math.ceil((offset + C.daysInMonth(y, mo)) / 7);
    const g0 = first - offset * DAY, g1 = g0 + rows * 7 * DAY;
    const occ = C.expand(S.data.events, g0, g1);
    const byDay = new Map();
    for (const o of occ) {
      const a = Math.max(C.dayOf(o.s), C.dayOf(g0)), b = C.dayOf(Math.min(o.e, g1) - 1);
      for (let d = a; d <= b; d++) { if (!byDay.has(d)) byDay.set(d, []); byDay.get(d).push(o); }
    }
    const t = now(), today = C.dayOf(t);
    const freeCat = S.data.categories.find(c => c.bookable);
    const banner = modeBanner(true);
    if (banner) view.append(banner);
    const grid = h('div', { class: 'month' });
    const head = h('div', { class: 'wk', 'aria-hidden': 'true' });
    for (let i = 0; i < 7; i++) {
      const wd = (i + ws) % 7;
      head.append(h('div', { class: 'wk__h' + (wd === 0 ? ' is-sun' : wd === 6 ? ' is-sat' : '') }, C.WEEKDAYS[wd]));
    }
    grid.append(head);
    for (let r = 0; r < rows; r++) {
      const wk = h('div', { class: 'wk' + (r === rows - 1 ? ' wk--last' : '') });
      for (let c = 0; c < 7; c++) {
        const ds = g0 + (r * 7 + c) * DAY, d = C.dayOf(ds), p = C.parts(ds);
        const list = (byDay.get(d) || []).slice().sort((a, b) => ((b.ev.allDay ? 1 : 0) - (a.ev.allDay ? 1 : 0)) || (a.s - b.s));
        const hasFree = !!freeCat && list.some(o => o.e > t && catOf(o.ev.cat).bookable);
        const cell = h('a', {
          class: 'mc' + (p.mo !== mo ? ' is-other' : '') + (d === today ? ' is-today' : '') + (d < today ? ' is-past' : '') +
            (p.wd === 0 ? ' is-sun' : p.wd === 6 ? ' is-sat' : '') + (list.some(o => S.sel.has(o.key)) ? ' has-sel' : ''),
          href: hrefFor('day', ds), 'data-day': d, draggable: 'false',
          'aria-label': p.mo + ' 月 ' + p.d + ' 日 星期' + C.WEEKDAYS[p.wd] + '，' +
            (list.length ? list.length + ' 個安排' : '沒有安排') + (hasFree ? '，有可預約時段' : '')
        });
        cell.append(h('span', { class: 'mc__top' }, h('span', { class: 'mc__num' }, p.d),
          hasFree ? h('span', { class: 'mc__free', style: { '--c': freeCat.color }, title: '有可預約時段' }) : null));
        if (list.length) {
          const strip = h('span', { class: 'strip', 'aria-hidden': 'true' });
          for (const o of list) {
            const a = Math.max(o.s, ds), b = Math.min(o.e, ds + DAY);
            strip.append(h('i', {
              class: o.ev.allDay ? 'is-all' : null,
              style: { left: ((a - ds) / DAY * 100).toFixed(3) + '%', width: Math.max((b - a) / DAY * 100, 1.6).toFixed(3) + '%', '--c': catOf(o.ev.cat).color }
            }));
          }
          cell.append(strip);
          const prio = o => (o.ev.allDay ? 0 : !o.ev.repeat ? 1 : catOf(o.ev.cat).bookable ? 2 : 3);
          const picked = list.slice().sort((a, b) => (prio(a) - prio(b)) || (a.s - b.s)).slice(0, 3);
          const third = picked[2];
          picked.sort((a, b) => ((b.ev.allDay ? 1 : 0) - (a.ev.allDay ? 1 : 0)) || (a.s - b.s));
          picked.forEach(o => {
            const cat = catOf(o.ev.cat), cont = o.s < ds;
            cell.append(h('span', { class: 'chip' + (o === third ? ' is-3' : '') + (S.sel.has(o.key) ? ' is-sel' : ''), style: { '--c': cat.color } },
              !o.ev.allDay && !cont ? h('span', { class: 'chip__tm' }, tm(o.s)) : null,
              (cont && !o.ev.allDay ? '↳ ' : '') + (cat.icon ? cat.icon + ' ' : '') + labelOf(o.ev)));
          });
          if (list.length > 3) cell.append(h('span', { class: 'more more--d' }, '還有 ' + (list.length - 3) + ' 個'));
          if (list.length > 2) cell.append(h('span', { class: 'more more--m' }, '+' + (list.length - 2)));
        }
        wk.append(cell);
      }
      grid.append(wk);
    }
    view.append(grid);
    if (S.owner) bindMonth(grid);
  }

  // ----- 時間軸：一天（每小時）→ 一小時（每分鐘）→ 一分鐘（每秒） -----
  const LV = {
    day: { span: DAY, unit: HOUR, rows: 24, rowH: 48, snap: 15 * MIN, def: HOUR, child: 'hour', major: i => i % 6 === 0 },
    hour: { span: HOUR, unit: MIN, rows: 60, rowH: 26, snap: MIN, def: 10 * MIN, child: 'minute', major: i => i % 5 === 0 },
    minute: { span: MIN, unit: 1, rows: 60, rowH: 22, snap: 1, def: 10, child: null, major: i => i % 5 === 0 }
  };

  function renderTimeline(level, t0) {
    const L = LV[level], t1 = t0 + L.span;
    renderBar({ level, t0 });
    const view = $('#view');
    view.textContent = '';
    const occ = C.expand(S.data.events, t0, t1);
    // 整天的安排、以及把整段時間都佔滿的安排，放在上面那一條；其餘畫在時間軸上
    const covers = o => o.ev.allDay || (o.s <= t0 && o.e >= t1);
    const allDay = occ.filter(covers), timed = occ.filter(o => !covers(o));
    const nowT = now();

    const banner = modeBanner(false);
    if (banner) view.append(banner);
    let hint = '';
    if (S.mode) hint = '';
    else if (S.owner) {
      if (!timed.length) hint = finePointer() ? '點任何一格就能新增安排，也可以按住滑鼠往下拖曳，選一段時間。' : '點任何一格就能新增安排。';
    } else {
      const empty = !occ.length ? (level === 'day' ? '這天還沒有安排。' : '這段時間沒有安排。') : '';
      hint = empty + (level === 'day' ? '點任一個小時，可以看那個小時每一分鐘的安排。' : level === 'hour' ? '點任一分鐘，可以看那一分鐘的每一秒。' : '');
    }
    if (hint) view.append(h('p', { class: 'hint' }, hint));

    if (allDay.length || (S.owner && level === 'day' && !S.mode)) {
      const band = h('div', { class: 'band' }, h('span', { class: 'band__label' }, { day: '整天', hour: '這整個小時', minute: '這一整分鐘' }[level]));
      for (const o of allDay) {
        const cat = catOf(o.ev.cat);
        band.append(h('button', {
          type: 'button', class: 'chip' + (S.sel.has(o.key) ? ' is-sel' : ''), style: { '--c': cat.color },
          onclick: () => {
            if (S.mode === 'delete') toggleSel([o]);
            else if (S.mode === 'paste') { if (S.clip.allDay) pasteAt(t0); else toast('請點時間軸上的時間來貼上'); }
            else openOcc(o);
          }
        },
          iconName(cat) + (o.ev.title ? '：' + o.ev.title : '') + (o.ev.allDay ? '' : '（' + blockTime(o, t0, t1) + '）')));
      }
      if (S.owner && level === 'day' && !S.mode) {
        band.append(h('button', { type: 'button', class: 'btn btn--small', onclick: () => openEditor({ preset: { s: t0, e: t0 + DAY, allDay: true } }) }, '＋ 整天的安排'));
      }
      view.append(band);
    }

    const totalH = L.rows * L.rowH, pps = totalH / L.span;
    const tl = h('div', { class: 'tl tl--' + level + (S.owner ? ' is-edit' : ''), style: { '--rowh': L.rowH + 'px' } });
    const gutter = h('div', { class: 'tl__gutter' });
    const lane = h('div', { class: 'tl__lane', style: { height: totalH + 'px' } });
    for (let i = 0; i < L.rows; i++) {
      const ts = t0 + i * L.unit, major = L.major(i), text = C.timeStr(ts, level === 'minute');
      gutter.append(L.child
        ? h('a', { class: 'tl__lab' + (major ? ' is-major' : ''), href: hrefFor(L.child, ts), 'aria-label': '放大看 ' + text + (level === 'day' ? ' 這個小時' : ' 這一分鐘') }, text)
        : h('span', { class: 'tl__lab' + (major ? ' is-major' : '') }, text));
      lane.append(h('div', { class: 'tl__row' + (major ? ' is-major' : '') }));
    }
    const layer = h('div', { class: 'layer' });
    const MINH = 22;
    const items = timed.map(o => ({ o, s: Math.max(o.s, t0), e: Math.min(o.e, t1) }));
    C.columns(items, MINH / pps);
    for (const it of items) {
      const cat = catOf(it.o.ev.cat);
      const hh = Math.max((it.e - it.s) * pps, MINH);
      let top = (it.s - t0) * pps;
      if (top + hh > totalH) top = Math.max(0, totalH - hh);
      const time = blockTime(it.o, t0, t1);
      layer.append(h('button', {
        type: 'button',
        class: 'blk' + (hh < 42 ? ' is-short' : '') + (it.o.s < t0 ? ' cont-top' : '') + (it.o.e > t1 ? ' cont-bot' : '') + (S.sel.has(it.o.key) ? ' is-sel' : ''),
        style: {
          top: top + 'px', height: (hh - 2) + 'px', '--c': cat.color,
          left: 'calc(' + (it.col / it.cols * 100).toFixed(4) + '% + 3px)', width: 'calc(' + (100 / it.cols).toFixed(4) + '% - 6px)'
        },
        'aria-label': time + '，' + iconName(cat) + (it.o.ev.title ? '，' + it.o.ev.title : ''),
        onclick: e => {
          e.stopPropagation();
          if (S.dragJustEnded) { S.dragJustEnded = false; return; }
          if (S.mode === 'delete') toggleSel([it.o]);
          else if (S.mode === 'paste' && S.laneAt) pasteAt(S.laneAt(e));
          else openOcc(it.o);
        }
      }, h('span', { class: 'blk__t' }, (cat.icon ? cat.icon + ' ' : '') + labelOf(it.o.ev)), h('span', { class: 'blk__time' }, time)));
    }
    lane.append(layer);
    let line = null;
    if (nowT >= t0 && nowT < t1) {
      line = h('div', { class: 'nowline', style: { top: ((nowT - t0) * pps) + 'px' } },
        h('span', { class: 'nowline__tag num' }, C.timeStr(nowT, level === 'minute')));
      lane.append(line);
    }
    S.tl = { level, t0, t1, pps, line };
    S.firstTarget = timed.length ? timed[0].s : null;
    tl.append(gutter, lane);
    view.append(h('div', { class: 'tl-scroll' }, tl));   // 只有這個框上下滑，整個網頁不用跟著捲
    bindLane(lane, L, t0, pps);
  }

  function bindLane(lane, L, t0, pps) {
    const tAt = y => t0 + Math.max(0, Math.min(L.span, y / pps));
    const yOf = e => e.clientY - lane.getBoundingClientRect().top;
    const snapDown = t => t0 + Math.max(0, Math.min(L.span - L.snap, Math.floor((t - t0) / L.snap) * L.snap));
    S.laneAt = e => snapDown(tAt(yOf(e)));   // 滑鼠／手指所在的時間（貼上用）
    lane.addEventListener('click', e => {
      if (S.dragJustEnded) { S.dragJustEnded = false; return; }
      if (e.target.closest('.blk')) return;
      if (S.mode === 'paste') { pasteAt(S.laneAt(e)); return; }
      if (S.mode === 'delete') return;
      const ts = t0 + Math.min(L.rows - 1, Math.max(0, Math.floor(yOf(e) / L.rowH))) * L.unit;
      if (S.owner) openEditor({ preset: { s: ts, e: ts + L.def } });
      else if (L.child) go(hrefFor(L.child, ts));
    });
    if (!S.owner) return;

    // 貼上模式：滑鼠移動時先預覽會貼在哪裡
    let ghost = null;
    const clearGhost = () => { if (ghost) { ghost.remove(); ghost = null; } };
    lane.addEventListener('pointermove', e => {
      if (S.mode !== 'paste' || !S.clip || e.pointerType !== 'mouse') { clearGhost(); return; }
      const c = S.clip, s = c.allDay ? t0 : S.laneAt(e), dur = c.allDay ? L.span : c.dur;
      if (!ghost) { ghost = h('div', { class: 'ghost', style: { '--c': catOf(c.cat).color } }); lane.append(ghost); }
      const ws = L.unit < MIN || C.hasSec(s) || C.hasSec(s + dur);
      ghost.style.top = ((s - t0) * pps) + 'px';
      ghost.style.height = Math.max(20, Math.min(dur, t0 + L.span - s) * pps) + 'px';
      ghost.textContent = (c.allDay ? '整天' : C.timeStr(s, ws) + '–' + C.timeStr(s + dur, ws)) + '　' + c.label;
    });
    lane.addEventListener('pointerleave', clearGhost);

    // 按住拖曳：一般模式＝新增一段時間；刪除模式＝選取這段時間裡的安排
    let drag = null;
    lane.addEventListener('pointerdown', e => {
      drag = null;
      if (e.pointerType !== 'mouse' || e.button !== 0 || S.mode === 'paste') return;
      if (!S.mode && e.target.closest('.blk')) return;
      const y = yOf(e);
      drag = { y0: y, a: t0 + Math.floor((tAt(y) - t0) / L.snap) * L.snap, sel: null, s: 0, e: 0, id: e.pointerId };
    });
    lane.addEventListener('pointermove', e => {
      if (!drag) return;
      const y = yOf(e);
      if (!drag.sel && Math.abs(y - drag.y0) < 6) return;
      if (!drag.sel) {
        try { lane.setPointerCapture(drag.id); } catch (x) { /* ignore */ }
        drag.sel = h('div', { class: 'sel' + (S.mode === 'delete' ? ' sel--del' : '') }, h('span'));
        lane.append(drag.sel);
      }
      const c = tAt(y);
      let s, en;
      if (c >= drag.a) { s = drag.a; en = Math.max(drag.a + L.snap, t0 + Math.ceil((c - t0) / L.snap) * L.snap); }
      else { s = t0 + Math.floor((c - t0) / L.snap) * L.snap; en = drag.a + L.snap; }
      en = Math.min(en, t0 + L.span);
      drag.s = s; drag.e = en;
      drag.sel.style.top = ((s - t0) * pps) + 'px';
      drag.sel.style.height = Math.max(4, (en - s) * pps) + 'px';
      const ws = L.unit < MIN;
      drag.sel.firstChild.textContent = C.timeStr(s, ws) + '–' + C.timeStr(en, ws);
    });
    lane.addEventListener('pointerup', () => {
      const d = drag;
      drag = null;
      if (!d || !d.sel) return;
      d.sel.remove();
      S.dragJustEnded = true;
      setTimeout(() => { S.dragJustEnded = false; }, 350);
      if (S.mode === 'delete') {
        const hits = C.expand(S.data.events, d.s, d.e).filter(o => !o.ev.allDay);
        if (!hits.length) { toast('這段時間沒有安排'); return; }
        hits.forEach(o => S.sel.set(o.key, o));
        renderView();
      } else setTimeout(() => openEditor({ preset: { s: d.s, e: d.e } }), 0);
    });
    lane.addEventListener('pointercancel', () => { if (drag && drag.sel) drag.sel.remove(); drag = null; });
  }

  // ----- 選取刪除、複製貼上 -----
  function setMode(mode) {
    S.mode = S.owner ? mode : null;
    S.sel.clear();
    if (S.data) renderView();
  }
  function toggleSel(list) {
    if (!list.length) { toast('這裡沒有安排可以選'); return; }
    const all = list.every(o => S.sel.has(o.key));
    list.forEach(o => { if (all) S.sel.delete(o.key); else S.sel.set(o.key, o); });
    renderView();
  }
  function occsOfDays(days) {
    const seen = new Map();
    days.forEach(d => C.expand(S.data.events, d * DAY, d * DAY + DAY).forEach(o => seen.set(o.key, o)));
    return [...seen.values()];
  }
  function pasteAt(start) {
    const c = S.clip;
    if (!c) return;
    const ev = { id: C.newId(), title: c.title, cat: c.cat, allDay: c.allDay };
    if (c.note) ev.note = c.note;
    if (c.allDay) { const s = C.startOfDay(start); C.setSpan(ev, s, s + c.days * DAY); }
    else C.setSpan(ev, start, start + c.dur);
    const sp = C.span(ev);
    commit([{ t: 'put', ev }], '已貼上到 ' + rangeText({ ev, s: sp.s, e: sp.e }), { undo: true });
  }
  function pasteOnDay(d) {
    if (!S.clip) return;
    pasteAt(S.clip.allDay ? d * DAY : d * DAY + S.clip.tod);
  }
  function modeBanner(isMonth) {
    if (!S.owner || !S.mode) return null;
    const fine = finePointer();
    if (S.mode === 'delete') {
      const n = S.sel.size;
      const tip = isMonth
        ? '點日期，選那天的全部安排' + (fine ? '；按住滑鼠拖曳，可以一次選好幾天' : '')
        : '點安排來選取' + (fine ? '；按住滑鼠拖曳，可以選一段時間裡的全部安排' : '');
      return h('div', { class: 'mode mode--del' },
        h('p', { class: 'mode__txt' }, h('b', null, '刪除模式'), tip + '。換到別天也能繼續選。'),
        h('div', { class: 'mode__act' },
          h('span', { class: 'mode__n' }, '已選 ' + n + ' 個'),
          h('button', { type: 'button', class: 'btn btn--small btn--danger btn--solid', disabled: !n, onclick: confirmDeleteSel }, '刪除'),
          h('button', { type: 'button', class: 'btn btn--small', onclick: () => setMode(null) }, '取消')));
    }
    const c = S.clip;
    const len = c.allDay ? c.days + ' 天' : '長度 ' + C.fmtDuration(c.dur, true);
    const tip = isMonth
      ? '點日期就貼到那天' + (c.allDay ? '' : '（時間一樣是 ' + C.timeStr(c.tod, C.hasSec(c.tod)) + '）')
      : (c.allDay ? '點時間軸就貼到這一天' : '點時間軸上的時間就貼到那裡');
    return h('div', { class: 'mode mode--paste' },
      h('p', { class: 'mode__txt' }, h('b', null, '貼上模式'), '「' + c.label + '」，' + len + '。' + tip + '，可以連續貼好幾次。'),
      h('div', { class: 'mode__act' }, h('button', { type: 'button', class: 'btn btn--small', onclick: () => setMode(null) }, '完成')));
  }
  function confirmDeleteSel() {
    const items = [...S.sel.values()].sort((a, b) => a.s - b.s);
    if (!items.length) return;
    const btn = h('button', { type: 'submit', class: 'btn btn--danger btn--solid' });
    const rows = items.map(o => {
      const cat = catOf(o.ev.cat);
      const cb = h('input', { type: 'checkbox', checked: true });
      return { o, cb, el: h('label', { class: 'delrow' }, cb,
        h('span', { class: 'delrow__bar', style: { '--c': cat.color } }),
        h('span', { class: 'delrow__t' }, h('b', null, (cat.icon ? cat.icon + ' ' : '') + labelOf(o.ev)),
          h('small', null, rangeText(o) + (o.ev.repeat ? '（重複的安排，只刪這一天）' : '')))) };
    });
    const upd = () => { const n = rows.filter(r => r.cb.checked).length; btn.textContent = '刪除勾選的 ' + n + ' 個'; btn.disabled = !n; };
    rows.forEach(r => r.cb.addEventListener('change', upd));
    upd();
    showDialog({
      title: '刪除這些安排？', sub: '取消勾選的會保留下來。',
      body: h('div', { class: 'dellist' }, rows.map(r => r.el)),
      foot: [h('span', { class: 'bar__spacer' }), h('button', { type: 'button', class: 'btn btn--ghost', onclick: closeDialog }, '取消'), btn],
      onSubmit: () => {
        const chosen = rows.filter(r => r.cb.checked).map(r => r.o);
        if (!chosen.length) return;
        closeDialog();
        const ops = C.planDeleteMany(S.data.events, chosen.map(o => ({ id: o.ev.id, date: o.date })));
        S.mode = null; S.sel.clear();
        commit(ops, '已刪除 ' + chosen.length + ' 個安排', { undo: true });
      }
    });
  }
  function bindMonth(grid) {
    grid.addEventListener('dragstart', e => { if (S.mode) e.preventDefault(); });
    grid.addEventListener('click', e => {
      if (!S.mode) return;
      const cell = e.target.closest('.mc');
      e.preventDefault();
      if (S.monthDragJust) { S.monthDragJust = false; return; }
      if (!cell) return;
      const d = Number(cell.dataset.day);
      if (S.mode === 'delete') toggleSel(occsOfDays([d]));
      else if (S.mode === 'paste') pasteOnDay(d);
    });
    let md = null;
    const paint = () => grid.querySelectorAll('.mc').forEach(c => {
      const d = Number(c.dataset.day);
      c.classList.toggle('is-range', !!md && md.moved && d >= Math.min(md.a, md.b) && d <= Math.max(md.a, md.b));
    });
    grid.addEventListener('pointerdown', e => {
      md = null;
      if (S.mode !== 'delete' || e.pointerType !== 'mouse' || e.button !== 0) return;
      const cell = e.target.closest('.mc');
      if (cell) md = { a: Number(cell.dataset.day), b: Number(cell.dataset.day), moved: false, id: e.pointerId };
    });
    grid.addEventListener('pointermove', e => {
      if (!md) return;
      const el = document.elementFromPoint(e.clientX, e.clientY), cell = el && el.closest('.mc');
      if (!cell) return;
      const d = Number(cell.dataset.day);
      if (d === md.b) return;
      if (!md.moved) { try { grid.setPointerCapture(md.id); } catch (x) { /* ignore */ } }
      md.b = d; md.moved = true;
      paint();
    });
    grid.addEventListener('pointerup', () => {
      const r = md;
      md = null;
      if (!r || !r.moved) return;
      paint();
      S.monthDragJust = true;
      setTimeout(() => { S.monthDragJust = false; }, 350);
      const days = [];
      for (let d = Math.min(r.a, r.b); d <= Math.max(r.a, r.b); d++) days.push(d);
      const list = occsOfDays(days);
      if (!list.length) { toast('選到的日子沒有安排'); return; }
      list.forEach(o => S.sel.set(o.key, o));
      renderView();
    });
  }

  function autoScroll(level) {
    const box = $('.tl-scroll');
    if (level === 'month' || !S.tl || !box) { window.scrollTo(0, 0); return; }
    // 電腦：整頁回到最上面；手機：讓工具列貼齊畫面頂端，下面整個都是時間軸
    if (isDesktop()) window.scrollTo(0, 0);
    else window.scrollTo(0, Math.max(0, $('#main').getBoundingClientRect().top + window.scrollY - topBarH() - 8));
    fitTimeline();
    const { t0, t1, pps } = S.tl, nowT = now(), span = t1 - t0;
    let target;
    if (nowT >= t0 && nowT < t1) target = nowT - span / 16;
    else if (S.firstTarget != null && S.firstTarget > t0) target = S.firstTarget - span / 48;
    else target = level === 'day' && S.firstTarget == null ? t0 + 8 * HOUR : t0;
    box.scrollTop = Math.max(0, Math.round((target - t0) * pps));
  }

  // ================= 對話框 =================
  function showDialog(o) {
    const dlg = $('#dlg');
    if (dlg.open) dlg.close();
    dlg.textContent = '';
    const inner = o.onSubmit
      ? h('form', { class: 'dlg__in', novalidate: true, onsubmit: e => { e.preventDefault(); o.onSubmit(); } })
      : h('div', { class: 'dlg__in' });
    inner.append(
      h('div', { class: 'dlg__head' }, h('h2', { class: 'dlg__title', id: 'dlgTitle' }, o.title), o.sub ? h('p', { class: 'dlg__sub' }, o.sub) : null),
      h('div', { class: 'dlg__body' }, o.body),
      o.foot ? h('div', { class: 'dlg__foot' }, o.foot) : null);
    dlg.append(inner);
    dlg.setAttribute('aria-labelledby', 'dlgTitle');
    dlg.dataset.dismiss = o.dismissable ? '1' : '';
    dlg.showModal();
    if (o.focus) setTimeout(() => o.focus.focus(), 40);
    return dlg;
  }
  const closeDialog = () => { const d = $('#dlg'); if (d.open) d.close(); };

  function ask(o) {
    return new Promise(resolve => {
      const d = $('#dlgAsk');
      if (d.open) d.close();
      d.textContent = '';
      let result = null;
      const btns = o.choices.filter(Boolean).map(c => h('button', {
        type: 'button', class: 'btn' + (c.kind === 'primary' ? ' btn--primary' : c.kind === 'danger' ? ' btn--danger btn--solid' : ''),
        onclick: () => { result = c.value; d.close(); }
      }, c.label));
      btns.push(h('button', { type: 'button', class: 'btn btn--ghost', onclick: () => d.close() }, '取消'));
      d.append(h('div', { class: 'dlg__in' },
        h('div', { class: 'dlg__head' }, h('h2', { class: 'dlg__title', id: 'askTitle' }, o.title)),
        o.text ? h('div', { class: 'dlg__body' }, h('p', null, o.text)) : null,
        h('div', { class: 'dlg__foot dlg__foot--stack' }, btns)));
      d.setAttribute('aria-labelledby', 'askTitle');
      d.addEventListener('close', () => resolve(result), { once: true });
      d.showModal();
    });
  }

  function openOcc(o) { if (S.owner) openEditor({ occ: o }); else openDetail(o); }

  // ----- 訪客：查看內容 -----
  function openDetail(o) {
    const ev = o.ev, cat = catOf(ev.cat);
    const copyText = rangeText(o) + ' ' + cat.name + (ev.title ? '：' + ev.title : '');
    const body = [
      h('span', { class: 'det__cat', style: { '--c': cat.color, '--t': C.textOn(cat.color) } }, iconName(cat)),
      h('p', { class: 'det__time num' }, rangeText(o)),
      !ev.allDay ? h('p', { class: 'det__meta' }, '共 ' + C.fmtDuration(o.e - o.s, true)) : null,
      ev.repeat ? h('p', { class: 'det__meta' }, '🔁 ' + C.describeRepeat(ev.repeat, C.span(ev).s)) : null,
      ev.note ? h('p', { class: 'det__note' }, linkify(ev.note)) : null
    ];
    const foot = [
      h('button', {
        type: 'button', class: 'btn', onclick: async () => {
          try { await navigator.clipboard.writeText(copyText); toast('已複製：' + copyText); } catch (e) { toast('這個瀏覽器不能自動複製', true); }
        }
      }, '複製時間'),
      h('span', { class: 'bar__spacer' }),
      h('button', { type: 'button', class: 'btn btn--primary', onclick: closeDialog }, '關閉')
    ];
    showDialog({ title: ev.title || cat.name, body, foot, dismissable: true });
  }

  // ----- 管理者：新增／編輯 -----
  function openEditor(opt) {
    if (S.mode) setMode(null);
    const occ = opt.occ || null, ev = occ ? occ.ev : null, isNew = !ev, pr = opt.preset || {};
    const cats = S.data.categories;
    const init = ev
      ? { title: ev.title, cat: ev.cat, allDay: ev.allDay, s: occ.s, e: occ.e, note: ev.note || '', repeat: ev.repeat ? C.clone(ev.repeat) : null }
      : { title: pr.title || '', cat: pr.cat || lastCat(), allDay: !!pr.allDay, s: pr.s, e: pr.e, note: pr.note || '', repeat: pr.repeat ? C.clone(pr.repeat) : null };
    if (init.allDay) { init.s = C.startOfDay(init.s); init.e = Math.max(init.s + DAY, Math.ceil(init.e / DAY) * DAY); }

    const f = {};
    f.title = h('input', { class: 'inp', id: 'f-title', maxlength: 60, autocomplete: 'off', placeholder: '可以不填，例如：第五人格排位', value: init.title });
    const catList = cats.slice();
    if (!cats.some(c => c.id === init.cat)) catList.push(Object.assign({}, FALLBACK_CAT, { id: init.cat }));
    const catBox = h('div', { class: 'opts', role: 'radiogroup', 'aria-labelledby': 'lbl-cat' }, catList.map(c =>
      h('label', { class: 'opt opt--cat', style: { '--c': c.color, '--t': C.textOn(c.color) } },
        h('input', { type: 'radio', name: 'f-cat', value: c.id, checked: c.id === init.cat }),
        h('span', null, iconName(c)))));
    f.allDay = h('input', { type: 'checkbox', checked: init.allDay });
    f.sd = h('input', { type: 'date', class: 'inp', 'aria-label': '開始日期' });
    f.st = h('input', { type: 'time', class: 'inp', step: 60, 'aria-label': '開始時間' });
    f.ss = h('input', { type: 'number', class: 'inp inp--sec', min: 0, max: 59, step: 1, inputmode: 'numeric', 'aria-label': '開始的秒數' });
    f.ed = h('input', { type: 'date', class: 'inp', 'aria-label': '結束日期' });
    f.et = h('input', { type: 'time', class: 'inp', step: 60, 'aria-label': '結束時間' });
    f.es = h('input', { type: 'number', class: 'inp inp--sec', min: 0, max: 59, step: 1, inputmode: 'numeric', 'aria-label': '結束的秒數' });
    const secA = h('span', { class: 'unit' }, '秒'), secB = h('span', { class: 'unit' }, '秒');
    const endLbl = h('span', { class: 'lbl' }, '結束');

    const writeStart = s => { f.sd.value = C.dateStr(s); f.st.value = C.timeStr(s); f.ss.value = String(C.parts(s).s); };
    const writeEnd = (e, allDay) => {
      if (allDay) { f.ed.value = C.dateStr(e - DAY); return; }
      f.ed.value = C.dateStr(e); f.et.value = C.timeStr(e); f.es.value = String(C.parts(e).s);
    };
    const secOf = inp => { const n = Math.floor(Number(inp.value)); return isNaN(n) ? 0 : Math.max(0, Math.min(59, n)); };
    function readTimes(asAllDay) {
      const allDay = asAllDay == null ? f.allDay.checked : asAllDay;
      if (allDay) {
        const s = C.parse(f.sd.value), ei = C.parse(f.ed.value);
        return { allDay, s, e: isNaN(ei) ? NaN : ei + DAY };
      }
      const s = C.parse(f.sd.value + 'T' + (f.st.value || '').slice(0, 5)) + secOf(f.ss);
      const e = C.parse(f.ed.value + 'T' + (f.et.value || '').slice(0, 5)) + secOf(f.es);
      return { allDay, s, e };
    }
    let timedMemo = null;
    if (init.allDay) {
      f.sd.value = C.dateStr(init.s); f.ed.value = C.dateStr(init.e - DAY);
      f.st.value = '12:00'; f.ss.value = '0'; f.et.value = '13:00'; f.es.value = '0';
    } else { writeStart(init.s); writeEnd(init.e, false); timedMemo = { s: init.s, e: init.e }; }

    const durInfo = h('p', { class: 'dur', 'aria-live': 'polite' });
    function updateDur() {
      const t = readTimes();
      durInfo.classList.remove('is-warn');
      if (isNaN(t.s) || isNaN(t.e) || t.e <= t.s) { durInfo.textContent = ''; return; }
      if (t.allDay) { durInfo.textContent = '共 ' + Math.round((t.e - t.s) / DAY) + ' 天'; return; }
      const multi = C.dayOf(t.e - 1) !== C.dayOf(t.s);
      durInfo.textContent = '共 ' + C.fmtDuration(t.e - t.s, true) + (multi ? '，結束在 ' + C.fmtMD(t.e) + ' ' + C.timeStr(t.e, C.hasSec(t.e)) : '');
      durInfo.classList.toggle('is-warn', t.e - t.s > DAY);
    }
    let prev = readTimes();
    function onStartChange() {
      const cur = readTimes();
      if (isNaN(cur.s)) return;
      if (!isNaN(prev.s) && !isNaN(prev.e) && prev.e > prev.s && prev.allDay === cur.allDay) writeEnd(cur.s + (prev.e - prev.s), cur.allDay);
      prev = readTimes();
      updateRepeat(); updateDur();
    }
    // 改結束「時間」時：如果原本是同一天或隔天結束，就自動判斷是當天還是過了午夜
    function onEndTimeChange() {
      if (!f.allDay.checked) {
        const sd = C.parse(f.sd.value), ed = C.parse(f.ed.value), st = readTimes().s;
        const eTod = C.parse('1970-01-01T' + (f.et.value || '').slice(0, 5)) + secOf(f.es);
        if (!isNaN(sd) && !isNaN(ed) && !isNaN(st) && !isNaN(eTod) && ed >= sd && ed - sd <= DAY) {
          f.ed.value = C.dateStr(eTod > st - sd ? sd : sd + DAY);
        }
      }
      prev = readTimes(); updateDur();
    }
    [f.sd, f.st, f.ss].forEach(x => x.addEventListener('change', onStartChange));
    [f.et, f.es].forEach(x => x.addEventListener('change', onEndTimeChange));
    f.ed.addEventListener('change', () => { prev = readTimes(); updateDur(); });
    f.allDay.addEventListener('change', () => {
      if (f.allDay.checked) {
        const tv = readTimes(false);
        if (!isNaN(tv.s) && !isNaN(tv.e)) timedMemo = tv;
        const s = isNaN(tv.s) ? C.parse(f.sd.value) : C.startOfDay(tv.s);
        const e = isNaN(tv.e) || tv.e <= tv.s ? s + DAY : Math.max(s + DAY, C.startOfDay(tv.e - 1) + DAY);
        f.sd.value = C.dateStr(s); f.ed.value = C.dateStr(e - DAY);
      } else {
        const sd = C.parse(f.sd.value);
        let s, e;
        if (timedMemo && C.startOfDay(timedMemo.s) === sd) { s = timedMemo.s; e = timedMemo.e; }
        else {
          s = sd + (timedMemo ? timedMemo.s - C.startOfDay(timedMemo.s) : 12 * HOUR);
          e = s + (timedMemo ? timedMemo.e - timedMemo.s : HOUR);
        }
        writeStart(s); writeEnd(e, false);
      }
      prev = readTimes();
      syncVis(); updateDur();
    });

    const quick = h('div', { class: 'quick' }, h('span', { class: 'unit' }, '長度'),
      [[30, '30 秒'], [5 * MIN, '5 分'], [15 * MIN, '15 分'], [30 * MIN, '30 分'], [HOUR, '1 小時'], [2 * HOUR, '2 小時'], [3 * HOUR, '3 小時']]
        .map(([d, txt]) => h('button', {
          type: 'button', class: 'btn', onclick: () => {
            const t = readTimes();
            if (!isNaN(t.s)) { writeEnd(t.s + d, false); prev = readTimes(); updateDur(); }
          }
        }, txt)));
    function syncVis() {
      const ad = f.allDay.checked;
      [f.st, f.ss, f.et, f.es, secA, secB, quick].forEach(x => { x.hidden = ad; });
      endLbl.textContent = ad ? '結束（含這一天）' : '結束';
    }

    // 重複
    f.freq = h('select', { class: 'inp', id: 'f-freq' },
      [['', '不重複'], ['daily', '每天'], ['weekly', '每週'], ['monthly', '每月'], ['yearly', '每年']].map(([v, t]) => h('option', { value: v }, t)));
    f.freq.value = init.repeat ? init.repeat.freq : '';
    f.iv = h('input', { type: 'number', class: 'inp inp--n', min: 1, max: 99, step: 1, inputmode: 'numeric', value: init.repeat ? init.repeat.interval : 1, 'aria-label': '間隔' });
    const ivUnit = h('span', { class: 'unit' });
    const startWd = C.parts(init.s).wd;
    const initDays = init.repeat && init.repeat.freq === 'weekly' && init.repeat.days && init.repeat.days.length ? init.repeat.days : [startWd];
    f.days = [];
    const daysBox = h('div', { class: 'opts', role: 'group', 'aria-label': '星期幾' });
    for (let i = 0; i < 7; i++) {
      const wd = (i + S.data.meta.weekStart) % 7;
      const cb = h('input', { type: 'checkbox', value: wd, checked: initDays.indexOf(wd) >= 0 });
      f.days.push(cb);
      daysBox.append(h('label', { class: 'opt opt--day' }, cb, h('span', null, C.WEEKDAYS[wd])));
    }
    f.untilMode = h('select', { class: 'inp', 'aria-label': '重複到什麼時候' },
      h('option', { value: '' }, '一直重複下去'), h('option', { value: 'date' }, '重複到某一天為止'));
    f.untilMode.value = init.repeat && init.repeat.until ? 'date' : '';
    f.until = h('input', { type: 'date', class: 'inp', 'aria-label': '重複到哪一天', value: init.repeat && init.repeat.until ? init.repeat.until : '' });
    const repSum = h('p', { class: 'rep__sum' });
    const weeklyRow = h('div', null, daysBox);
    const repBox = h('div', { class: 'rep' },
      h('div', { class: 'row' }, h('span', { class: 'unit' }, '每'), f.iv, ivUnit),
      weeklyRow,
      h('div', { class: 'row' }, f.untilMode, f.until),
      repSum);
    function readRepeat() {
      const freq = f.freq.value;
      if (!freq) return null;
      const r = { freq, interval: Math.max(1, Math.min(99, Math.floor(Number(f.iv.value)) || 1)) };
      if (freq === 'weekly') r.days = f.days.filter(x => x.checked).map(x => Number(x.value)).sort((a, b) => a - b);
      if (f.untilMode.value === 'date' && f.until.value) r.until = f.until.value;
      return r;
    }
    function updateRepeat() {
      const r = readRepeat(), t = readTimes();
      repBox.hidden = !r;
      if (!r) return;
      ivUnit.textContent = { daily: '天', weekly: '週', monthly: '個月', yearly: '年' }[r.freq];
      weeklyRow.hidden = r.freq !== 'weekly';
      f.until.hidden = f.untilMode.value !== 'date';
      if (f.untilMode.value === 'date' && !f.until.value && !isNaN(t.s)) { f.until.value = C.dateStr(t.s + 30 * DAY); r.until = f.until.value; }
      const show = Object.assign({}, r);
      if (show.freq === 'weekly' && !show.days.length && !isNaN(t.s)) show.days = [C.parts(t.s).wd];
      repSum.textContent = isNaN(t.s) ? '' : C.describeRepeat(show, t.s);
    }
    [f.freq, f.iv, f.untilMode, f.until].concat(f.days).forEach(x => x.addEventListener('change', updateRepeat));
    f.iv.addEventListener('input', updateRepeat);

    f.note = h('textarea', { class: 'inp', id: 'f-note', rows: 3, maxlength: 1000, placeholder: '想讓大家知道的補充（可以不填）', value: init.note });
    const err = h('p', { class: 'err', role: 'alert' });
    const fail = msg => { err.textContent = msg; err.scrollIntoView({ block: 'nearest' }); };

    const info = ev && ev.repeat
      ? h('p', { class: 'info' }, '🔁 這是重複的安排（' + C.describeRepeat(ev.repeat, C.span(ev).s) + '）。儲存或刪除時，可以選只改這一天或全部一起改。')
      : null;

    async function submit() {
      err.textContent = '';
      const t = readTimes();
      if (isNaN(t.s) || isNaN(t.e)) return fail('請填入完整的日期和時間。');
      if (t.e <= t.s) return fail(t.allDay ? '結束日期不能早於開始日期。' : '結束時間要晚於開始時間。');
      if (t.e - t.s > 400 * DAY) return fail('一個安排最長 400 天。');
      const rep = readRepeat();
      if (rep) {
        if (f.untilMode.value === 'date' && !rep.until) return fail('請選擇要重複到哪一天。');
        if (rep.freq === 'weekly' && !rep.days.length) rep.days = [C.parts(t.s).wd];
        const period = { daily: 1, weekly: 7, monthly: 28, yearly: 365 }[rep.freq] * rep.interval * DAY;
        if (t.e - t.s > period) return fail('重複的安排，長度不能超過重複的間隔。');
        if (rep.until && C.parse(rep.until) < C.startOfDay(t.s)) return fail('「重複到」的日期要在開始日期之後。');
      }
      const picked = catBox.querySelector('input:checked');
      const draft = { title: f.title.value.trim(), cat: picked ? picked.value : init.cat, allDay: t.allDay };
      C.setSpan(draft, t.s, t.e);
      const note = f.note.value.trim();
      if (note) draft.note = note;
      if (rep) draft.repeat = rep;
      store.set(KEY_LASTCAT, draft.cat);

      let ops;
      if (isNew) ops = C.planEdit(null, null, draft, 'all', C.newId());
      else {
        if (unchanged(ev, occ, draft)) { closeDialog(); return; }
        if (ev.repeat && occ.date && !draft.repeat) {
          const ok = await ask({
            title: '改成不重複？', text: '只會留下 ' + C.fmtMD(occ.s) + ' 這一次，其他重複的日子都會移除。',
            choices: [{ value: 'ok', label: '確定改成不重複', kind: 'danger' }]
          });
          if (!ok) return;
          ops = C.planEdit(ev, occ, draft, 'all');
        } else if (ev.repeat && occ.date) {
          const sameRep = JSON.stringify(C.cleanRepeat(draft.repeat)) === JSON.stringify(C.cleanRepeat(ev.repeat));
          const scope = await ask({
            title: '要套用到哪些日子？',
            text: sameRep ? '' : '你改了重複的方式，所以只能套用到這一天之後，或全部的日子。',
            choices: [
              sameRep ? { value: 'one', label: '只有這一天（' + C.fmtMD(occ.s) + '）' } : null,
              { value: 'following', label: '這一天和之後' },
              { value: 'all', label: '所有重複的日子' }]
          });
          if (!scope) return;
          ops = C.planEdit(ev, occ, draft, scope, C.newId());
        } else ops = C.planEdit(ev, occ, draft, 'all');
      }
      closeDialog();
      commit(ops, isNew ? '已新增' : '已更新');
    }

    async function del() {
      let scope;
      if (ev.repeat && occ.date) {
        scope = await ask({
          title: '要刪除哪些日子？', text: labelOf(ev) + '（' + C.describeRepeat(ev.repeat, C.span(ev).s) + '）',
          choices: [{ value: 'one', label: '只有這一天（' + C.fmtMD(occ.s) + '）' }, { value: 'following', label: '這一天和之後' },
            { value: 'all', label: '所有重複的日子', kind: 'danger' }]
        });
      } else {
        scope = await ask({ title: '刪除這個安排？', text: labelOf(ev) + '　' + rangeText(occ), choices: [{ value: 'all', label: '刪除', kind: 'danger' }] });
      }
      if (!scope) return;
      closeDialog();
      commit(C.planDelete(ev, occ, scope), '已刪除', { undo: true });
    }

    function copy() {
      const t = readTimes(), picked = catBox.querySelector('input:checked');
      const s = isNaN(t.s) ? occ.s : t.s, e = isNaN(t.e) || t.e <= s ? occ.e : t.e;
      S.clip = {
        title: f.title.value.trim(), cat: picked ? picked.value : init.cat, allDay: t.allDay, note: f.note.value.trim(),
        dur: e - s, days: Math.max(1, Math.round((e - s) / DAY)), tod: s - C.startOfDay(s)
      };
      S.clip.label = S.clip.title || catOf(S.clip.cat).name;
      closeDialog();
      S.mode = 'paste'; S.sel.clear();
      renderView();
      toast('已複製「' + S.clip.label + '」，點日期或時間就能貼上');
    }

    const body = [
      info,
      h('div', { class: 'field' }, h('label', { class: 'lbl', for: 'f-title' }, '標題'), f.title),
      h('div', { class: 'field' }, h('span', { class: 'lbl', id: 'lbl-cat' }, '類別'), catBox),
      h('div', { class: 'field' }, h('label', { class: 'check' }, f.allDay, '整天')),
      h('div', { class: 'field' }, h('span', { class: 'lbl' }, '開始'), h('div', { class: 'row' }, f.sd, f.st, f.ss, secA)),
      h('div', { class: 'field' }, endLbl, h('div', { class: 'row' }, f.ed, f.et, f.es, secB), quick, durInfo),
      h('div', { class: 'field' }, h('label', { class: 'lbl', for: 'f-freq' }, '重複'), f.freq, repBox),
      h('div', { class: 'field' }, h('label', { class: 'lbl', for: 'f-note' }, '備註'), f.note),
      err
    ];
    const foot = [
      !isNew ? h('button', { type: 'button', class: 'btn btn--danger', onclick: del }, '刪除') : null,
      !isNew ? h('button', { type: 'button', class: 'btn', onclick: copy }, '複製') : null,
      h('span', { class: 'bar__spacer' }),
      h('button', { type: 'button', class: 'btn btn--ghost', onclick: closeDialog }, '取消'),
      h('button', { type: 'submit', class: 'btn btn--primary' }, '儲存')
    ];
    showDialog({ title: isNew ? '新增安排' : '編輯安排', body, foot, onSubmit: submit, focus: isNew && finePointer() ? f.title : null });
    syncVis();
    updateRepeat();
    updateDur();
  }

  function unchanged(ev, occ, draft) {
    const cur = { allDay: ev.allDay };
    C.setSpan(cur, occ.s, occ.e);
    const a = [ev.title || '', ev.cat, !!ev.allDay, ev.note || '', JSON.stringify(C.cleanRepeat(ev.repeat)), cur.start, cur.end];
    const b = [draft.title || '', draft.cat, !!draft.allDay, draft.note || '', JSON.stringify(C.cleanRepeat(draft.repeat)), draft.start, draft.end];
    return JSON.stringify(a) === JSON.stringify(b);
  }

  // ----- 管理者：登入 -----
  function openLogin(msg) {
    if (!REPO) { toast('找不到 GitHub repo 設定（config.js）', true); return; }
    const stamp = C.dateStr(now()).replace(/-/g, '') + '-' + C.timeStr(now()).replace(':', '');
    const tokenUrl = 'https://github.com/settings/personal-access-tokens/new?' + new URLSearchParams({
      name: 'schedule-editor-' + stamp, description: '編輯 ' + REPO + ' 時程表用', target_name: CFG.owner, expires_in: '365', contents: 'write'
    }).toString();
    const inp = h('input', { class: 'inp', id: 'f-token', type: 'password', autocomplete: 'off', spellcheck: 'false', placeholder: 'github_pat_…' });
    const remember = h('input', { type: 'checkbox', checked: true });
    const err = h('p', { class: 'err', role: 'alert' }, msg || '');
    const btn = h('button', { type: 'submit', class: 'btn btn--primary' }, '登入');
    const body = [
      h('p', null, '只有你本人可以編輯。登入需要一組「只能修改這個時程表」的 GitHub 權杖，權杖只會存在這台裝置的瀏覽器裡。'),
      h('ol', { class: 'steps' },
        h('li', null, h('a', { href: tokenUrl, target: '_blank', rel: 'noopener' }, '開啟 GitHub 的建立權杖頁面'), '（名稱和權限已經幫你填好）'),
        h('li', null, 'Repository access 選「Only select repositories」，再選 ', h('b', null, CFG.repo)),
        h('li', null, '確認 Permissions 裡的 Contents 是「Read and write」'),
        h('li', null, '按最下面的「Generate token」，複製產生的權杖，貼到下面')),
      h('div', { class: 'field' }, h('label', { class: 'lbl', for: 'f-token' }, '權杖'), inp),
      h('label', { class: 'check' }, remember, '在這台裝置記住我'),
      err
    ];
    showDialog({
      title: '管理者登入', body, dismissable: true, focus: inp,
      foot: [h('span', { class: 'bar__spacer' }), h('button', { type: 'button', class: 'btn btn--ghost', onclick: closeDialog }, '取消'), btn],
      onSubmit: async () => {
        btn.disabled = true; btn.textContent = '確認中…'; err.textContent = '';
        try { await login(inp.value, remember.checked); closeDialog(); toast('已登入，可以開始編輯了'); }
        catch (e) { err.textContent = e.message; }
        finally { btn.disabled = false; btn.textContent = '登入'; }
      }
    });
  }

  // ----- 管理者：設定 -----
  function openSettings() {
    if (!S.data) return;
    const m = S.data.meta;
    const f = {};
    f.title = h('input', { class: 'inp', id: 's-title', maxlength: 60, value: m.title });
    f.notice = h('textarea', { class: 'inp', id: 's-notice', rows: 3, maxlength: 1000, value: m.notice, placeholder: '例如：綠色的時段都可以直接找我（留空就不顯示）' });
    f.week = h('select', { class: 'inp', id: 's-week' }, h('option', { value: '0' }, '星期日'), h('option', { value: '1' }, '星期一'));
    f.week.value = String(m.weekStart);
    f.tz = h('input', { class: 'inp', id: 's-tz', value: m.timeZone, list: 's-tzlist', autocomplete: 'off', spellcheck: 'false' });
    const tzlist = h('datalist', { id: 's-tzlist' }, ['Asia/Taipei', 'Asia/Tokyo', 'Asia/Hong_Kong', 'Asia/Shanghai', 'Asia/Singapore', 'Asia/Seoul',
      'America/Los_Angeles', 'America/New_York', 'Europe/London'].map(z => h('option', { value: z })));
    const rows = S.data.categories.map(c => Object.assign({}, c));
    const catWrap = h('div');
    function drawCats(focusLast) {
      catWrap.textContent = '';
      rows.forEach((c, i) => {
        const name = h('input', { class: 'inp', value: c.name, maxlength: 16, 'aria-label': '類別名稱', oninput: e => { c.name = e.target.value; } });
        catWrap.append(h('div', { class: 'catrow' },
          h('input', { type: 'color', value: c.color, 'aria-label': '顏色', oninput: e => { c.color = e.target.value.toUpperCase(); } }),
          h('input', { class: 'inp', value: c.icon, maxlength: 8, 'aria-label': '圖示（可放 emoji）', placeholder: '圖示', oninput: e => { c.icon = e.target.value.trim(); } }),
          name,
          h('label', { class: 'check', title: '勾選後，這類時段會顯示在「下一個可預約時段」' },
            h('input', { type: 'checkbox', checked: c.bookable, onchange: e => { c.bookable = e.target.checked; } }), '可預約'),
          h('button', {
            type: 'button', class: 'btn btn--icon btn--danger', 'aria-label': '刪除這個類別', title: '刪除',
            onclick: async () => {
              if (rows.length <= 1) { toast('至少要留一個類別', true); return; }
              const used = S.data.events.filter(e => e.cat === c.id).length;
              if (used) {
                const ok = await ask({ title: '刪除「' + (c.name || '這個類別') + '」？', text: '有 ' + used + ' 個安排用到它，刪除後會顯示成「未分類」。', choices: [{ value: 'ok', label: '刪除', kind: 'danger' }] });
                if (!ok) return;
              }
              rows.splice(i, 1);
              drawCats();
            }
          }, '×')));
        if (focusLast && i === rows.length - 1) setTimeout(() => { name.focus(); name.select(); }, 30);
      });
    }
    drawCats();
    const fileInp = h('input', {
      type: 'file', accept: '.json,application/json', hidden: true, onchange: async e => {
        const file = e.target.files && e.target.files[0];
        e.target.value = '';
        if (!file) return;
        let raw;
        try { raw = JSON.parse(await file.text()); } catch (x) { toast('這個檔案不是正確的備份檔', true); return; }
        const n = C.normalize(raw);
        const ok = await ask({ title: '用備份取代目前的內容？', text: '備份裡有 ' + n.events.length + ' 個安排。目前的內容會被取代（GitHub 的修改紀錄裡還是找得回來）。', choices: [{ value: 'ok', label: '取代', kind: 'danger' }] });
        if (!ok) return;
        closeDialog();
        commit([{ t: 'all', data: raw }], '已從備份還原');
      }
    });
    const err = h('p', { class: 'err', role: 'alert' });
    const body = [
      h('div', { class: 'field' }, h('label', { class: 'lbl', for: 's-title' }, '網站標題（留空就不顯示）'), f.title),
      h('div', { class: 'field' }, h('label', { class: 'lbl', for: 's-notice' }, '給大家看的說明（顯示在現在狀態下面）'), f.notice),
      h('div', { class: 'row' },
        h('div', { class: 'field', style: { flex: '1 1 140px' } }, h('label', { class: 'lbl', for: 's-week' }, '月曆一週從哪天開始'), f.week),
        h('div', { class: 'field', style: { flex: '1 1 180px' } }, h('label', { class: 'lbl', for: 's-tz' }, '時區'), f.tz, tzlist)),
      h('hr', { class: 'sep' }),
      h('div', { class: 'field' }, h('span', { class: 'lbl' }, '類別（顏色、圖示、名稱）'), catWrap,
        h('div', { class: 'row' }, h('button', {
          type: 'button', class: 'btn btn--small', onclick: () => {
            rows.push({ id: 'c' + Date.now().toString(36), name: '新類別', icon: '', color: '#5B8DEF', bookable: false });
            drawCats(true);
          }
        }, '＋ 新增類別')),
        h('p', { class: 'small' }, '勾選「可預約」的類別，會出現在最上面的「下一個可預約時段」。')),
      h('hr', { class: 'sep' }),
      h('div', { class: 'field' }, h('span', { class: 'lbl' }, '備份'),
        h('div', { class: 'row' },
          h('button', {
            type: 'button', class: 'btn btn--small', onclick: () => {
              const blob = new Blob([C.serialize(S.data)], { type: 'application/json' });
              const a = h('a', { href: URL.createObjectURL(blob), download: 'schedule-backup-' + C.dateStr(now()) + '.json' });
              document.body.append(a); a.click();
              setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1500);
            }
          }, '下載備份'),
          h('button', { type: 'button', class: 'btn btn--small', onclick: () => fileInp.click() }, '從備份還原'), fileInp),
        h('p', { class: 'small' }, '每次修改都會存成 GitHub 的一筆紀錄，在頁尾「修改紀錄」可以看到以前的版本。')),
      err
    ];
    showDialog({
      title: '設定', body,
      foot: [h('span', { class: 'bar__spacer' }), h('button', { type: 'button', class: 'btn btn--ghost', onclick: closeDialog }, '取消'), h('button', { type: 'submit', class: 'btn btn--primary' }, '儲存設定')],
      onSubmit: () => {
        err.textContent = '';
        const zone = f.tz.value.trim();
        if (!C.validTimeZone(zone)) { err.textContent = '時區名稱不正確，例如 Asia/Taipei。'; return; }
        const cats = rows.map(c => ({ id: c.id, name: String(c.name || '').trim(), icon: String(c.icon || '').trim(), color: c.color, bookable: !!c.bookable }));
        if (cats.some(c => !c.name)) { err.textContent = '每個類別都要有名稱。'; return; }
        const meta = { title: f.title.value.trim(), notice: f.notice.value.trim(), timeZone: zone, weekStart: Number(f.week.value) === 1 ? 1 : 0 };
        const ops = [];
        if (JSON.stringify(meta) !== JSON.stringify({ title: m.title, notice: m.notice, timeZone: m.timeZone, weekStart: m.weekStart })) ops.push({ t: 'meta', meta });
        if (JSON.stringify(cats) !== JSON.stringify(S.data.categories)) ops.push({ t: 'cats', cats });
        closeDialog();
        if (ops.length) commit(ops, '設定已更新');
      }
    });
  }

  // ================= 時鐘、鍵盤、滑動 =================
  function tick() {
    if (!S.data) return;
    const t = now();
    const clk = $('#nowClock');
    if (clk && clk.firstChild) {
      const p = C.parts(t);
      clk.firstChild.nodeValue = pad(p.h) + ':' + pad(p.mi);
      if (clk.lastChild) clk.lastChild.textContent = ':' + pad(p.s);
    }
    if (C.dayOf(t) !== S.today) { render(); return; }
    if (t >= S.nowBoundary || t - S.sumAt >= 60) renderSide();
    else {
      const u = $('#nowUntil'), cur = S.sum && S.sum.current[0];
      if (u && cur) u.textContent = untilText(cur, t);
    }
    if (S.tl) {
      const inRange = t >= S.tl.t0 && t < S.tl.t1;
      if (inRange && S.tl.line) {
        S.tl.line.style.top = ((t - S.tl.t0) * S.tl.pps) + 'px';
        S.tl.line.firstChild.textContent = C.timeStr(t, S.tl.level === 'minute');
      } else if (inRange !== !!S.tl.line) renderView();
    }
  }
  function onKey(e) {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.isComposing || !S.data) return;
    if (document.querySelector('dialog[open]')) return;
    const tag = ((e.target && e.target.tagName) || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || (e.target && e.target.isContentEditable)) return;
    const nav = k => $('#bar a[data-nav=' + k + ']');
    if (e.key === 'Escape' && S.mode) { e.preventDefault(); setMode(null); return; }
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      const a = nav(e.key === 'ArrowLeft' ? 'prev' : 'next');
      if (a) { e.preventDefault(); go(a.getAttribute('href')); }
    } else if (e.key === 't' || e.key === 'T') {
      const a = nav('today');
      if (a) go(a.getAttribute('href'), true);
    } else if (e.key === 'Escape') {
      const links = document.querySelectorAll('#bar .crumbs a');
      if (links.length) go(links[links.length - 1].getAttribute('href'));
    }
  }
  function bindSwipe() {
    const v = $('#view');
    let sw = null;
    v.addEventListener('touchstart', e => { sw = e.touches.length === 1 ? { x: e.touches[0].clientX, y: e.touches[0].clientY, t: Date.now() } : null; }, { passive: true });
    v.addEventListener('touchend', e => {
      if (!sw) return;
      const p = e.changedTouches[0], dx = p.clientX - sw.x, dy = p.clientY - sw.y, dt = Date.now() - sw.t;
      sw = null;
      if (dt < 700 && Math.abs(dx) > 70 && Math.abs(dy) < Math.abs(dx) * 0.5) {
        const a = $('#bar a[data-nav=' + (dx < 0 ? 'next' : 'prev') + ']');
        if (a) go(a.getAttribute('href'));
      }
    }, { passive: true });
  }

  // ================= 開始 =================
  function init() {
    const t = store.get(KEY_TOKEN);
    if (t && REPO) { S.token = t; S.owner = true; loadStoredOps(); if (S.ops.length) S.sync = 'pending'; }
    for (const d of [$('#dlg'), $('#dlgAsk')]) {
      d.addEventListener('pointerdown', e => { d._bd = e.target === d; });
      d.addEventListener('click', e => { if (e.target === d && d._bd && d.dataset.dismiss === '1') d.close(); d._bd = false; });
    }
    $('#dlgAsk').dataset.dismiss = '1';
    window.addEventListener('hashchange', () => render(true));
    let fitRaf = 0;
    window.addEventListener('resize', () => { cancelAnimationFrame(fitRaf); fitRaf = requestAnimationFrame(fitTimeline); });
    document.addEventListener('keydown', onKey);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') { if (Date.now() - S.loadedAt > 30000 && !S.saving) refresh(); }
      else if (S.owner && S.ops.length) saveNow();
    });
    window.addEventListener('online', () => { if (S.owner && S.ops.length) saveNow(); else refresh(); });
    window.addEventListener('beforeunload', e => { if (S.owner && (S.ops.length || S.saving)) { e.preventDefault(); e.returnValue = ''; } });
    bindSwipe();
    render(true);
    refresh();
    setInterval(tick, 1000);
    schedulePoll();
  }
  init();
})();
