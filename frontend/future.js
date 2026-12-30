/* Garuda, new look (preview). Loaded only by future.html. It only decorates what the app has already
   drawn: forces the dark theme here (the saved choice for the normal page is left alone), puts the PG
   logo in the top bar, and draws a client radar beside the headline from the client list on screen. */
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

  var queued = false;
  function paint(){ queued = false; dark(); logo(); radar(); }
  function queue(){ if(!queued){ queued = true; setTimeout(paint, 30); } }
  dark();
  new MutationObserver(queue).observe(html, { childList:true, subtree:true, attributes:true, attributeFilter:['data-theme'] });
  queue();
})();
