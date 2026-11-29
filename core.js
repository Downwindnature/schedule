/*!
 * 時程表核心邏輯（純計算，不碰畫面；也可以在 Node 裡測試）
 *
 * 時間的表示法：「牆上時間秒數」
 *   把設定時區（預設台灣）的當地時間直接當成 UTC 來計算，
 *   例如 2026-12-05 14:00 台灣時間 → Date.UTC(2026, 11, 5, 14) / 1000。
 *   這樣不論訪客的手機設在哪個時區，看到的都是同一份台灣時間。
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ScheduleCore = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var MIN = 60, HOUR = 3600, DAY = 86400;
  var WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];
  var FREQS = ['daily', 'weekly', 'monthly', 'yearly'];

  var DEFAULT_CATEGORIES = [
    { id: 'free',   name: '可預約',    icon: '🟢', color: '#1FA463', bookable: true },
    { id: 'booked', name: '已有約',    icon: '📌', color: '#E08A1E', bookable: false },
    { id: 'game',   name: '遊戲中',    icon: '🎮', color: '#7C4DDB', bookable: false },
    { id: 'busy',   name: '忙碌',      icon: '⛔', color: '#D9434B', bookable: false },
    { id: 'work',   name: '上班／上課', icon: '💼', color: '#2F6FD6', bookable: false },
    { id: 'rest',   name: '休息',      icon: '😴', color: '#6B7A90', bookable: false },
    { id: 'other',  name: '其他',      icon: '✨', color: '#138D8A', bookable: false }
  ];
  var DEFAULT_META = { title: '', notice: '', timeZone: 'Asia/Taipei', weekStart: 0 };

  // ---------- 小工具 ----------
  function pad(n, w) { return String(n).padStart(w || 2, '0'); }
  function mod(a, b) { return ((a % b) + b) % b; }
  function clone(x) { return x == null ? x : JSON.parse(JSON.stringify(x)); }
  function uniq(arr) { return arr.filter(function (v, i) { return arr.indexOf(v) === i; }); }

  // ---------- 牆上時間 ----------
  function wall(y, mo, d, h, mi, s) {
    return Math.floor(Date.UTC(y, mo - 1, d, h || 0, mi || 0, s || 0) / 1000);
  }
  function parts(sec) {
    var t = new Date(sec * 1000);
    return { y: t.getUTCFullYear(), mo: t.getUTCMonth() + 1, d: t.getUTCDate(),
      h: t.getUTCHours(), mi: t.getUTCMinutes(), s: t.getUTCSeconds(), wd: t.getUTCDay() };
  }
  var RE_DT = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/;
  /** "2026-12-05" 或 "2026-12-05T14:00[:00]" → 牆上秒數；格式錯誤回傳 NaN */
  function parse(str) {
    var m = RE_DT.exec(String(str == null ? '' : str).trim());
    if (!m) return NaN;
    var y = +m[1], mo = +m[2], d = +m[3], h = +(m[4] || 0), mi = +(m[5] || 0), s = +(m[6] || 0);
    if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return NaN;
    var v = wall(y, mo, d, h, mi, s);
    var p = parts(v);
    if (p.y !== y || p.mo !== mo || p.d !== d) return NaN; // 例如 2 月 30 日
    return v;
  }
  function dateStr(sec) { var p = parts(sec); return pad(p.y, 4) + '-' + pad(p.mo) + '-' + pad(p.d); }
  function timeStr(sec, withSec) {
    var p = parts(sec);
    return pad(p.h) + ':' + pad(p.mi) + (withSec ? ':' + pad(p.s) : '');
  }
  function dateTimeStr(sec) { return dateStr(sec) + 'T' + timeStr(sec, true); }
  function dayOf(sec) { return Math.floor(sec / DAY); }          // 1970-01-01 = 第 0 天
  function startOfDay(sec) { return dayOf(sec) * DAY; }
  function weekdayOfDay(d) { return mod(d + 4, 7); }              // 1970-01-01 是星期四
  function daysInMonth(y, mo) { return new Date(Date.UTC(y, mo, 0)).getUTCDate(); }
  function addMonths(y, mo, n) {
    var t = y * 12 + (mo - 1) + n;
    return { y: Math.floor(t / 12), mo: mod(t, 12) + 1 };
  }

  var dtfCache = Object.create(null);
  /** 現在在某個時區的牆上時間秒數 */
  function nowIn(timeZone, ms) {
    var at = ms == null ? Date.now() : ms;
    var f = dtfCache[timeZone];
    if (!f) {
      f = dtfCache[timeZone] = new Intl.DateTimeFormat('en-US', {
        timeZone: timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
        hour: 'numeric', minute: 'numeric', second: 'numeric'
      });
    }
    var o = {};
    f.formatToParts(new Date(at)).forEach(function (p) { o[p.type] = p.value; });
    return wall(+o.year, +o.month, +o.day, (+o.hour) % 24, +o.minute, +o.second);
  }
  function validTimeZone(tz) {
    if (!tz || typeof tz !== 'string') return false;
    try { new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(0); return true; } catch (e) { return false; }
  }
  /** 例如 "UTC+8" */
  function tzOffsetLabel(timeZone, ms) {
    var at = ms == null ? Date.now() : ms;
    var diff = Math.round((nowIn(timeZone, at) - Math.floor(at / 1000)) / 60);
    var a = Math.abs(diff);
    return 'UTC' + (diff >= 0 ? '+' : '-') + Math.floor(a / 60) + (a % 60 ? ':' + pad(a % 60) : '');
  }

  // ---------- 事件 ----------
  /**
   * 事件格式：
   * { id, title, cat, allDay, start, end, note?, repeat?, ex? }
   *   一般事件：start / end = "YYYY-MM-DDTHH:MM:SS"（結束時間不含）
   *   整天事件：start / end = "YYYY-MM-DD"（結束日期含當天）
   *   repeat = { freq: daily|weekly|monthly|yearly, interval, days?: [0..6], until?: "YYYY-MM-DD" }
   *   ex = ["YYYY-MM-DD", ...] 這幾天不出現（只刪掉／只改了這一天）
   */
  function span(ev) {
    if (ev.allDay) {
      var s = parse(String(ev.start).slice(0, 10));
      var e = parse(String(ev.end || ev.start).slice(0, 10));
      return { s: s, e: e + DAY };
    }
    return { s: parse(ev.start), e: parse(ev.end) };
  }
  /** 依整天與否，把秒數區間寫回 start / end 字串 */
  function setSpan(ev, s, e) {
    if (ev.allDay) {
      s = startOfDay(s);
      e = Math.max(s + DAY, Math.ceil(e / DAY) * DAY);
      ev.start = dateStr(s); ev.end = dateStr(e - DAY);
    } else {
      ev.start = dateTimeStr(s); ev.end = dateTimeStr(e);
    }
    return ev;
  }

  function matches(rep, s0, d) {
    var sd = dayOf(s0);
    if (d < sd) return false;
    var iv = Math.max(1, Math.floor(rep.interval) || 1);
    if (rep.freq === 'daily') return (d - sd) % iv === 0;
    if (rep.freq === 'weekly') {
      var days = Array.isArray(rep.days) && rep.days.length ? rep.days : [weekdayOfDay(sd)];
      if (days.indexOf(weekdayOfDay(d)) < 0) return false;
      var week0 = sd - weekdayOfDay(sd);
      return Math.floor((d - week0) / 7) % iv === 0;
    }
    var a = parts(s0), b = parts(d * DAY);
    if (rep.freq === 'monthly') {
      if (b.d !== a.d) return false;                  // 沒有 31 號的月份就跳過
      return ((b.y - a.y) * 12 + (b.mo - a.mo)) % iv === 0;
    }
    if (rep.freq === 'yearly') {
      if (b.d !== a.d || b.mo !== a.mo) return false;
      return (b.y - a.y) % iv === 0;
    }
    return false;
  }

  /**
   * 展開 [from, to) 之間的所有「出現」，重複事件會展開成每一次。
   * 回傳 [{ ev, s, e, date, key }]，date 是重複事件那一次的開始日期（一般事件為 null）
   */
  function expand(events, from, to) {
    var out = [];
    for (var i = 0; i < events.length; i++) {
      var ev = events[i];
      var sp = span(ev);
      if (!(sp.e > sp.s)) continue;
      var dur = sp.e - sp.s;
      var rep = ev.repeat;
      if (!rep || FREQS.indexOf(rep.freq) < 0) {
        if (sp.e > from && sp.s < to) out.push({ ev: ev, s: sp.s, e: sp.e, date: null, key: ev.id });
        continue;
      }
      var tod = sp.s - startOfDay(sp.s);
      var sd = dayOf(sp.s);
      var until = rep.until ? parse(String(rep.until).slice(0, 10)) : NaN;
      var lastD = isNaN(until) ? Infinity : dayOf(until);
      var ex = Array.isArray(ev.ex) && ev.ex.length ? ev.ex : null;
      var d0 = Math.max(sd, Math.floor((from - tod - dur) / DAY));
      var d1 = Math.min(lastD, Math.floor((to - 1 - tod) / DAY));
      if (d1 - d0 > 3700) d1 = d0 + 3700;               // 安全上限：一次最多約十年
      for (var d = d0; d <= d1; d++) {
        if (!matches(rep, sp.s, d)) continue;
        var s = d * DAY + tod, e = s + dur;
        if (e <= from || s >= to) continue;
        var date = dateStr(d * DAY);
        if (ex && ex.indexOf(date) >= 0) continue;
        out.push({ ev: ev, s: s, e: e, date: date, key: ev.id + '@' + date });
      }
    }
    out.sort(function (a, b) {
      return (a.s - b.s) || ((b.e - b.s) - (a.e - a.s)) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    });
    return out;
  }

  /** 「現在」的狀態：正在進行、接下來、下一個可預約時段 */
  function nowSummary(data, now) {
    var occ = expand(data.events, now - 3 * DAY, now + 60 * DAY);
    var bookable = {};
    data.categories.forEach(function (c) { if (c.bookable) bookable[c.id] = true; });
    var current = occ.filter(function (o) { return o.s <= now && o.e > now; });
    current.sort(function (a, b) {
      // 先顯示有時段的（比整天更具體），再顯示最近開始、時間最短的
      return ((a.ev.allDay ? 1 : 0) - (b.ev.allDay ? 1 : 0)) || (b.s - a.s) || ((a.e - a.s) - (b.e - b.s));
    });
    var upcoming = occ.filter(function (o) { return o.s > now; });
    var nextFree = null;
    for (var i = 0; i < occ.length; i++) {
      if (occ[i].e > now && bookable[occ[i].ev.cat]) { nextFree = occ[i]; break; }
    }
    return { current: current, upcoming: upcoming, nextFree: nextFree };
  }

  /** 重疊的安排並排顯示：幫每個項目算出第幾欄、共幾欄（items 需依 s 排序） */
  function columns(items, minDur) {
    var md = minDur || 0, done = [], group = [], colEnds = [], groupEnd = -Infinity;
    function flush() {
      group.forEach(function (it) { it.cols = colEnds.length; });
      done.push.apply(done, group);
      group = []; colEnds = []; groupEnd = -Infinity;
    }
    items.forEach(function (it) {
      var ve = Math.max(it.e, it.s + md);
      if (group.length && it.s >= groupEnd) flush();
      var c = -1;
      for (var k = 0; k < colEnds.length; k++) { if (colEnds[k] <= it.s) { c = k; break; } }
      if (c < 0) { c = colEnds.length; colEnds.push(ve); } else colEnds[c] = ve;
      it.col = c; group.push(it); groupEnd = Math.max(groupEnd, ve);
    });
    if (group.length) flush();
    return done;
  }

  // ---------- 資料整理 ----------
  function cleanRepeat(r) {
    if (!r || FREQS.indexOf(r.freq) < 0) return null;
    var out = { freq: r.freq, interval: Math.max(1, Math.min(99, Math.floor(r.interval) || 1)) };
    if (r.freq === 'weekly') {
      out.days = uniq((Array.isArray(r.days) ? r.days : []).map(Number)
        .filter(function (x) { return x >= 0 && x <= 6 && Math.floor(x) === x; })).sort(function (a, b) { return a - b; });
    }
    if (r.until && !isNaN(parse(String(r.until).slice(0, 10)))) out.until = String(r.until).slice(0, 10);
    return out;
  }
  function cleanEvent(e) {
    if (!e || typeof e !== 'object' || !e.id) return null;
    var ev = {
      id: String(e.id).slice(0, 40),
      title: String(e.title == null ? '' : e.title).slice(0, 80),
      cat: String(e.cat == null ? '' : e.cat),
      allDay: !!e.allDay,
      start: String(e.start == null ? '' : e.start),
      end: String(e.end == null ? (e.start || '') : e.end)
    };
    if (e.note) ev.note = String(e.note).slice(0, 2000);
    var rep = cleanRepeat(e.repeat);
    if (rep) {
      ev.repeat = rep;
      if (Array.isArray(e.ex)) {
        var ex = uniq(e.ex.map(String).filter(function (x) { return !isNaN(parse(x)) && x.length === 10; })).sort();
        if (ex.length) ev.ex = ex;
      }
    }
    var sp = span(ev);
    if (isNaN(sp.s) || isNaN(sp.e) || sp.e <= sp.s) return null;
    return ev;
  }
  function cleanCategory(c) {
    if (!c || !c.id || !c.name) return null;
    return {
      id: String(c.id).slice(0, 24),
      name: String(c.name).slice(0, 16),
      icon: String(c.icon == null ? '' : c.icon).slice(0, 8),
      color: /^#[0-9a-f]{6}$/i.test(c.color) ? c.color : '#6B7A90',
      bookable: !!c.bookable
    };
  }
  /** 把讀進來的資料整理成安全、完整的格式 */
  function normalize(raw, defaults) {
    var d = raw && typeof raw === 'object' ? raw : {};
    var meta = Object.assign({}, DEFAULT_META, defaults && defaults.meta,
      d.meta && typeof d.meta === 'object' ? d.meta : {});
    meta.title = String(meta.title == null ? '' : meta.title).slice(0, 60);
    meta.notice = String(meta.notice || '').slice(0, 1000);
    if (!validTimeZone(meta.timeZone)) meta.timeZone = DEFAULT_META.timeZone;
    meta.weekStart = Number(meta.weekStart) === 1 ? 1 : 0;
    var cats = Array.isArray(d.categories) ? d.categories.map(cleanCategory).filter(Boolean) : [];
    var seen = {};
    cats = cats.filter(function (c) { if (seen[c.id]) return false; seen[c.id] = 1; return true; });
    if (!cats.length) cats = clone(DEFAULT_CATEGORIES);
    var evSeen = {};
    var events = (Array.isArray(d.events) ? d.events : []).map(cleanEvent).filter(function (e) {
      if (!e || evSeen[e.id]) return false; evSeen[e.id] = 1; return true;
    });
    return {
      version: 1,
      rev: Math.max(0, Math.floor(Number(d.rev)) || 0),
      updatedAt: typeof d.updatedAt === 'string' ? d.updatedAt : '',
      meta: meta, categories: cats, events: events
    };
  }

  /** 寫回 JSON：每個安排一行，方便在 GitHub 上看歷史差異 */
  function serialize(data) {
    var evs = data.events.slice().sort(function (a, b) {
      return (span(a).s - span(b).s) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    });
    function list(arr) { return arr.length ? arr.map(function (x) { return '  ' + JSON.stringify(x); }).join(',\n') + '\n' : ''; }
    return '{\n' +
      ' "version": 1,\n' +
      ' "rev": ' + (Math.floor(data.rev) || 0) + ',\n' +
      ' "updatedAt": ' + JSON.stringify(data.updatedAt || '') + ',\n' +
      ' "meta": ' + JSON.stringify(data.meta) + ',\n' +
      ' "categories": [\n' + list(data.categories) + ' ],\n' +
      ' "events": [\n' + list(evs) + ' ]\n' +
      '}\n';
  }

  // ---------- 變更（ops） ----------
  // { t:'put', ev } 新增或覆蓋 / { t:'del', id } / { t:'meta', meta } / { t:'cats', cats } / { t:'all', data }
  function applyOps(data, ops) {
    var out = clone(data);
    (ops || []).forEach(function (op) {
      if (!op) return;
      if (op.t === 'put' && op.ev && op.ev.id) {
        var ev = cleanEvent(op.ev);
        if (!ev) return;
        var i = -1;
        for (var k = 0; k < out.events.length; k++) if (out.events[k].id === ev.id) { i = k; break; }
        if (i >= 0) out.events[i] = ev; else out.events.push(ev);
      } else if (op.t === 'del') {
        out.events = out.events.filter(function (e) { return e.id !== op.id; });
      } else if (op.t === 'meta' && op.meta) {
        out.meta = normalize({ meta: Object.assign({}, out.meta, op.meta), categories: out.categories }).meta;
      } else if (op.t === 'cats' && Array.isArray(op.cats)) {
        var cats = op.cats.map(cleanCategory).filter(Boolean);
        if (cats.length) out.categories = cats;
      } else if (op.t === 'all' && op.data) {
        var n = normalize(op.data);
        out.meta = n.meta; out.categories = n.categories; out.events = n.events;
      }
    });
    return out;
  }

  function withoutRepeat(ev) { var x = clone(ev); delete x.repeat; delete x.ex; return x; }
  function shiftDates(list, days) {
    return (list || []).map(function (x) { return dateStr(parse(x) + days * DAY); });
  }

  /**
   * 編輯一個安排，回傳要套用的 ops。
   *   orig：原本的事件；occ：點到的那一次 {date, s, e}（一般事件可為 null）
   *   draft：編輯後的內容；scope：'one' 只有這一天 / 'following' 這天和之後 / 'all' 全部
   */
  function planEdit(orig, occ, draft, scope, newId) {
    var d = clone(draft);
    delete d.id;
    if (!orig) return [{ t: 'put', ev: Object.assign({ id: newId }, d) }];
    if (!orig.repeat || !occ || !occ.date) return [{ t: 'put', ev: Object.assign({}, d, { id: orig.id }) }];

    var ds = span(d);
    if (!d.repeat) {
      // 重複的安排改成「不重複」：只留下正在編輯的這一次
      return [{ t: 'put', ev: Object.assign(withoutRepeat(d), { id: orig.id }) }];
    }
    var firstDate = dateStr(span(orig).s);
    if (scope === 'following' && occ.date <= firstDate) scope = 'all';

    if (scope === 'one') {
      var parent = clone(orig);
      parent.ex = uniq((orig.ex || []).concat([occ.date])).sort();
      var child = Object.assign(withoutRepeat(d), { id: newId });
      return [{ t: 'put', ev: parent }, { t: 'put', ev: child }];
    }
    if (scope === 'following') {
      var head = clone(orig);
      head.repeat = Object.assign({}, orig.repeat, { until: dateStr(parse(occ.date) - DAY) });
      var exBefore = (orig.ex || []).filter(function (x) { return x < occ.date; });
      if (exBefore.length) head.ex = exBefore; else delete head.ex;
      var tail = Object.assign({}, d, { id: newId });
      var shift = dayOf(ds.s) - dayOf(occ.s);
      var exAfter = shiftDates((orig.ex || []).filter(function (x) { return x > occ.date; }), shift);
      if (exAfter.length) tail.ex = exAfter; else delete tail.ex;
      return [{ t: 'put', ev: head }, { t: 'put', ev: tail }];
    }
    // 'all'：把這一次的改動（時間平移、長度）套用到整個系列
    var os = span(orig);
    var newS = os.s + (ds.s - occ.s);
    var ev = Object.assign({}, d, { id: orig.id });
    setSpan(ev, newS, newS + (ds.e - ds.s));
    var dayShift = dayOf(span(ev).s) - dayOf(os.s);
    var ex = shiftDates(orig.ex, dayShift);
    if (ex.length) ev.ex = ex; else delete ev.ex;
    return [{ t: 'put', ev: ev }];
  }

  /** 刪除：scope 同上 */
  function planDelete(orig, occ, scope) {
    if (!orig.repeat || !occ || !occ.date || scope === 'all') return [{ t: 'del', id: orig.id }];
    if (scope === 'one') {
      var ev = clone(orig);
      ev.ex = uniq((orig.ex || []).concat([occ.date])).sort();
      return [{ t: 'put', ev: ev }];
    }
    var firstDate = dateStr(span(orig).s);
    if (occ.date <= firstDate) return [{ t: 'del', id: orig.id }];
    var head = clone(orig);
    head.repeat = Object.assign({}, orig.repeat, { until: dateStr(parse(occ.date) - DAY) });
    var exBefore = (orig.ex || []).filter(function (x) { return x < occ.date; });
    if (exBefore.length) head.ex = exBefore; else delete head.ex;
    return [{ t: 'put', ev: head }];
  }

  /**
   * 一次刪除多個「出現」：一般事件整個刪掉；重複事件只把選到的那幾天加進例外日期
   *   occs = [{ id, date }]（date 是重複事件那一次的日期，一般事件為 null）
   */
  function planDeleteMany(events, occs) {
    var byId = {}, groups = {}, order = [];
    events.forEach(function (e) { byId[e.id] = e; });
    (occs || []).forEach(function (o) {
      if (!groups[o.id]) { groups[o.id] = []; order.push(o.id); }
      if (o.date) groups[o.id].push(o.date);
    });
    var ops = [];
    order.forEach(function (id) {
      var ev = byId[id];
      if (!ev) return;
      if (!ev.repeat || !groups[id].length) { ops.push({ t: 'del', id: id }); return; }
      var x = clone(ev);
      x.ex = uniq((ev.ex || []).concat(groups[id])).sort();
      ops.push({ t: 'put', ev: x });
    });
    return ops;
  }

  /** 算出「復原」用的反向變更（base 是套用 ops 之前的資料） */
  function inverseOps(base, ops) {
    var byId = {}, inv = [];
    base.events.forEach(function (e) { byId[e.id] = e; });
    (ops || []).forEach(function (op) {
      if (op.t === 'put' && op.ev) inv.unshift(byId[op.ev.id] ? { t: 'put', ev: clone(byId[op.ev.id]) } : { t: 'del', id: op.ev.id });
      else if (op.t === 'del') { if (byId[op.id]) inv.unshift({ t: 'put', ev: clone(byId[op.id]) }); }
      else if (op.t === 'meta') inv.unshift({ t: 'meta', meta: clone(base.meta) });
      else if (op.t === 'cats') inv.unshift({ t: 'cats', cats: clone(base.categories) });
      else if (op.t === 'all') inv.unshift({ t: 'all', data: clone(base) });
    });
    return inv;
  }

  // ---------- 文字 ----------
  function fmtDuration(sec, withSeconds) {
    sec = Math.max(0, Math.round(sec));
    var d = Math.floor(sec / DAY), h = Math.floor((sec % DAY) / HOUR), m = Math.floor((sec % HOUR) / MIN), s = sec % MIN;
    var out = [];
    if (d) out.push(d + ' 天');
    if (h) out.push(h + ' 小時');
    if (m) out.push(m + ' 分');
    if (s && (withSeconds || (!d && !h))) out.push(s + ' 秒');
    if (!out.length) return withSeconds || sec === 0 ? '0 秒' : '不到 1 分';
    return out.join(' ');
  }
  function fmtMD(sec) { var p = parts(sec); return p.mo + '/' + p.d + '（' + WEEKDAYS[p.wd] + '）'; }
  function fmtLongDate(sec) { var p = parts(sec); return p.mo + ' 月 ' + p.d + ' 日（' + WEEKDAYS[p.wd] + '）'; }
  function hasSec(sec) { return mod(sec, MIN) !== 0; }

  function describeRepeat(rep, startSec) {
    if (!rep || FREQS.indexOf(rep.freq) < 0) return '不重複';
    var n = rep.interval > 1 ? Math.floor(rep.interval) : 1;
    var p = parts(startSec);
    var txt;
    if (rep.freq === 'daily') txt = n > 1 ? '每 ' + n + ' 天' : '每天';
    else if (rep.freq === 'weekly') {
      var days = (rep.days && rep.days.length ? rep.days : [p.wd]).slice().sort(function (a, b) { return a - b; });
      var key = days.join(',');
      var label = days.length === 7 ? (n > 1 ? '每一天' : '天')
        : key === '1,2,3,4,5' ? (n > 1 ? '平日' : '個平日（週一到週五）')
        : key === '0,6' ? (n > 1 ? '週末' : '個週末')
        : '週' + days.map(function (x) { return WEEKDAYS[x]; }).join('、');
      txt = n > 1 ? '每 ' + n + ' 週的' + label : '每' + label;
    } else if (rep.freq === 'monthly') txt = (n > 1 ? '每 ' + n + ' 個月' : '每月') + '的 ' + p.d + ' 日';
    else txt = (n > 1 ? '每 ' + n + ' 年' : '每年') + '的 ' + p.mo + ' 月 ' + p.d + ' 日';
    if (rep.until) {
      var u = parts(parse(rep.until));
      txt += '，到 ' + u.y + '/' + u.mo + '/' + u.d + ' 為止';
    }
    return txt;
  }

  /** 這次變更的 GitHub 提交訊息 */
  function commitMessage(base, ops) {
    var known = {};
    (base && base.events || []).forEach(function (e) { known[e.id] = e; });
    var added = [], edited = [], removed = [], settings = false;
    (ops || []).forEach(function (op) {
      if (op.t === 'put' && op.ev) {
        var name = op.ev.title || '（未命名）';
        if (known[op.ev.id]) { if (edited.indexOf(name) < 0) edited.push(name); }
        else if (added.indexOf(name) < 0) added.push(name);
      } else if (op.t === 'del') {
        var e = known[op.id];
        removed.push(e ? (e.title || '（未命名）') : '1 項');
      } else settings = true;
    });
    function part(verb, arr) {
      if (!arr.length) return '';
      var names = arr.slice(0, 2).map(function (x) { return '「' + x + '」'; }).join('');
      return verb + names + (arr.length > 2 ? '等 ' + arr.length + ' 項' : '');
    }
    var msg = [part('新增', added), part('修改', edited), part('刪除', removed), settings ? '更新設定' : '']
      .filter(Boolean).join('，');
    return ('更新時程：' + (msg || '整理資料')).slice(0, 120);
  }

  function newId() { return 'e' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }

  // ---------- 編碼 ----------
  function utf8ToBase64(str) {
    var bytes = new TextEncoder().encode(str), bin = '', CH = 0x8000;
    for (var i = 0; i < bytes.length; i += CH) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
    return btoa(bin);
  }
  function base64ToUtf8(b64) {
    var bin = atob(String(b64).replace(/\s/g, ''));
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }

  /** 背景色上該用白字還是深色字 */
  function textOn(hex) {
    var n = parseInt(String(hex).slice(1), 16);
    if (isNaN(n)) return '#ffffff';
    var r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
    function lin(c) { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); }
    var L = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
    return (1.05 / (L + 0.05)) >= ((L + 0.05) / 0.0626) ? '#ffffff' : '#141B2B';
  }

  return {
    MIN: MIN, HOUR: HOUR, DAY: DAY, WEEKDAYS: WEEKDAYS, FREQS: FREQS,
    DEFAULT_CATEGORIES: DEFAULT_CATEGORIES, DEFAULT_META: DEFAULT_META,
    pad: pad, mod: mod, clone: clone, wall: wall, parts: parts, parse: parse,
    dateStr: dateStr, timeStr: timeStr, dateTimeStr: dateTimeStr,
    dayOf: dayOf, startOfDay: startOfDay, weekdayOfDay: weekdayOfDay, daysInMonth: daysInMonth, addMonths: addMonths,
    nowIn: nowIn, validTimeZone: validTimeZone, tzOffsetLabel: tzOffsetLabel,
    span: span, setSpan: setSpan, expand: expand, nowSummary: nowSummary, columns: columns,
    cleanEvent: cleanEvent, cleanRepeat: cleanRepeat, normalize: normalize, serialize: serialize,
    applyOps: applyOps, planEdit: planEdit, planDelete: planDelete, planDeleteMany: planDeleteMany, inverseOps: inverseOps,
    fmtDuration: fmtDuration, fmtMD: fmtMD, fmtLongDate: fmtLongDate, hasSec: hasSec,
    describeRepeat: describeRepeat, commitMessage: commitMessage, newId: newId,
    utf8ToBase64: utf8ToBase64, base64ToUtf8: base64ToUtf8, textOn: textOn
  };
});
