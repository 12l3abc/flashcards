/* 复习卡 · 主逻辑
 * 数据只存在本机 localStorage，不做任何网络请求。
 * 存储结构见 PRD.md 第 4 节：{ version: 1, cards: [...] }
 */
(function () {
  'use strict';

  var STORAGE_KEY = 'flashcards.v1';
  var LADDER = [1, 2, 4, 7, 15, 30];   // 「记得」的间隔阶梯（天）
  var BATCH = 5;                        // 每轮最多复习几张
  var MAX_LEN = 500;                    // 正反面最大字数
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
    editingId: null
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

  function loadCards() {
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return [];
      var data = JSON.parse(raw);
      var list = data && Array.isArray(data.cards) ? data.cards : [];
      // 过滤掉明显损坏的条目，避免一条坏数据带崩整个列表
      return list.filter(function (c) {
        return c && typeof c.front === 'string' && typeof c.back === 'string';
      });
    } catch (e) {
      return [];
    }
  }

  function persist() {
    if (!canStore) return;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ version: 1, cards: state.cards }));
    } catch (e) {
      canStore = false;
      $('storage-warn').hidden = false;
    }
  }

  /* ========== 卡片模型 ========== */

  function makeId() {
    return 'c_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
  }

  function newCard(front, back, tag) {
    return {
      id: makeId(),
      front: front,
      back: back,
      tag: tag || DEFAULT_TAG,
      createdAt: todayStr(),
      due: todayStr(),
      interval: 1,
      reps: 0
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
      $('round-summary').textContent = '记得 ' + state.roundGood + ' 张，忘了 ' + state.roundAgain + ' 张';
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
    $('btn-save').disabled = !ok;
    $('form-hint').textContent = ok ? '可以保存了' : '正反面都写完才能保存';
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