/* Garuda, new look (preview). Loaded only by future.html. It only adds to what the app has already
   drawn: forces the dark theme here (the saved choice for the normal page is left alone), puts the PG
   logo in the top bar, draws a client radar, the health score and priority list, the month end forecast, the change log and a Tools menu. */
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

  /* ---- Month end forecast (maths in forecast.js) ------------------------------------------- */
  var fcAll = false;
  var MONTHS = ['January','February','March','April','May','June','July','August','September','October','November','December'];
  function num(n){ return Math.round(n).toLocaleString('en-IN'); }
  function show(L, c, v, money){ return money ? L.fmtMoney(v, c) : num(v); }
  function kpiTxt(L, c, v){ return v === null || !isFinite(v) ? '-' : L.kpiFmt(c, v); }
  function monthName(f){ return MONTHS[+f.month.slice(5,7) - 1]; }
  function daysLeft(f){ return f.left === 1 ? 'today is the last day' : f.left + ' days left, today included'; }
  function forecastOf(x, L){
    if(!window.__forecast || !x.hasData) return null;
    var f = window.__forecast(x.c, x.rows, L.todayFor(x.c));
    if(!f.spend.soFar && f.stopped) return null;
    f.broken = Object.keys(x.sync || {}).some(function(k){ var v = x.sync[k]; return v && typeof v === 'object' && v.ok === false && v.mode === 'error'; });
    return f;
  }

  function verdicts(L, c, f){
    var out = [], sp = f.spend, r = f.result, k = f.kpi;
    var money = function(v){ return L.fmtMoney(v, c); };
    if(f.broken) return [['warn','Some numbers are not updating, so this forecast can be wrong. Fix the connection first.']];
    if(f.stopped) out.push(['warn','Nothing spent in the last 7 full days, so the month is shown as it stands.']);
    if(sp.goal){
      var pc = Math.round(100 * sp.end / sp.goal);
      var tail = sp.done >= sp.goal ? ' The budget is already used up.' : f.stopped ? '' : ' Spend ' + money(sp.need) + ' a day to land on budget, the last 7 days averaged ' + money(sp.rate) + '.';
      out.push([f.tone.spend, 'Spend is heading to ' + pc + '% of the ' + money(sp.goal) + ' budget.' + (f.tone.spend === 'good' ? '' : tail)]);
    } else out.push(['info','No budget set, so spend cannot be judged.']);
    if(r.goal){
      var gp = Math.round(100 * r.end / r.goal), what = r.label.toLowerCase();
      out.push([f.tone.result, r.label + ' heading to ' + gp + '% of the target.' + (f.tone.result === 'good' || r.done >= r.goal ? '' : ' Reaching it needs ' + show(L, c, r.need, r.money) + ' of ' + what + ' a day, the last 7 days averaged ' + show(L, c, r.rate, r.money) + '.')]);
    }
    if(k.goal && f.tone.kpi) out.push([f.tone.kpi, f.kpiLabel + ' is heading to ' + kpiTxt(L, c, k.end) + ' against a ' + L.kpiFmt(c, k.goal) + ' target.']);
    if(!f.filled) out.push(['info', monthName(f) + ' targets are not filled in Monthly targets yet.']);
    return out;
  }

  function forecastCard(){
    var head = document.querySelector('.main-client .page-head'); if(!head) return;
    var h = window.__desk; if(!h || !h.lib) return;
    var L = h.lib(); if(L.SHARE) return;
    var x = h.S[h.state.clientId]; if(!x) return;
    var f; try{ f = forecastOf(x, L); }catch(e){ console.warn('forecast', e.message); return; }
    var old = document.querySelector('.main-client .fx-fc');
    if(!f){ if(old) old.remove(); return; }
    var c = x.c, sp = f.spend, r = f.result, k = f.kpi;
    var lines = c.noAdvice ? [] : verdicts(L, c, f);
    var after = document.querySelector('.main-client .fx-health') || head;
    var key = [c.id, f.month, f.dom, Math.round(sp.end), Math.round(r.end), sp.goal, r.goal, k.goal, f.broken, lines.length].join('|');
    if(old && old.getAttribute('data-key') === key && old.previousElementSibling === after){ sameNumbers(L, c, f); return; }
    if(old) old.remove();

    var card = el('div','fx-fc'); card.setAttribute('data-key', key);
    var top = el('div','fx-todo-head');
    top.appendChild(text('h2','', monthName(f) + ' forecast'));
    top.appendChild(text('p','', 'At the speed of the last 7 full days. ' + daysLeft(f).replace(/^t/,'T') + '.'));
    card.appendChild(top);
    var wrap = el('div','fx-fc-scroll'), table = el('table');
    function tr(cells, tag){ var row = el('tr'); cells.forEach(function(v, i){ var cell = el(i === 0 ? 'th' : tag || 'td'); if(Array.isArray(v)){ cell.textContent = v[0]; cell.className = v[1] || ''; } else cell.textContent = v; row.appendChild(cell); }); table.appendChild(row); }
    tr(['', 'So far', 'Month end', 'Target'], 'th');
    tr(['Spend', show(L, c, sp.soFar, true), [show(L, c, sp.end, true), c.noAdvice ? '' : f.tone.spend], sp.goal ? show(L, c, sp.goal, true) : '-']);
    tr([r.label, show(L, c, r.soFar, r.money), [show(L, c, r.end, r.money), c.noAdvice ? '' : f.tone.result], r.goal ? show(L, c, r.goal, r.money) : '-']);
    tr([f.kpiLabel, kpiTxt(L, c, k.soFar), [kpiTxt(L, c, k.end), c.noAdvice ? '' : f.tone.kpi], k.goal ? L.kpiFmt(c, k.goal) : '-']);
    wrap.appendChild(table); card.appendChild(wrap);
    if(lines.length){ var ul = el('ul','fx-acts'); lines.forEach(function(a){ ul.appendChild(text('li', a[0] || 'info', a[1])); }); card.appendChild(ul); }
    after.insertAdjacentElement('afterend', card);
    sameNumbers(L, c, f);
  }

  /* The app's own panel projects in a simpler way. On the preview it shows the same forecast, so one
     page never carries two different month end figures. */
  function sameNumbers(L, c, f){
    Array.prototype.forEach.call(document.querySelectorAll('.main-client .pacelist .k'), function(k){
      var v = k.nextElementSibling; if(!v) return;
      var t = k.textContent, val = null;
      if(t === 'Projected month end') val = L.fmtMoney(f.spend.end, c);
      else if(t === 'Sales so far \u00b7 projected' && f.result.label === 'Net sales') val = L.fmtMoney(f.result.soFar, c) + ' \u00b7 ' + L.fmtMoney(f.result.end, c);
      else if(t === 'Leads target \u00b7 so far \u00b7 projected' && f.result.label === 'Leads') val = num(f.result.goal) + ' \u00b7 ' + num(f.result.soFar) + ' \u00b7 ' + num(f.result.end);
      if(val !== null && v.textContent !== val) v.textContent = val;
    });
  }

  function forecastList(){
    var brief = document.querySelector('.main-wall .brief'); if(!brief) return;
    var h = window.__desk; if(!h || !h.lib) return;
    var L = h.lib(); if(L.SHARE) return;
    var S = h.S, list = [];
    Object.keys(S || {}).forEach(function(id){ try{ var f = forecastOf(S[id], L); if(f) list.push({ x:S[id], f:f, tone: S[id].c.noAdvice || f.broken ? 'none' : f.overall }); }catch(e){ console.warn('forecast', id, e.message); } });
    var old = document.querySelector('.main-wall .fx-fcl');
    if(!list.length){ if(old) old.remove(); return; }
    var rank = { bad:0, warn:1, none:2, good:3 };
    list.sort(function(a, b){ return rank[a.tone] - rank[b.tone] || (b.x.c.budget || 0) - (a.x.c.budget || 0) || b.f.spend.end - a.f.spend.end; });
    var after = document.querySelector('.main-wall .fx-todo') || brief;
    var key = fcAll + '|' + list.map(function(j){ return j.x.c.id + j.tone + Math.round(j.f.spend.end) + ',' + Math.round(j.f.result.end) + ',' + j.f.filled; }).join('|');
    if(old && old.getAttribute('data-key') === key && old.previousElementSibling === after) return;
    if(old) old.remove();

    var f0 = list[0].f;
    var sec = el('section','fx-todo fx-fcl'); sec.setAttribute('data-key', key);
    var head = el('div','fx-todo-head');
    head.appendChild(text('h2','', monthName(f0) + ' forecast'));
    head.appendChild(text('p','', 'Where each client lands at the speed of the last 7 full days. Off track on top.'));
    sec.appendChild(head);
    list.slice(0, fcAll ? list.length : 8).forEach(function(j){
      var c = j.x.c, f = j.f, sp = f.spend, r = f.result;
      var row = el('button','fx-frow ' + j.tone); row.type = 'button';
      var who = el('span','fx-who'); who.appendChild(text('b','', c.name.replace(' (sample)',''))); who.appendChild(text('i','', f.broken ? 'numbers not updating' : L.typeLabel(c) + (c.am ? ', ' + c.am : ''))); row.appendChild(who);
      function col(label, value, note, tone){ var s = el('span','fx-col ' + (c.noAdvice || f.broken ? '' : tone || '')); s.appendChild(text('i','', label)); s.appendChild(text('b','', value)); s.appendChild(text('em','', note)); row.appendChild(s); }
      col('Spend', show(L, c, sp.end, true), sp.goal ? Math.round(100 * sp.end / sp.goal) + '% of budget' : 'no budget set', f.tone.spend);
      col(r.label, show(L, c, r.end, r.money), r.goal ? Math.round(100 * r.end / r.goal) + '% of target' : 'no target set', f.tone.result);
      col(f.kpiLabel, kpiTxt(L, c, f.kpi.end), f.kpi.goal ? 'target ' + L.kpiFmt(c, f.kpi.goal) : 'no target set', f.tone.kpi);
      row.addEventListener('click', function(){ location.hash = '#c/' + c.id; });
      sec.appendChild(row);
    });
    if(list.length > 8){
      var more = text('button','fx-more', fcAll ? 'Show fewer' : 'Show all ' + list.length); more.type = 'button';
      more.addEventListener('click', function(){ fcAll = !fcAll; queue(); });
      sec.appendChild(more);
    }
    var empty = list.filter(function(j){ return !j.f.filled; }).length;
    var foot = daysLeft(f0).replace(/^t/,'T') + '.' + (empty ? ' ' + monthName(f0) + ' targets are not filled for ' + empty + (empty === 1 ? ' client.' : ' clients.') : '');
    sec.appendChild(text('p','fx-todo-foot', foot));
    after.insertAdjacentElement('afterend', sec);
  }

  /* ---- Change log: what was changed in the ad accounts, marked on the daily graphs (read only) --- */
  var CH = {}, chKind = 'all', chDay = '', chAll = false, chClient = '';
  var MARK = { budget:'#FF8A4C', off:'#FF4D5E', on:'#2FE0A0', new:'#4DA3FF', bid:'#C49BFF', audience:'#C49BFF' };
  var RANK = ['off','budget','on','new','bid','audience'];
  var TABS = [['all','All'],['budget','Budget'],['status','Paused or turned on'],['new','New'],['other','Other edits']];
  var MON = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  function dayName(d){ return +d.slice(8) + ' ' + MON[+d.slice(5,7) - 1]; }

  function loadChanges(L, id){
    var have = CH[id];
    if(have && (have.status === 'loading' || Date.now() - have.at < 30 * 60 * 1000)) return have;
    var st = CH[id] = { status:'loading', at:Date.now() };
    var test = window.__GARUDA_CHANGES_TEST;
    var run = test ? Promise.resolve().then(function(){ return test(id); }) : Promise.resolve(L.idToken()).then(function(tok){
      if(!tok || !L.apiBase) throw new Error('sign in');
      return fetch(L.apiBase + '/changes?client=' + encodeURIComponent(id), { headers:{ Authorization:'Bearer ' + tok } }).then(function(r){ if(!r.ok) throw new Error(r.status); return r.json(); });
    });
    run.then(function(d){ CH[id] = { status:'ok', at:Date.now(), data:d }; queue(); }, function(e){ CH[id] = { status:'error', at:Date.now(), why:String(e && e.message || e) }; queue(); });
    return st;
  }

  function kindOf(it){
    if(it.kind !== 'status') return it.kind;
    return /inactive|paused|removed|deleted|archived|off/i.test(String(it.to)) ? 'off' : 'on';
  }
  function level(what){ return /ad set/i.test(what) ? 'Ad set' : /ad group/i.test(what) ? 'Ad group' : /campaign/i.test(what) ? 'Campaign' : /\bad\b/i.test(what) ? 'Ad' : ''; }
  function sentence(L, c, it){
    var k = kindOf(it), name = it.name ? ': ' + it.name : '', lv = level(it.what);
    var money = function(v){ return it.money ? L.fmtMoney(v, c) : v; };
    var move = it.to === undefined || it.to === '' ? '' : it.from === undefined || it.from === '' ? ', now ' + money(it.to) : ', ' + money(it.from) + ' to ' + money(it.to);
    if(it.count > 1) return it.what + ' (' + it.count + ' changes)' + name;
    if(k === 'budget' && it.money && it.from !== '' && it.from !== undefined) return (+it.to > +it.from ? 'Budget raised' : +it.to < +it.from ? 'Budget lowered' : 'Budget changed') + name + move;
    if((k === 'off' || k === 'on') && lv) return lv + (k === 'off' ? ' paused' : ' turned on') + name;
    return it.what + name + move;
  }

  function markDay(day){ chDay = day; chKind = 'all'; queue(); setTimeout(function(){ var n = document.querySelector('.main-client .fx-log'); if(n) n.scrollIntoView({ behavior:'smooth', block:'start' }); }, 80); }

  function shape(tag, attrs){ var n = document.createElementNS('http://www.w3.org/2000/svg', tag); Object.keys(attrs).forEach(function(k){ n.setAttribute(k, attrs[k]); }); return n; }

  function marks(L, c, items, stamp){
    var byDay = {};
    items.forEach(function(it){ if(MARK[kindOf(it)]) (byDay[it.date] = byDay[it.date] || []).push(it); });
    Array.prototype.forEach.call(document.querySelectorAll('.main-client svg[role="img"]'), function(svg){
      var label = svg.getAttribute('aria-label') || '';
      if(!/^Daily spend and |spend, sales and ROAS per day$/.test(label)) return;
      var key = stamp + '|' + label;
      var old = svg.querySelector(':scope > g.fx-marks');
      if(old && old.getAttribute('data-key') === key) return;
      if(old) old.remove();
      var only = /^Meta /.test(label) ? 'meta' : /^Google /.test(label) ? 'google' : '';
      var box = svg.viewBox.baseVal, g = shape('g', { 'class':'fx-marks', 'data-key':key });
      Array.prototype.forEach.call(svg.querySelectorAll(':scope > rect > title'), function(t){
        var day = t.textContent.slice(0, 10), list = (byDay[day] || []).filter(function(it){ return !only || it.platform === only; });
        if(!list.length) return;
        var r = t.parentNode, x = +r.getAttribute('x') + r.getAttribute('width') / 2;
        list.sort(function(a, b){ return RANK.indexOf(kindOf(a)) - RANK.indexOf(kindOf(b)); });
        var col = MARK[kindOf(list[0])];
        var m = shape('g', { 'class':'fx-mark', tabindex:'0', role:'button', 'aria-label':list.length + ' changes on ' + dayName(day) });
        var tip = shape('title', {}); tip.textContent = dayName(day) + '\n' + list.slice(0, 4).map(function(it){ return sentence(L, c, it); }).join('\n') + (list.length > 4 ? '\nand ' + (list.length - 4) + ' more. Click to see all.' : '');
        m.appendChild(tip);
        m.appendChild(shape('line', { x1:x, x2:x, y1:10, y2:box.height - 30, stroke:col, 'stroke-width':1, 'stroke-dasharray':'2 4', opacity:'.55', 'pointer-events':'none' }));
        m.appendChild(shape('rect', { x:x - 8, y:0, width:16, height:16, fill:'transparent' }));
        m.appendChild(shape('path', { d:'M' + x + ' 1l6 6-6 6-6-6z', fill:col }));
        m.addEventListener('click', function(){ markDay(day); });
        m.addEventListener('keydown', function(e){ if(e.key === 'Enter' || e.key === ' '){ e.preventDefault(); markDay(day); } });
        g.appendChild(m);
      });
      svg.appendChild(g);
    });
  }

  function changeLog(){
    var head = document.querySelector('.main-client .page-head'); if(!head) return;
    var h = window.__desk; if(!h || !h.lib) return;
    var L = h.lib(); if(L.SHARE) return;
    var x = h.S[h.state.clientId]; if(!x) return;
    var c = x.c;
    if(chClient !== c.id){ chClient = c.id; chKind = 'all'; chDay = ''; chAll = false; }
    if(!window.__GARUDA_CHANGES_TEST && !(c.accounts && (c.accounts.meta || c.accounts.google))) return;
    if(!window.__GARUDA_CHANGES_TEST && !L.apiBase) return;
    var st = loadChanges(L, c.id);
    var d = st.data || { items:[], errors:{} };
    var stamp = c.id + st.at + st.status;
    if(st.status === 'ok') marks(L, c, d.items, stamp);

    var graph = document.querySelector('.main-client svg[aria-label^="Daily spend and "]');
    var after = (graph && graph.closest('.section')) || document.querySelector('.main-client .fx-fc') || document.querySelector('.main-client .fx-health') || head;
    var key = stamp + chKind + chDay + chAll;
    var old = document.querySelector('.main-client .fx-log');
    if(old && old.getAttribute('data-key') === key && old.previousElementSibling === after) return;
    if(old) old.remove();

    var card = el('div','fx-log'); card.setAttribute('data-key', key);
    var top = el('div','fx-todo-head');
    top.appendChild(text('h2','', 'What changed'));
    top.appendChild(text('p','', 'Changes made in Meta and Google Ads in the last 30 days. A diamond on a daily graph means something was changed that day.'));
    card.appendChild(top);
    after.insertAdjacentElement('afterend', card);
    if(st.status === 'loading'){ card.appendChild(text('p','fx-log-note','Reading the change history from Meta and Google. This can take a minute the first time.')); return; }
    if(st.status === 'error'){
      card.appendChild(text('p','fx-log-note','Could not read the change history.'));
      var again = text('button','fx-more','Try again'); again.type = 'button';
      again.addEventListener('click', function(){ delete CH[c.id]; queue(); }); card.appendChild(again);
      return;
    }
    Object.keys(d.errors || {}).forEach(function(p){ card.appendChild(text('p','fx-log-note warn', (PF[p] || p) + ' history could not be read: ' + why(d.errors[p]) + '. Changes made there are missing below.')); });

    var chips = el('div','fx-chips');
    TABS.forEach(function(t){
      var b = text('button', chKind === t[0] ? 'on' : '', t[1]); b.type = 'button'; b.setAttribute('aria-pressed', String(chKind === t[0]));
      b.addEventListener('click', function(){ chKind = t[0]; chDay = ''; queue(); }); chips.appendChild(b);
    });
    if(chDay){ var clear = text('button','on', dayName(chDay) + ' only, show all days'); clear.type = 'button'; clear.addEventListener('click', function(){ chDay = ''; queue(); }); chips.appendChild(clear); }
    card.appendChild(chips);

    var list = d.items.filter(function(it){
      if(chDay && it.date !== chDay) return false;
      if(chKind === 'all') return true;
      if(chKind === 'other') return ['budget','status','new'].indexOf(it.kind) < 0;
      return it.kind === chKind;
    });
    if(!list.length){ card.appendChild(text('p','fx-log-note', d.items.length ? 'Nothing of this kind.' : 'No changes found in the last 30 days.')); return; }
    var days = []; list.forEach(function(it){ if(!days.length || days[days.length - 1].date !== it.date) days.push({ date:it.date, items:[] }); days[days.length - 1].items.push(it); });
    var shown = chAll || chDay ? days : days.slice(0, 5);
    shown.forEach(function(day){
      var blk = el('div','fx-day'), dh = el('div','fx-day-head');
      dh.appendChild(text('b','', dayName(day.date)));
      var a = L.agg(x.rows.filter(function(r){ return r.date === day.date && (r.platform === 'meta' || r.platform === 'google'); }));
      if(a.spend > 0){ var k = L.kpiOf(c, a); dh.appendChild(text('i','', 'that day: spend ' + L.fmtMoney(a.spend, c) + (isFinite(k) && k > 0 ? ', ' + L.kpiLabel(c) + ' ' + L.kpiFmt(c, k) : ''))); }
      blk.appendChild(dh);
      var ul = el('ul'), cap = chDay ? day.items.length : 6;
      day.items.slice(0, chAll ? day.items.length : cap).forEach(function(it){
        var li = el('li'); li.style.setProperty('--m', MARK[kindOf(it)] || '#6B7480');
        li.appendChild(text('span','fx-pf', PF[it.platform] || it.platform));
        li.appendChild(text('span','fx-txt', sentence(L, c, it)));
        li.appendChild(text('em','', [it.who, it.time].filter(Boolean).join(', ')));
        ul.appendChild(li);
      });
      if(!chAll && day.items.length > cap){ var rest = el('li','fx-rest'); var btn = text('button','', 'and ' + (day.items.length - cap) + ' more on this day'); btn.type = 'button'; btn.addEventListener('click', function(){ chDay = day.date; queue(); }); rest.appendChild(btn); ul.appendChild(rest); }
      blk.appendChild(ul); card.appendChild(blk);
    });
    if(!chDay && days.length > 5){
      var more = text('button','fx-more', chAll ? 'Show fewer' : 'Show all ' + days.length + ' days'); more.type = 'button';
      more.addEventListener('click', function(){ chAll = !chAll; queue(); }); card.appendChild(more);
    }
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
  function paint(){ queued = false; dark(); logo(); tools(); radar(); todo(); scoreCard(); forecastList(); forecastCard(); changeLog(); }
  function queue(){ if(!queued){ queued = true; setTimeout(paint, 30); } }
  dark();
  new MutationObserver(queue).observe(html, { childList:true, subtree:true, attributes:true, attributeFilter:['data-theme'] });
  queue();
})();
