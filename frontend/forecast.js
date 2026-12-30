/* Month end forecast (maths only, no page code, so it can be tested on its own).
   End of month = what the finished days did + (average of the last 7 full days x days left, today included). */
(function(root){
  function addDays(d, n){ var t = new Date(d + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0,10); }
  function diffDays(a, b){ return Math.round((new Date(a + 'T00:00:00Z') - new Date(b + 'T00:00:00Z')) / 86400000); }

  var ADS = { meta:1, google:1 };

  function total(rows, from, to, key, platform){
    var s = 0;
    for(var i = 0; i < rows.length; i++){
      var r = rows[i];
      if(r.date < from || r.date > to) continue;
      if(platform && !platform[r.platform]) continue;
      s += r[key] || 0;
    }
    return s;
  }

  /* c: client, rows: its day rows, today: 'YYYY-MM-DD' in the client's own day. */
  function forecast(c, rows, today){
    var y = +today.slice(0,4), m = +today.slice(5,7), dom = +today.slice(8);
    var dim = new Date(Date.UTC(y, m, 0)).getUTCDate();
    var left = dim - dom + 1;
    var start = today.slice(0,8) + '01', yest = addDays(today, -1), from7 = addDays(today, -7);

    var first = null;
    rows.forEach(function(r){ if(r.spend > 0 && r.date <= today && (!first || r.date < first)) first = r.date; });
    var days = first ? Math.max(0, Math.min(7, diffDays(today, first > from7 ? first : from7))) : 0;

    function line(key, platform){
      var soFar = total(rows, start, today, key, platform);
      var done = total(rows, start, yest, key, platform);
      var rate = days ? total(rows, from7, yest, key, platform) / days : 0;
      return { soFar:soFar, done:done, rate:rate, end:Math.max(done + rate * left, soFar), goal:0, need:null };
    }
    function withGoal(l, goal){
      if(goal > 0){ l.goal = goal; l.need = Math.max(0, goal - l.done) / left; }
      return l;
    }

    var t = c.target || {}, mt = c.monthTargets && c.monthTargets.month === today.slice(0,7) ? c.monthTargets : null;
    var spend = withGoal(line('spend'), c.budget || 0);
    var out = { month:today.slice(0,7), dom:dom, dim:dim, left:left, days:days, filled:!!mt, spend:spend };

    var kpiEnd = null, kpiSoFar = null, kpiGoal = 0;
    if(c.type === 'ecom'){
      var rev = line('revenue'), since = addDays(today, -30);
      var store = rows.some(function(r){ return r.platform === 'shopify' && r.date >= since; });
      out.result = store ? withGoal(line('netSales', { shopify:1 }), mt && mt.sales || 0) : rev;
      out.result.label = store ? 'Net sales' : 'Ad sales';
      out.result.money = true;
      out.kpiLabel = 'ROAS';
      if(spend.soFar) kpiSoFar = rev.soFar / spend.soFar;
      if(spend.end) kpiEnd = rev.end / spend.end;
      kpiGoal = t.roas || 0;
    } else {
      var app = c.type === 'app', key = app ? 'installs' : 'leads';
      out.result = withGoal(line(key, ADS), mt && mt[key] || 0);
      out.result.label = app ? 'Installs' : 'Leads';
      out.result.money = false;
      out.kpiLabel = app ? 'CPI' : 'CPL';
      if(out.result.soFar) kpiSoFar = spend.soFar / out.result.soFar;
      if(out.result.end) kpiEnd = spend.end / out.result.end;
      kpiGoal = (app ? t.cpi : t.cpl) || 0;
    }
    out.kpi = { soFar:kpiSoFar, end:kpiEnd, goal:kpiGoal };

    var tone = { spend:null, result:null, kpi:null };
    if(spend.goal){ var gap = Math.abs(spend.end / spend.goal - 1); tone.spend = gap <= .1 ? 'good' : gap <= .2 ? 'warn' : 'bad'; }
    function reach(e){ return e >= .95 ? 'good' : e >= .85 ? 'warn' : 'bad'; }
    if(out.result.goal) tone.result = reach(out.result.end / out.result.goal);
    if(kpiGoal && spend.end){
      tone.kpi = c.type === 'ecom' ? reach((kpiEnd || 0) / kpiGoal) : reach(kpiEnd ? kpiGoal / kpiEnd : 0);
    }
    var seen = [tone.spend, tone.result, tone.kpi];
    out.tone = tone;
    out.overall = seen.indexOf('bad') >= 0 ? 'bad' : seen.indexOf('warn') >= 0 ? 'warn' : seen.indexOf('good') >= 0 ? 'good' : 'none';
    /* Nothing spent in the finished week: there is no speed to project from. */
    out.stopped = !(spend.rate > 0);
    return out;
  }

  if(typeof module !== 'undefined' && module.exports) module.exports = forecast;
  else root.__forecast = forecast;
})(this);
