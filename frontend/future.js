/* Garuda, new look (preview). Loaded only by future.html. It only adds to what the app has already
   drawn: forces the dark theme here (the saved choice for the normal page is left alone), puts the PG
   logo in the top bar, draws a client radar, the health score and priority list, and a Tools menu. */
(function(){
  var html = document.documentElement;
  html.classList.add('fx');
  var LOGO = 'pg-logo.png';

  function dark(){ if(html.getAttribute('data-theme') !== 'dark') html.setAttribute('data-theme','dark'); }

  function el(tag, cls){ var n = document.createElement(tag); if(cls) n.className = cls; return n; }

  function logo(){
    var mark = document.querySelector('.rail .rail-mark');
    if(mark && !mark.querySelector('img')){ var i = el('img'); i.src = LOGO; i.alt = 'Per4mance Guru'; mark.textContent = ''; mark.appendChild(i); }
  }

  function clients(){
    return Array.prototype.map.call(document.querySelectorAll('.roster .rrow[data-client]'), function(r){
      var s = r.classList.contains('bad') ? 'bad' : r.classList.contains('warn') ? 'warn' : r.classList.contains('good') ? 'good' : 'none';
      return { id: r.getAttribute('data-client'), name: r.getAttribute('title') || r.getAttribute('data-client'), s: s };
    });
  }

  function radar(){
    var brief = document.querySelector('.main-wall .brief');
    if(!brief) return;
    var list = clients();
    if(!list.length) return;
    var key = list.map(function(c){ return c.id + c.s; }).join('|');
    var old = brief.querySelector('.fx-radar');
    if(old && old.getAttribute('data-key') === key) return;
    if(old) old.remove();

    var box = el('div','fx-radar'); box.setAttribute('data-key', key);
    var scope = el('div','fx-scope'); scope.appendChild(el('div','fx-sweep'));
    var core = el('div','fx-core'); var img = el('img'); img.src = LOGO; img.alt = ''; core.appendChild(img); scope.appendChild(core);
    var read = el('div','fx-read'); read.setAttribute('aria-live','polite');
    var n = { bad:0, warn:0, good:0, none:0 }; list.forEach(function(c){ n[c.s]++; });
    var idle = 'Closer to the centre means more urgent. ' + n.bad + ' red, ' + n.warn + ' amber, ' + n.good + ' on track.';
    read.textContent = idle;

    var WORD = { bad:'needs attention', warn:'watch', good:'on track', none:'no status' };
    var RING = { bad:74, warn:104, good:134, none:134 };
    var seen = { bad:0, warn:0, good:0, none:0 };
    var turn = { bad:-40, warn:20, good:65, none:85 };
    list.forEach(function(c){
      var k = c.s === 'none' ? 'good' : c.s;
      var total = k === 'good' ? n.good + n.none : n[k];
      var a = (turn[k] + 360 * seen[k]++ / Math.max(total,1)) * Math.PI / 180;
      var b = el('button','fx-blip ' + c.s);
      b.type = 'button';
      b.style.left = (149 + RING[c.s] * Math.cos(a)) + 'px';
      b.style.top = (149 + RING[c.s] * Math.sin(a)) + 'px';
      b.setAttribute('aria-label', c.name + ', ' + WORD[c.s]);
      function show(){ read.textContent = ''; var s = el('b'); s.textContent = c.name; read.appendChild(s); read.appendChild(document.createTextNode(' ' + WORD[c.s])); }
      function hide(){ read.textContent = idle; }
      b.addEventListener('mouseenter', show); b.addEventListener('focus', show);
      b.addEventListener('mouseleave', hide); b.addEventListener('blur', hide);
      b.addEventListener('click', function(){ location.hash = '#c/' + c.id; });
      scope.appendChild(b);
    });
    box.appendChild(scope); box.appendChild(read);
    brief.appendChild(box);
    brief.classList.add('has-radar');
  }

  /* ---- Health score and priority list ------------------------------------------------------
     Score out of 100 from the last 7 full days: target (40), trend (15), budget pace (15) and
     open problems (30). Parts that do not apply (no target, no budget) are left out and the rest
     are scaled up. A serious problem can never score above 49, a warning never above 74. */
  var showAll = false;
  function clamp(v){ return Math.max(0, Math.min(1, v)); }
  function hourIn(tz){ try{ return +new Date().toLocaleString('en-US',{timeZone:tz,hour:'2-digit',hour12:false}) % 24; }catch(e){ return 12; } }
  var PF = { meta:'Meta', google:'Google', shopify:'Shopify', ga4:'GA4' };
  function why(err){
    err = String(err || '');
    if(/403|permission/i.test(err)) return 'access is missing, ask the client to give it again';
    if(/no token/i.test(err)) return 'no token added yet';
    return err.slice(0,90) || 'last update failed';
  }

  function judge(x, L){
    var c = x.c, today = L.todayFor(c), acts = [], parts = [];
    var failed = Object.keys(x.sync || {}).filter(function(k){ var v = x.sync[k]; return v && typeof v === 'object' && v.ok === false && v.mode === 'error'; });
    failed.forEach(function(k){ acts.push({ o:0, sev:'bad', text:(PF[k] || k) + ' numbers are not updating: ' + why(x.sync[k].error) + '.' }); });

    var tz = L.clientTz(c);
    var flags = (x.flags || []).filter(function(f){
      if(f.type === 'sync' || f.type === 'kpi' || f.type === 'kpi-miss' || f.type === 'overpacing' || f.type === 'underpacing') return false;
      /* "No spend today" is not true while the account's own day has only just begun. */
      if(f.type === 'no-spend' && (failed.length || x.todayA.spend > 0 || (tz !== 'Asia/Kolkata' && hourIn(tz) < 10))) return false;
      return true;
    });
    if(c.noAdvice){
      flags.filter(function(f){ return f.type === 'sitewatch'; }).forEach(function(f){ acts.push({ o:1, sev:'bad', text:f.text }); });
      return { x:x, state:'numbers', acts:acts, parts:[], score:null };
    }
    var ORDER = { sitewatch:1, 'no-spend':2, 'checkout-stuck':3, 'tracking-drop':6, 'orders-drop':7, 'leads-drop':7, 'low-stock':9, fatigue:11, 'learning-limited':12 };
    flags.forEach(function(f){
      if(f.sev === 'info' && f.type !== 'fatigue') return;
      acts.push({ o: ORDER[f.type] || (f.sev === 'bad' ? 5 : 12), sev:f.sev, text:(f.meta ? f.meta + ': ' : '') + f.text });
    });

    if(!x.hasData) return { x:x, state:'nodata', acts:acts, parts:[], score:null };
    var cur = L.agg(L.rowsIn(x.rows, today, { days:7, offset:1 }));
    var prv = L.agg(L.rowsIn(x.rows, today, { days:7, offset:8 }));
    if(!(cur.spend > 0)) return { x:x, state:'idle', acts:acts, parts:[], score:null, spend:0 };

    var k = L.kpiOf(c, cur), p = L.kpiOf(c, prv), t = L.kpiTarget(c), label = L.kpiLabel(c), ecom = c.type === 'ecom';
    var kTxt = isFinite(k) ? L.kpiFmt(c, k) : 'no result';
    var eff = null;
    if(t){
      eff = ecom ? k / t : (isFinite(k) && k > 0 ? t / k : 0);
      parts.push({ name:'Target', got:40 * clamp((eff - .5) / .5), max:40, note: label + ' ' + kTxt + ', target ' + L.kpiFmt(c, t) });
      if(eff < .95) acts.push({ o:4, sev: eff < .85 ? 'bad' : 'warn', text: label + ' ' + kTxt + ' against a ' + L.kpiFmt(c, t) + ' target in the last 7 days. Check creatives and where the budget is going.' });
    } else {
      acts.push({ o:13, sev:'info', text:'No target set. Add one in Monthly targets so this client can be judged.' });
    }
    if(isFinite(k) && isFinite(p) && k > 0 && p > 0){
      var d = L.kpiDelta(c, k, p);
      parts.push({ name:'Trend', got:15 * clamp((d + 30) / 25), max:15, note: label + ' ' + (Math.abs(d) < 1 ? 'same as' : Math.round(Math.abs(d)) + '% ' + (d > 0 ? 'better than' : 'worse than')) + ' the week before' });
      if(d <= -20) acts.push({ o:10, sev:'warn', text: label + ' is ' + Math.round(-d) + '% worse than the week before.' });
    }
    var dom = +today.slice(8), dim = new Date(+today.slice(0,4), +today.slice(5,7), 0).getDate();
    if(c.budget && dom > 3){
      var r = (x.mtd.spend - x.todayA.spend) / (c.budget * (dom - 1) / dim);
      parts.push({ name:'Budget pace', got:15 * clamp((.4 - Math.abs(r - 1)) / .3), max:15, note:'Spend is ' + Math.round(r * 100) + '% of plan this month' });
      if(r < .8) acts.push({ o:8, sev:'warn', text:'Spend is only ' + Math.round(r * 100) + '% of plan this month. Add budget or tell the client why.' });
      if(r > 1.2) acts.push({ o:8, sev:'warn', text:'Spend is ' + Math.round(r * 100) + '% of plan this month. Confirm the client is fine with it.' });
    }
    var probs = flags.filter(function(f){ return f.sev === 'bad' || f.sev === 'warn'; });
    var nb = probs.filter(function(f){ return f.sev === 'bad'; }).length + failed.length, nw = probs.length - probs.filter(function(f){ return f.sev === 'bad'; }).length;
    parts.push({ name:'Open problems', got:Math.max(0, 30 - 15 * nb - 6 * nw), max:30, note: nb + nw ? nb + ' serious, ' + nw + ' to watch' : 'None open' });

    var got = 0, max = 0; parts.forEach(function(q){ got += q.got; max += q.max; });
    var score = Math.round(100 * got / max);
    if(nb || (eff !== null && eff < .85)) score = Math.min(score, 49);
    else if(nw || (eff !== null && eff < .95)) score = Math.min(score, 74);
    return { x:x, state:'scored', acts:acts, parts:parts, score:score, spend:cur.spend };
  }

  function band(s){ return s === null ? 'none' : s < 50 ? 'bad' : s < 75 ? 'warn' : 'good'; }
  function text(tag, cls, t){ var n = el(tag, cls); n.textContent = t; return n; }
  function dial(j){ var d = el('span','fx-dial ' + band(j.score)); d.style.setProperty('--p', (j.score || 0) + '%'); d.appendChild(text('b','', j.score === null ? '?' : String(j.score))); return d; }
  function sortActs(a){ return a.slice().sort(function(p, q){ return p.o - q.o; }); }

  function judged(){
    var h = window.__desk; if(!h || !h.lib) return null;
    var L = h.lib(); if(L.SHARE) return null;
    var S = h.S, list = [];
    Object.keys(S || {}).forEach(function(id){ try{ list.push(judge(S[id], L)); }catch(e){ console.warn('score', id, e.message); } });
    return { L:L, list:list };
  }

  function todo(){
    var brief = document.querySelector('.main-wall .brief'); if(!brief) return;
    var all = judged(); if(!all) return;
    var L = all.L, name = function(j){ return j.x.c.name.replace(' (sample)',''); };
    var need = all.list.filter(function(j){ return j.acts.length && (j.score === null || j.score < 75); })
      .sort(function(a, b){ return (a.score === null ? -1 : a.score) - (b.score === null ? -1 : b.score) || sortActs(a.acts)[0].o - sortActs(b.acts)[0].o || (b.spend || 0) - (a.spend || 0); });
    var good = all.list.filter(function(j){ return j.score !== null && j.score >= 75; }).length;
    var idle = all.list.filter(function(j){ return j.state === 'idle' && !j.acts.length; });
    var key = showAll + '|' + need.map(function(j){ return j.x.c.id + j.score + sortActs(j.acts)[0].text + j.acts.length; }).join('|') + '|' + good + idle.length;
    var old = document.querySelector('.main-wall .fx-todo');
    if(old && old.getAttribute('data-key') === key) return;
    if(old) old.remove();

    var sec = el('section','fx-todo'); sec.setAttribute('data-key', key);
    var head = el('div','fx-todo-head');
    head.appendChild(text('h2','', 'Do these first'));
    head.appendChild(text('p','', 'Weakest client on top. Health score is out of 100, from the last 7 full days.'));
    sec.appendChild(head);
    if(!need.length) sec.appendChild(text('p','fx-todo-empty','Nothing is waiting. Every scored client is at 75 or above.'));
    need.slice(0, showAll ? need.length : 8).forEach(function(j){
      var c = j.x.c, acts = sortActs(j.acts);
      var row = el('button','fx-row ' + band(j.score)); row.type = 'button';
      row.title = j.parts.map(function(q){ return q.name + ' ' + Math.round(q.got) + '/' + q.max + ': ' + q.note; }).join('\n');
      row.appendChild(dial(j));
      var who = el('span','fx-who'); who.appendChild(text('b','', name(j))); who.appendChild(text('i','', L.typeLabel(c) + (c.am ? ', ' + c.am : ''))); row.appendChild(who);
      var what = el('span','fx-what'); what.appendChild(text('span','', acts[0].text)); if(acts.length > 1) what.appendChild(text('i','', acts.length - 1 + ' more to do')); row.appendChild(what);
      var sp = el('span','fx-spend'); sp.appendChild(text('b','', j.spend ? L.fmtMoney(j.spend, c) : '-')); sp.appendChild(text('i','', '7 day spend')); row.appendChild(sp);
      row.addEventListener('click', function(){ location.hash = '#c/' + c.id; });
      sec.appendChild(row);
    });
    if(need.length > 8){
      var more = text('button','fx-more', showAll ? 'Show only the top 8' : 'Show all ' + need.length); more.type = 'button';
      more.addEventListener('click', function(){ showAll = !showAll; queue(); }); sec.appendChild(more);
    }
    var foot = good + (good === 1 ? ' client is' : ' clients are') + ' healthy (75 or above).';
    if(idle.length) foot += ' No spend in the last 7 days: ' + idle.map(name).join(', ') + '.';
    sec.appendChild(text('p','fx-todo-foot', foot));
    brief.insertAdjacentElement('afterend', sec);
  }

  function scoreCard(){
    var head = document.querySelector('.main-client .page-head'); if(!head) return;
    var h = window.__desk; if(!h || !h.lib) return;
    var L = h.lib(); if(L.SHARE) return;
    var x = h.S[h.state.clientId]; if(!x) return;
    var j; try{ j = judge(x, L); }catch(e){ console.warn('score', e.message); return; }
    var acts = sortActs(j.acts);
    var key = x.c.id + j.score + j.state + acts.map(function(a){ return a.text; }).join('|') + j.parts.map(function(q){ return q.note; }).join('|');
    var old = document.querySelector('.main-client .fx-health');
    if(old && old.getAttribute('data-key') === key) return;
    if(old) old.remove();
    if(j.state === 'numbers' && !acts.length) return;

    var card = el('div','fx-health'); card.setAttribute('data-key', key);
    var top = el('div','fx-health-score'); top.appendChild(dial(j));
    top.appendChild(text('b','', j.score !== null ? 'Health score' : j.state === 'idle' ? 'No spend in 7 days' : j.state === 'nodata' ? 'No data yet' : 'Numbers only'));
    card.appendChild(top);
    var parts = el('div','fx-parts');
    j.parts.forEach(function(q){
      var p = el('div','fx-part'); p.appendChild(text('b','', q.name)); p.appendChild(text('span','fx-pts', Math.round(q.got) + ' / ' + q.max));
      var bar = el('i','fx-bar ' + band(Math.round(100 * q.got / q.max))); var fill = el('u'); fill.style.width = (100 * q.got / q.max) + '%'; bar.appendChild(fill); p.appendChild(bar);
      p.appendChild(text('em','', q.note)); parts.appendChild(p);
    });
    card.appendChild(parts);
    var list = el('ol','fx-acts');
    acts.slice(0,5).forEach(function(a){ list.appendChild(text('li', a.sev, a.text)); });
    if(!acts.length) list.appendChild(text('li','good','Nothing open.'));
    card.appendChild(list);
    head.insertAdjacentElement('afterend', card);
  }

  /* ---- Tools menu: every agency tool, one click from Garuda ---------------------------------- */
  var TOOLS = [['health.html','Health Check','Are the numbers right and updating'],['social.html','PG Social','Instagram, Facebook and YouTube'],
    ['scout.html','PG Scout','Competitor ads'],['tasks.html','Hokipo tasks','Daily Meta optimisation'],['creator-admin.html','Creators','Creator portal']];
  function tools(){
    var rail = document.querySelector('.rail'); if(!rail || rail.querySelector('.fx-tools')) return;
    var h = window.__desk; if(h && h.lib && h.lib().SHARE) return;
    var box = el('div','fx-tools');
    var btn = text('button','btn btn-ghost btn-small','Tools'); btn.type = 'button'; btn.setAttribute('aria-expanded','false');
    var menu = el('div','fx-menu'); menu.hidden = true;
    TOOLS.forEach(function(t){ var a = el('a'); a.href = t[0]; a.target = '_blank'; a.rel = 'noopener'; a.appendChild(text('b','',t[1])); a.appendChild(text('i','',t[2])); menu.appendChild(a); });
    function set(open){ menu.hidden = !open; btn.setAttribute('aria-expanded', String(open)); }
    btn.addEventListener('click', function(e){ e.stopPropagation(); set(menu.hidden); });
    document.addEventListener('click', function(e){ if(!box.contains(e.target)) set(false); });
    document.addEventListener('keydown', function(e){ if(e.key === 'Escape') set(false); });
    box.appendChild(btn); box.appendChild(menu);
    rail.insertBefore(box, rail.querySelector('.rail-user'));
  }

  var queued = false;
  function paint(){ queued = false; dark(); logo(); tools(); radar(); todo(); scoreCard(); }
  function queue(){ if(!queued){ queued = true; setTimeout(paint, 30); } }
  dark();
  new MutationObserver(queue).observe(html, { childList:true, subtree:true, attributes:true, attributeFilter:['data-theme'] });
  queue();
})();
