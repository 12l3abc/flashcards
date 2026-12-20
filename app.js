/* 复习卡 · 主逻辑
 * 卡片数据存在本机 localStorage，不依赖任何外部服务、不联网。
 * 存储结构见 PRD.md 第 4 节：{ version: 2, cards: [...] }
 */
(function () {
  'use strict';

  var STORAGE_KEY = 'flashcards.v2';     // 卡片数据（v2 增加了 source / related 字段）
  var LEGACY_KEY = 'flashcards.v1';      // 旧版数据，启动时自动迁移
  var LADDER = [1, 2, 4, 7, 15, 30];   // 「记得」的间隔阶梯（天）
  var BATCH = 5;                        // 每轮最多复习几张
  var MAX_LEN = 500;                    // 正反面最大字数
  var MAX_FILE_BYTES = 5 * 1024 * 1024; // 导入文件上限 5 MB，避免大文件卡住页面
  var DEFAULT_TAG = '未分类';

  var state = {
    cards: [],
    view: 'today',
    queue: [],
    qIndex: 0,
    revealed: false,
    roundGood: 0,
    roundAgain: 0,
    keyword: '',
    activeTags: [],
    editingId: null,
    importResult: null
  };

  var canStore = true;

  function $(id) { return document.getElementById(id); }

  /* ========== 日期工具（全部用本地日期，不碰时区） ========== */

  function pad(n) { return n < 10 ? '0' + n : '' + n; }

  function todayStr() {
    var d = new Date();
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  function addDays(dateStr, n) {
    var p = dateStr.split('-');
    var d = new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
    d.setDate(d.getDate() + n);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  function humanDate() {
    var d = new Date();
    var week = ['日', '一', '二', '三', '四', '五', '六'][d.getDay()];
    return d.getFullYear() + ' 年 ' + (d.getMonth() + 1) + ' 月 ' + d.getDate() + ' 日 · 星期' + week;
  }

  function shortDate(s) { return s.slice(5).replace('-', ' / '); }

  /* 校验 YYYY-MM-DD，并且是真实存在的日期（防止 2026-99-99 混入） */
  function isDateStr(s) {
    if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
    var p = s.split('-');
    var d = new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
    return d.getFullYear() === Number(p[0])
      && d.getMonth() + 1 === Number(p[1])
      && d.getDate() === Number(p[2]);
  }

  /* ========== 存储 ========== */

  function storageAvailable() {
    try {
      var k = '__fc_test__';
      localStorage.setItem(k, '1');
      localStorage.removeItem(k);
      return true;
    } catch (e) {
      return false;
    }
  }

  function normalizeCard(c) {
    // 把 v1 的旧卡补齐 v2 新增的字段，保证旧数据还能用
    if (!c || typeof c.front !== 'string' || typeof c.back !== 'string') return null;
    if (!Array.isArray(c.related)) c.related = [];
    if (typeof c.source !== 'string') c.source = '';
    if (typeof c.tag !== 'string' || !c.tag) c.tag = DEFAULT_TAG;
    if (typeof c.due !== 'string') c.due = todayStr();
    if (typeof c.interval !== 'number') c.interval = 1;
    if (typeof c.reps !== 'number') c.reps = 0;
    if (typeof c.createdAt !== 'string') c.createdAt = todayStr();
    return c;
  }

  function loadCards() {
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      var fromLegacy = false;

      if (!raw) {
        // 第一次用 v2：试着把 v1 的数据搬过来
        raw = localStorage.getItem(LEGACY_KEY);
        fromLegacy = !!raw;
      }
      if (!raw) return [];

      var data = JSON.parse(raw);
      var list = data && Array.isArray(data.cards) ? data.cards : [];
      var cleaned = [];
      list.forEach(function (c) {
        var n = normalizeCard(c);
        if (n) cleaned.push(n);
      });

      if (fromLegacy) {
        state.cards = cleaned;
        persist();                       // 迁移结果立即写到 v2
      }
      return cleaned;
    } catch (e) {
      return [];
    }
  }

  function persist() {
    if (!canStore) return;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ version: 2, cards: state.cards }));
    } catch (e) {
      canStore = false;
      $('storage-warn').hidden = false;
    }
  }

  /* ========== 卡片模型 ========== */

  function makeId() {
    return 'c_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
  }

  function newCard(front, back, tag, extra) {
    var ex = extra || {};
    // 导入自己导出的备份时，保留排期字段；AI 新生成的卡没有这些字段就用默认值
    var interval = (typeof ex.interval === 'number' && isFinite(ex.interval) && ex.interval >= 1)
      ? Math.min(Math.round(ex.interval), 3650) : 1;
    var reps = (typeof ex.reps === 'number' && isFinite(ex.reps) && ex.reps >= 0)
      ? Math.min(Math.round(ex.reps), 999) : 0;
    return {
      id: makeId(),
      front: front,
      back: back,
      tag: tag || DEFAULT_TAG,
      source: typeof ex.source === 'string' ? ex.source.trim().slice(0, 60) : '',
      related: Array.isArray(ex.related) ? ex.related.slice(0, 4) : [],
      createdAt: isDateStr(ex.createdAt) ? ex.createdAt : todayStr(),
      due: isDateStr(ex.due) ? ex.due : todayStr(),
      interval: interval,
      reps: reps
    };
  }

  function byDue(a, b) {
    if (a.due !== b.due) return a.due < b.due ? -1 : 1;
    if (a.createdAt === b.createdAt) return 0;
    return a.createdAt > b.createdAt ? -1 : 1;
  }

  function dueList() {
    var t = todayStr();
    return state.cards.filter(function (c) { return c.due <= t; }).sort(byDue);
  }

  function upcomingList() {
    var t = todayStr();
    return state.cards.filter(function (c) { return c.due > t; }).sort(byDue);
  }

  function allTags() {
    var seen = {};
    var out = [];
    state.cards.forEach(function (c) {
      var t = c.tag || DEFAULT_TAG;
      if (!seen[t]) { seen[t] = true; out.push(t); }
    });
    return out.sort();
  }

  /* ========== 视图切换 ========== */

  function showView(name) {
    state.view = name;
    var views = document.querySelectorAll('.view');
    for (var i = 0; i < views.length; i++) {
      views[i].hidden = views[i].id !== 'view-' + name;
    }
    var btns = document.querySelectorAll('.nav-btn');
    for (var j = 0; j < btns.length; j++) {
      btns[j].classList.toggle('is-active', btns[j].getAttribute('data-view') === name);
    }
    if (name === 'today') renderToday();
    if (name === 'all') renderAll();
    if (name === 'review') renderReview();
    window.scrollTo(0, 0);
  }

  /* ========== 今天 ========== */

  function renderToday() {
    $('today-date').textContent = humanDate();

    var total = state.cards.length;
    var due = dueList().length;

    $('today-main').hidden = total === 0;
    $('today-empty').hidden = total !== 0;
    if (total === 0) return;

    if (due > 0) {
      $('today-headline').textContent = '今天还有 ' + due + ' 张待复习';
      $('today-lede').textContent = '一轮 ' + Math.min(due, BATCH) + ' 张，一张不到 15 秒。先看问题，想一下，再翻面。';
    } else {
      $('today-headline').textContent = '今天清空了';
      $('today-lede').textContent = '没有到期的卡片。明天见，或者现在提前借 5 张。';
    }

    $('stat-total').textContent = String(total);
    $('stat-due').textContent = String(due);
    $('stat-tags').textContent = String(allTags().length);
  }

  /* ========== 复习 ========== */

  function startReview(borrow) {
    var due = dueList();
    var pool = due.length ? due : (borrow ? upcomingList() : []);
    state.queue = pool.slice(0, BATCH);
    state.qIndex = 0;
    state.revealed = false;
    state.roundGood = 0;
    state.roundAgain = 0;
    showView('review');
  }

  function renderReview() {
    var q = state.queue;
    var empty = q.length === 0;          // 没有可复习的卡
    var finished = !empty && state.qIndex >= q.length;

    $('review-empty').hidden = !empty;
    $('review-body').hidden = empty || finished;
    $('round-end').hidden = !finished;

    if (empty) return;

    if (finished) {
      $('round-summary').textContent = '这轮 ' + q.length + ' 张，记得 '
        + state.roundGood + ' 张，忘了 ' + state.roundAgain + ' 张';
      $('round-note').textContent = state.roundAgain > 0
        ? '忘掉的那几张，明天会自己回来。'
        : '这一轮全记得，明天见。';
      return;
    }

    var c = q[state.qIndex];
    $('review-progress').textContent = (state.qIndex + 1) + ' / ' + q.length;
    $('progress-fill').style.width = (state.qIndex / q.length * 100) + '%';
    $('flash').classList.toggle('is-back', state.revealed);
    $('flash-side').textContent = state.revealed ? '背面' : '正面';
    $('flash-text').textContent = state.revealed ? c.back : c.front;
    $('flash-hint').hidden = state.revealed;
    $('grade').hidden = !state.revealed;
    renderAssoc(state.revealed ? c : null);
  }

  /* ========== 知识点联想 ========== */

  function bigrams(text) {
    var t = String(text || '').replace(/\s+/g, '').toLowerCase();
    var set = {};
    if (t.length < 2) { if (t) set[t] = true; return set; }
    for (var i = 0; i < t.length - 1; i++) set[t.substr(i, 2)] = true;
    return set;
  }

  function jaccard(a, b) {
    var ka = Object.keys(a);
    if (!ka.length) return 0;
    var inter = 0;
    ka.forEach(function (k) { if (b[k]) inter++; });
    var union = ka.length + Object.keys(b).length - inter;
    return union ? inter / union : 0;
  }

  /* 本地相似度：2-gram 重叠 + 同标签加成，取最像的 3 张 */
  function similarCards(card) {
    var base = bigrams(card.front + card.back);
    var out = [];
    state.cards.forEach(function (o) {
      if (o.id === card.id) return;
      var sim = jaccard(base, bigrams(o.front + o.back));
      if (o.tag && o.tag === card.tag) sim += 0.1;
      if (sim >= 0.12) out.push({ card: o, sim: sim });
    });
    out.sort(function (a, b) { return b.sim - a.sim; });
    return out.slice(0, 3);
  }

  function renderAssoc(card) {
    var box = $('assoc');
    var words = $('assoc-words');
    var list = $('assoc-cards');
    words.textContent = '';
    list.textContent = '';

    if (!card) { box.hidden = true; return; }

    var rel = Array.isArray(card.related) ? card.related : [];
    var sims = similarCards(card);

    if (!rel.length && !sims.length) { box.hidden = true; return; }
    box.hidden = false;

    if (rel.length) {
      var lb = document.createElement('span');
      lb.className = 'assoc-label';
      lb.textContent = '关联词';
      words.appendChild(lb);
      rel.forEach(function (w) {
        var chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'chip chip-sm';
        chip.setAttribute('data-search', w);
        chip.textContent = w;
        words.appendChild(chip);
      });
    }

    if (sims.length) {
      var lb2 = document.createElement('span');
      lb2.className = 'assoc-label';
      lb2.textContent = '同主题';
      list.appendChild(lb2);
      sims.forEach(function (item) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'assoc-card';
        btn.setAttribute('data-search', item.card.front);
        btn.textContent = item.card.front;
        list.appendChild(btn);
      });
    }
  }

  function reveal() {
    if (state.qIndex >= state.queue.length) return;
    if (state.revealed) return;
    state.revealed = true;
    renderReview();
  }

  function grade(result) {
    if (!state.revealed) return;
    var card = state.queue[state.qIndex];
    if (!card) return;

    if (result === 'again') {
      card.reps = 0;
      card.interval = 1;
      card.due = addDays(todayStr(), 1);
      state.roundAgain++;
    } else {
      card.reps = (card.reps || 0) + 1;
      card.interval = LADDER[Math.min(card.reps, LADDER.length - 1)];
      card.due = addDays(todayStr(), card.interval);
      state.roundGood++;
    }

    persist();
    state.qIndex++;
    state.revealed = false;
    renderReview();
    renderToday();
  }

  /* ========== 录卡 ========== */

  function refreshTagSuggestions() {
    var list = $('tag-suggestions');
    list.textContent = '';
    allTags().forEach(function (t) {
      var o = document.createElement('option');
      o.value = t;
      list.appendChild(o);
    });
  }

  function onAddInput() {
    var f = $('f-front').value.trim();
    var b = $('f-back').value.trim();
    var ok = !!(f && b);
    var atLimit = $('f-front').value.length >= MAX_LEN || $('f-back').value.length >= MAX_LEN;
    $('btn-save').disabled = !ok;
    $('form-hint').textContent = atLimit
      ? '已到 ' + MAX_LEN + ' 字上限，超出部分会被截断'
      : (ok ? '可以保存了' : '正反面都写完才能保存');
  }

  function onAddSubmit(e) {
    e.preventDefault();
    var front = $('f-front').value.trim().slice(0, MAX_LEN);
    var back = $('f-back').value.trim().slice(0, MAX_LEN);
    if (!front || !back) return;
    var tag = $('f-tag').value.trim().slice(0, 20) || DEFAULT_TAG;

    state.cards.unshift(newCard(front, back, tag));
    persist();

    $('add-form').reset();
    onAddInput();
    refreshTagSuggestions();
    $('f-front').focus();
    toast('已保存 · 明天它会回来找你');
    renderToday();
  }

  /* ========== 全部卡片 ========== */

  function renderTagChips() {
    var box = $('tag-chips');
    box.textContent = '';
    var tags = allTags();
    if (!tags.length) return;

    tags.forEach(function (t) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'chip' + (state.activeTags.indexOf(t) !== -1 ? ' is-on' : '');
      b.setAttribute('data-tag', t);
      b.textContent = t;
      box.appendChild(b);
    });
  }

  function buildEditor(card) {
    var wrap = document.createElement('div');
    wrap.className = 'row-editor';

    function makeField(labelText, value, rows, cls) {
      var label = document.createElement('label');
      label.className = 'field';
      var span = document.createElement('span');
      span.className = 'field-label';
      span.textContent = labelText;
      var ta = document.createElement('textarea');
      ta.rows = rows;
      ta.maxLength = MAX_LEN;
      ta.className = cls;
      ta.value = value;
      label.appendChild(span);
      label.appendChild(ta);
      return label;
    }

    wrap.appendChild(makeField('正面', card.front, 2, 'edit-front'));
    wrap.appendChild(makeField('背面', card.back, 3, 'edit-back'));

    var tagField = document.createElement('label');
    tagField.className = 'field';
    var tagSpan = document.createElement('span');
    tagSpan.className = 'field-label';
    tagSpan.textContent = '标签';
    var tagInput = document.createElement('input');
    tagInput.type = 'text';
    tagInput.maxLength = 20;
    tagInput.className = 'edit-tag';
    tagInput.value = card.tag;
    tagField.appendChild(tagSpan);
    tagField.appendChild(tagInput);
    wrap.appendChild(tagField);

    var actions = document.createElement('div');
    actions.className = 'editor-actions';
    var cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'btn btn-ghost';
    cancel.setAttribute('data-act', 'cancel');
    cancel.textContent = '取消';
    var save = document.createElement('button');
    save.type = 'button';
    save.className = 'btn btn-primary';
    save.setAttribute('data-act', 'save');
    save.textContent = '保存修改';
    actions.appendChild(cancel);
    actions.appendChild(save);
    wrap.appendChild(actions);

    return wrap;
  }

  function renderAll() {
    var box = $('card-list');
    box.textContent = '';
    renderTagChips();

    var kw = state.keyword.trim().toLowerCase();
    var list = state.cards.slice().sort(byDue).filter(function (c) {
      if (kw && c.front.toLowerCase().indexOf(kw) === -1 && c.back.toLowerCase().indexOf(kw) === -1) return false;
      if (state.activeTags.length && state.activeTags.indexOf(c.tag) === -1) return false;
      return true;
    });

    $('all-empty').hidden = state.cards.length !== 0;
    $('list-empty').hidden = !(state.cards.length !== 0 && list.length === 0);
    $('data-bar').hidden = state.cards.length === 0;

    list.forEach(function (c) {
      var li = document.createElement('li');
      li.className = 'row';
      li.setAttribute('data-id', c.id);

      var main = document.createElement('div');
      main.className = 'row-main';
      main.setAttribute('data-act', 'toggle');

      var front = document.createElement('p');
      front.className = 'row-front';
      front.textContent = c.front;

      var back = document.createElement('p');
      back.className = 'row-back';
      back.textContent = c.back;

      main.appendChild(front);
      main.appendChild(back);

      var meta = document.createElement('div');
      meta.className = 'row-meta';

      var tag = document.createElement('span');
      tag.className = 'tag';
      tag.textContent = c.tag || DEFAULT_TAG;

      var due = document.createElement('span');
      due.className = 'row-due';
      due.textContent = '下次 ' + shortDate(c.due);

      meta.appendChild(tag);
      meta.appendChild(due);

      var actions = document.createElement('div');
      actions.className = 'row-actions';

      var edit = document.createElement('button');
      edit.type = 'button';
      edit.className = 'link-btn';
      edit.setAttribute('data-act', 'edit');
      edit.textContent = '编辑';

      var del = document.createElement('button');
      del.type = 'button';
      del.className = 'link-btn';
      del.setAttribute('data-act', 'delete');
      del.textContent = '删除';

      actions.appendChild(edit);
      actions.appendChild(del);

      li.appendChild(main);
      li.appendChild(meta);
      li.appendChild(actions);

      if (state.editingId === c.id) li.appendChild(buildEditor(c));

      box.appendChild(li);
    });
  }

  function onListClick(e) {
    var row = e.target.closest ? e.target.closest('.row') : null;
    if (!row) return;
    var id = row.getAttribute('data-id');
    var actEl = e.target.closest('[data-act]');
    var act = actEl ? actEl.getAttribute('data-act') : null;

    if (act === 'toggle') {
      row.classList.toggle('is-open');
      return;
    }
    if (act === 'edit') {
      state.editingId = id;
      renderAll();
      return;
    }
    if (act === 'cancel') {
      state.editingId = null;
      renderAll();
      return;
    }
    if (act === 'delete') {
      if (!window.confirm('删除这张卡？删除后不能恢复。')) return;
      state.cards = state.cards.filter(function (c) { return c.id !== id; });
      state.editingId = null;
      persist();
      renderAll();
      renderToday();
      toast('已删除');
      return;
    }
    if (act === 'save') {
      var frontEl = row.querySelector('.edit-front');
      var backEl = row.querySelector('.edit-back');
      var tagEl = row.querySelector('.edit-tag');
      if (!frontEl || !backEl) return;
      var f = frontEl.value.trim().slice(0, MAX_LEN);
      var b = backEl.value.trim().slice(0, MAX_LEN);
      if (!f || !b) {
        toast('正面和背面都不能为空');
        return;
      }
      state.cards.forEach(function (c) {
        if (c.id === id) {
          c.front = f;
          c.back = b;
          c.tag = (tagEl && tagEl.value.trim().slice(0, 20)) || DEFAULT_TAG;
        }
      });
      state.editingId = null;
      persist();
      renderAll();
      renderToday();
      refreshTagSuggestions();
      toast('已保存修改');
    }
  }

  /* ========== 导入 ========== */

  function stripFence(text) {
    // 去掉 BOM 和 ```json ... ``` 这类代码围栏
    return text.trim().replace(/^\uFEFF/, '').replace(/^```[a-zA-Z]*\s*/, '').replace(/```\s*$/, '').trim();
  }

  /* 解析粘贴进来的文本，返回 { total, ok: [{front, back, tag}], bad: [{index, reason}] }
   * 单条非法只跳过这一条，不整批失败。 */
  function parseImport(text) {
    var raw = stripFence(text || '');
    if (!raw) return { total: 0, ok: [], bad: [{ index: 0, reason: '还没有粘贴内容' }] };

    var data;
    try {
      data = JSON.parse(raw);
    } catch (err) {
      // 文本里夹着别的字时，试着截取第一个 [ 到最后一个 ]
      var s = raw.indexOf('[');
      var e = raw.lastIndexOf(']');
      var inner = (s !== -1 && e > s) ? raw.slice(s, e + 1) : raw;
      try {
        data = JSON.parse(inner);
      } catch (err2) {
        // 最后的兜底：小模型偶尔会写坏一两个对象，把每个 {...} 单独抠出来解析，坏的跳过
        var objs = inner.match(/\{[^{}]*\}/g) || [];
        var got = [];
        objs.forEach(function (o) {
          try { got.push(JSON.parse(o)); } catch (e3) { /* 跳过坏的那条 */ }
        });
        if (!got.length) {
          return { total: 0, ok: [], bad: [{ index: 0, reason: '不是合法的 JSON：' + err.message }] };
        }
        data = got;
      }
    }

    var arr = Array.isArray(data) ? data : (data && Array.isArray(data.cards) ? data.cards : null);
    if (!arr) {
      return { total: 0, ok: [], bad: [{ index: 0, reason: '需要是数组，或 {"cards": [...]} 的形状' }] };
    }

    var ok = [];
    var bad = [];
    arr.forEach(function (item, i) {
      var n = i + 1;
      if (!item || typeof item !== 'object') {
        bad.push({ index: n, reason: '不是一个卡片对象' });
        return;
      }
      var f = typeof item.front === 'string' ? item.front.trim() : '';
      var b = typeof item.back === 'string' ? item.back.trim() : '';
      if (!f && !b) { bad.push({ index: n, reason: '缺正面和背面' }); return; }
      if (!f) { bad.push({ index: n, reason: '缺正面' }); return; }
      if (!b) { bad.push({ index: n, reason: '缺背面' }); return; }
      var t = typeof item.tag === 'string' && item.tag.trim() ? item.tag.trim().slice(0, 20) : DEFAULT_TAG;
      var rel = [];
      if (Array.isArray(item.related)) {
        item.related.forEach(function (w) {
          if (typeof w === 'string' && w.trim() && rel.length < 4) rel.push(w.trim().slice(0, 20));
        });
      }
      ok.push({
        front: f.slice(0, MAX_LEN),
        back: b.slice(0, MAX_LEN),
        tag: t,
        related: rel,
        source: typeof item.source === 'string' ? item.source.trim().slice(0, 60) : '',
        createdAt: isDateStr(item.createdAt) ? item.createdAt : '',
        due: isDateStr(item.due) ? item.due : '',
        interval: typeof item.interval === 'number' ? item.interval : null,
        reps: typeof item.reps === 'number' ? item.reps : null
      });
    });

    return { total: arr.length, ok: ok, bad: bad };
  }

  function renderImportReport(res, afterImport) {
    var box = $('import-report');
    box.textContent = '';
    box.hidden = false;

    var head = document.createElement('p');

    if (!res.total && res.bad.length) {
      head.textContent = res.bad[0].reason;
      box.appendChild(head);
      return;
    }

    if (afterImport) {
      head.className = 'report-ok';
      head.textContent = '已导入 ' + res.ok.length + ' 张卡片' + (res.bad.length ? '，跳过 ' + res.bad.length + ' 条问题数据' : '');
    } else {
      head.textContent = '将导入 ' + res.ok.length + ' 张，' + res.bad.length + ' 张有问题'
        + (res.bad.length ? '（有问题的会被跳过）' : '');
    }
    box.appendChild(head);

    if (res.bad.length) {
      var ul = document.createElement('ul');
      ul.className = 'report-bad';
      res.bad.forEach(function (b) {
        var li = document.createElement('li');
        li.textContent = '第 ' + b.index + ' 条：' + b.reason;
        ul.appendChild(li);
      });
      box.appendChild(ul);
    }
  }

  function onPreview() {
    var res = parseImport($('import-text').value);
    state.importResult = res;
    $('btn-import').disabled = res.ok.length === 0;
    renderImportReport(res, false);
  }

  /* 从本地 .json 文件读取内容，只填入输入框；仍由用户点「预览」检查后再导入 */
  function onImportFile(e) {
    var input = e.target;
    var file = input.files && input.files[0];
    input.value = '';                    // 允许再次选择同一个文件
    if (!file) return;

    if (file.size > MAX_FILE_BYTES) {
      toast('文件超过 5 MB，请拆分后再导入');
      return;
    }
    if (typeof FileReader === 'undefined') {
      toast('当前浏览器不支持读取本地文件');
      return;
    }

    var reader = new FileReader();
    reader.onload = function () {
      var text = String(reader.result || '').replace(/^\uFEFF/, '');
      $('import-text').value = text;
      state.importResult = null;
      $('btn-import').disabled = true;
      $('import-report').hidden = true;
      $('import-file-hint').textContent = '已读取 ' + file.name + '，点「预览」检查后再导入';
      toast('已读取 ' + file.name);
    };
    reader.onerror = function () {
      toast('读取文件失败，请换一个文件');
    };
    try {
      reader.readAsText(file, 'utf-8');
    } catch (err) {
      toast('读取文件失败，请换一个文件');
    }
  }

  function onImport() {
    var res = state.importResult || parseImport($('import-text').value);
    if (!res.ok.length) return;

    res.ok.forEach(function (item) {
      state.cards.unshift(newCard(item.front, item.back, item.tag, item));
    });
    persist();

    state.importResult = null;
    $('import-text').value = '';
    $('btn-import').disabled = true;
    $('import-file-hint').textContent = '也可以选一个 .json 文件，内容会填到上面的框里';
    renderImportReport(res, true);
    renderAll();
    renderToday();
    refreshTagSuggestions();
    toast('已导入 ' + res.ok.length + ' 张');
  }

  function copyPrompt() {
    var text = $('prompt-template').textContent;
    function fallback() {
      // file:// 下 navigator.clipboard 可能不可用，退回老办法
      var ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); toast('提示词已复制'); }
      catch (e) { toast('复制失败，请手动选中复制'); }
      document.body.removeChild(ta);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { toast('提示词已复制'); }, fallback);
    } else {
      fallback();
    }
  }

  /* ========== 导出 / 清空 ========== */

  function exportJson() {
    if (!state.cards.length) { toast('还没有卡片可导出'); return; }
    var data = JSON.stringify({ version: 2, cards: state.cards }, null, 2);
    var blob = new Blob([data], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = 'flashcards-' + todayStr() + '.json';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    toast('已导出 ' + state.cards.length + ' 张卡片');
  }

  function clearAll() {
    if (!state.cards.length) { toast('没有可清空的卡片'); return; }
    if (!window.confirm('清空全部 ' + state.cards.length + ' 张卡片？\n清空前会自动导出一份备份到下载文件夹。')) return;
    exportJson();                       // 兜底：先导出再清
    state.cards = [];
    state.activeTags = [];
    state.editingId = null;
    persist();
    renderAll();
    renderToday();
    refreshTagSuggestions();
    toast('已清空，备份已导出');
  }

  /* ========== 提示 ========== */

  var toastTimer = null;

  function toast(msg) {
    var t = $('toast');
    t.textContent = msg;
    t.classList.add('is-on');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove('is-on'); }, 1500);
  }

  /* ========== 事件绑定 ========== */

  function bind() {
    // 所有带 data-view 的按钮（导航、空态入口、退出复习）
    document.addEventListener('click', function (e) {
      var nav = e.target.closest ? e.target.closest('[data-view]') : null;
      if (!nav) return;
      var v = nav.getAttribute('data-view');
      if (v === 'start') startReview(false);
      else if (v === 'review') startReview(false);
      else showView(v);
    });

    // 录卡表单
    $('f-front').addEventListener('input', onAddInput);
    $('f-back').addEventListener('input', onAddInput);
    $('add-form').addEventListener('submit', onAddSubmit);

    // 复习翻面
    $('flash').addEventListener('click', reveal);
    $('flash').addEventListener('keydown', function (e) {
      if (e.key === ' ' || e.key === 'Enter') {
        e.preventDefault();
        reveal();
      }
    });

    // 打分
    $('grade').addEventListener('click', function (e) {
      var btn = e.target.closest ? e.target.closest('[data-grade]') : null;
      if (!btn) return;
      grade(btn.getAttribute('data-grade'));
    });

    // 借未来的卡
    $('btn-borrow').addEventListener('click', function () { startReview(true); });

    // 搜索与标签筛选
    $('search').addEventListener('input', function (e) {
      state.keyword = e.target.value;
      renderAll();
    });

    $('tag-chips').addEventListener('click', function (e) {
      var chip = e.target.closest ? e.target.closest('[data-tag]') : null;
      if (!chip) return;
      var t = chip.getAttribute('data-tag');
      var i = state.activeTags.indexOf(t);
      if (i === -1) state.activeTags.push(t);
      else state.activeTags.splice(i, 1);
      renderAll();
    });

    // 列表操作
    $('card-list').addEventListener('click', onListClick);

    // 导入面板
    $('btn-open-import').addEventListener('click', function () {
      var box = $('importer');
      box.hidden = !box.hidden;
      if (!box.hidden) $('import-text').focus();
    });

    $('btn-close-import').addEventListener('click', function () {
      $('importer').hidden = true;
    });

    $('btn-copy-prompt').addEventListener('click', copyPrompt);
    $('btn-preview').addEventListener('click', onPreview);
    $('btn-import').addEventListener('click', onImport);

    // 从本地文件读取 JSON（读入输入框后仍需预览 + 确认）
    $('btn-import-file').addEventListener('click', function () {
      $('import-file').click();
    });
    $('import-file').addEventListener('change', onImportFile);

    // 预览后如果又改了粘贴内容，旧预览结果作废，必须重新预览
    $('import-text').addEventListener('input', function () {
      state.importResult = null;
      $('btn-import').disabled = true;
      $('import-report').hidden = true;
      $('import-file-hint').textContent = '也可以选一个 .json 文件，内容会填到上面的框里';
    });

    // 导出 / 清空
    $('btn-export').addEventListener('click', exportJson);
    $('btn-clear').addEventListener('click', clearAll);

    // 关联词 / 同主题卡片：点了跳到「全部卡片」并搜索它
    document.addEventListener('click', function (e) {
      var s = e.target.closest ? e.target.closest('[data-search]') : null;
      if (!s) return;
      var kw = s.getAttribute('data-search');
      state.keyword = kw;
      state.activeTags = [];             // 清掉标签筛选，确保跳过去能搜到目标卡
      $('search').value = kw;
      showView('all');
    });

    // 复习快捷键：空格翻面，1 忘了，2 记得，Esc 退出
    document.addEventListener('keydown', function (e) {
      if (state.view !== 'review') return;
      if (e.key === 'Escape') { showView('today'); return; }
      var onButton = e.target && e.target.tagName === 'BUTTON';
      if (e.key === ' ' || e.key === 'Spacebar') {
        if (onButton) return;              // 让空格留给按钮自己的点击
        e.preventDefault();
        reveal();
        return;
      }
      if (e.key === '1') grade('again');
      if (e.key === '2') grade('good');
    });
  }

  /* ========== 启动 ========== */

  function init() {
    canStore = storageAvailable();
    if (!canStore) $('storage-warn').hidden = false;
    state.cards = canStore ? loadCards() : [];
    state.cards.sort(byDue);
    bind();
    refreshTagSuggestions();
    showView('today');
  }

  init();
})();