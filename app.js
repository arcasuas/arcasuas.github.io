(function () {
  'use strict';

  if (typeof document === 'undefined') return;

  const byId = (id) => document.getElementById(id);

  // Polaris operator view. A simulated sortie for illustration only. The map, weather, pack and
  // energy figures are synthetic and are not output from the Arcas model.
  (() => {
    const root = byId('simulator');
    if (!root || !byId('ops-stage')) return;
    const mapWrap = byId('ops-mapwrap'), canvas = byId('ops-base'), svg = byId('ops-map');
    const RAD = Math.PI / 180;
    const AC = { cap: 66, va: 14, transitW: 150, loiterW: 138, nominalW: 132, orbit: 320, hold: 120 };
    const HOME = { x: 0, y: 0 };
    const AREA = { x: 2550, y: 930 };
    const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
    const dist = (a, b) => Math.hypot(b.x - a.x, b.y - a.y);
    const bearing = (a, b) => (Math.atan2(b.x - a.x, b.y - a.y) / RAD + 360) % 360;
    const f1 = (v) => (Math.round(v * 10) / 10).toFixed(1);
    const deg3 = (d) => String(Math.round(d) % 360).padStart(3, '0');
    const pct = (v) => Math.round(v * 100);
    const km = (m) => m < 1000 ? Math.round(m) + ' m' : (m / 1000).toFixed(2) + ' km';
    const mulberry = (a) => () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };

    let reserve = 0.2, speed = 10, paused = false, S = null, rnd = mulberry(11), visible = false;

    // Weather. Wind is given as the direction it blows from.
    const windVec = (wx) => ({ x: -wx.spd * Math.sin(wx.dir * RAD), y: -wx.spd * Math.cos(wx.dir * RAD) });
    function solve(track, wx) {
      const t = { x: Math.sin(track * RAD), y: Math.cos(track * RAD) }, n = { x: t.y, y: -t.x }, w = windVec(wx);
      const along = w.x * t.x + w.y * t.y, cross = w.x * n.x + w.y * n.y;
      const fwd = Math.sqrt(Math.max(1, AC.va * AC.va - cross * cross));
      return { gs: Math.max(1, fwd + along), hdg: (Math.atan2(fwd * t.x - cross * n.x, fwd * t.y - cross * n.y) / RAD + 360) % 360, along };
    }
    function weatherFactor(wx) {
      const sigma = Math.pow(1 - 6.8756e-6 * wx.pa, 5.2559) / ((wx.oat + 273.15) / 288.15);
      return Math.pow(sigma, -0.5) * (1 + 0.006 * Math.max(0, 20 - wx.oat));
    }
    const densityAlt = (wx) => wx.pa + 118.8 * (wx.oat - (15 - 0.0019812 * wx.pa));
    const loitering = (m) => m === 'loiter' || m === 'hold';

    function model(st) {
      const k = weatherFactor(st.wx), E = st.soc * AC.cap, Eres = reserve * AC.cap;
      // While loitering, price the return from the far side of the orbit so the countdown never runs backward.
      const orb = loitering(st.mode) && st.center;
      const dHome = orb ? dist(st.center, HOME) + st.orbitR : dist(st.pos, HOME);
      const home = solve(bearing(orb ? st.center : st.pos, HOME), st.wx);
      const tHome = dHome / home.gs, Ehome = AC.transitW * k * tHome / 3600;
      const Pnow = (loitering(st.mode) ? AC.loiterW : AC.transitW) * k;
      const Ea = Math.max(0, E - Eres), tMax = Ea * 3600 / (AC.transitW * k);
      const brg = dist(st.pos, HOME) < 5 ? 70 : bearing(HOME, st.pos);
      let gsMin = Infinity;
      for (let a = 0; a < 360; a += 5) gsMin = Math.min(gsMin, solve(a, st.wx).gs);
      const limit = gsMin * tMax;
      const margin = E - Eres - Ehome;
      return { k, E, Eres, dHome, dNow: dist(st.pos, HOME), tHome, Ehome, Pnow, margin, tMax, brg, limit,
        untilTurn: Math.max(0, margin) / Pnow * 60, left: Ea / Pnow * 60,
        turnAt: reserve + Ehome / AC.cap, impact: k * AC.va / home.gs - 1 };
    }

    function checkTask(st, T, holdSec) {
      const k = weatherFactor(st.wx);
      const d1 = dist(st.pos, T), t1 = d1 / (d1 < 1 ? AC.va : solve(bearing(st.pos, T), st.wx).gs);
      const d3 = dist(T, HOME), s3 = solve(bearing(T, HOME), st.wx), t3 = d3 / s3.gs;
      const Etr = AC.transitW * k * (t1 + t3) / 3600, Pl = AC.loiterW * k;
      const avail = (st.soc - reserve) * AC.cap;
      const land = (st.soc * AC.cap - Etr - Pl * holdSec / 3600) / AC.cap;
      const maxHold = (avail - Etr) * 3600 / Pl;
      const verdict = land >= reserve ? 'go' : maxHold >= 30 ? 'short' : 'nogo';
      return { T, d1, t1, d3, t3, holdSec, land, maxHold, verdict, along: s3.along, brg: bearing(st.pos, T) };
    }

    function initial() {
      rnd = mulberry(11);
      const b = bearing(HOME, AREA) * RAD;
      return { t: 598, soc: 0.66, mode: 'transit', pos: { x: 1550 * Math.sin(b), y: 1550 * Math.cos(b) }, center: AREA, phi: 0,
        hdg: 70, gs: 14, holdLeft: 0, task: null, plan: null, trail: [], wx: { dir: 250, spd: 4.2, oat: 12, pa: 600 },
        wxNext: 40, wxAge: 0, msg: '', msgUntil: 0, warned: false, landedSoc: 0 };
    }

    // Static map, drawn once per resize on a canvas in world meters (x east, y north).
    const W = { towns: [{ x: 700, y: 900, r: 1900 }, { x: -4600, y: -3700, r: 950 }, { x: 6800, y: 4600, r: 800 }, { x: -7600, y: 5200, r: 600 }], river: [], fields: [], blocks: [], roads: [], highways: [] };
    (function buildWorld() {
      const r = mulberry(20261128);
      const tr = (t, a) => t.r * (0.8 + 0.2 * Math.sin(a * 3 + t.x) + 0.08 * Math.sin(a * 7 + t.y));
      const inTown = (x, y, pad) => W.towns.some((t) => Math.hypot(x - t.x, y - t.y) < tr(t, Math.atan2(y - t.y, x - t.x)) + pad);
      const len = Math.hypot(32000, 11500), px = 11500 / len, py = 32000 / len;
      for (let i = 0; i <= 140; i++) {
        const u = i / 140, off = 900 * Math.sin(u * 9.5 + 0.6) + 380 * Math.sin(u * 23 + 1.3);
        W.river.push([-16000 + u * 32000 + off * px, 5200 - u * 11500 + off * py]);
      }
      const nearRiver = (x, y) => W.river.some(([rx, ry]) => Math.abs(rx - x) < 400 && Math.abs(ry - y) < 400);
      const S0 = 1609, FILL = ['#121210', '#151411', '#100f0d', '#171511', '#13120e', '#191712'];
      for (let i = -11; i <= 10; i++) for (let j = -8; j <= 7; j++) for (let q = 0; q < 4; q++) {
        const x0 = i * S0 + (q % 2) * S0 / 2, y0 = j * S0 + (q >> 1) * S0 / 2, h = S0 / 2, s = r();
        const parts = s < 0.35 ? [[x0, y0, h, h]] : s < 0.7 ? [[x0, y0, h / 2, h], [x0 + h / 2, y0, h / 2, h]] : [[x0, y0, h, h / 2], [x0, y0 + h / 2, h, h / 2]];
        parts.forEach(([x, y, w, hh]) => { if (!inTown(x + w / 2, y + hh / 2, -80)) W.fields.push([x + 16, y + 16, w - 32, hh - 32, FILL[(r() * FILL.length) | 0]]); });
      }
      const BLK = ['#1c1a15', '#201d17', '#1a1813', '#23201a'];
      W.towns.forEach((t) => {
        for (let x = t.x - t.r * 1.2; x < t.x + t.r * 1.2; x += 170) for (let y = t.y - t.r * 1.2; y < t.y + t.r * 1.2; y += 170) {
          if (!inTown(x + 60, y + 60, 0) || nearRiver(x + 60, y + 60)) continue;
          const big = r() < 0.08;
          W.blocks.push([x + 18, y + 18, big ? 290 : 120 + r() * 18, big ? 290 : 120 + r() * 18, BLK[(r() * BLK.length) | 0]]);
        }
      });
      for (let i = -11; i <= 11; i++) { W.roads.push([[i * S0, -14000], [i * S0, 14000]]); W.roads.push([[-18000, i * S0], [18000, i * S0]]); }
      W.highways.push([[-18000, -9800], [-3000, -1600], [1200, 1500], [5200, 5600], [18000, 11000]]);
      W.highways.push([[-18000, 6900], [-6000, 5200], [2000, 3900], [9000, 1800], [18000, 1300]]);
      W.highways.push([[3400, -14000], [3100, -4000], [2600, 400], [2900, 14000]]);
    })();

    const view = { w: 0, h: 0, s: 0.05, ox: 0, oy: 0, dpr: 1 };
    const sx = (x) => view.ox + x * view.s, sy = (y) => view.oy - y * view.s;

    function drawBase() {
      const { w, h, dpr, s } = view, ctx = canvas.getContext('2d');
      canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = '#0b0b0a'; ctx.fillRect(0, 0, w, h);
      ctx.save(); ctx.translate(view.ox, view.oy); ctx.scale(s, -s);
      W.fields.forEach(([x, y, fw, fh, c]) => { ctx.fillStyle = c; ctx.fillRect(x, y, fw, fh); });
      W.blocks.forEach(([x, y, bw, bh, c]) => { ctx.fillStyle = c; ctx.fillRect(x, y, bw, bh); });
      const line = (pts, width, color) => { ctx.beginPath(); pts.forEach(([x, y], i) => i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)); ctx.lineWidth = width; ctx.strokeStyle = color; ctx.stroke(); };
      ctx.lineJoin = 'round'; ctx.lineCap = 'round';
      W.roads.forEach((p) => line(p, 1 / s, '#1f1d18'));
      line(W.river, 220, '#26221a'); line(W.river, 160, '#07090a');
      W.highways.forEach((p) => line(p, 2 / s, '#2f2b22'));
      ctx.restore();
      ctx.strokeStyle = 'rgba(215,175,91,.07)'; ctx.lineWidth = 1; ctx.fillStyle = 'rgba(215,175,91,.42)'; ctx.font = '9px ArcasMono, monospace';
      const x0 = Math.floor(-view.ox / s / 1000), x1 = Math.ceil((w - view.ox) / s / 1000);
      for (let i = x0; i <= x1; i++) { const X = Math.round(sx(i * 1000)) + 0.5; ctx.beginPath(); ctx.moveTo(X, 0); ctx.lineTo(X, h); ctx.stroke(); if (w > 600) ctx.fillText(String(55 + i).padStart(2, '0'), X + 4, h - 8); }
      const y0 = Math.floor((view.oy - h) / s / 1000), y1 = Math.ceil(view.oy / s / 1000);
      for (let j = y0; j <= y1; j++) { const Y = Math.round(sy(j * 1000)) + 0.5; ctx.beginPath(); ctx.moveTo(0, Y); ctx.lineTo(w, Y); ctx.stroke(); }
      const g = ctx.createRadialGradient(w / 2, h / 2, Math.min(w, h) * 0.35, w / 2, h / 2, Math.max(w, h) * 0.75);
      g.addColorStop(0, 'rgba(11,11,10,0)'); g.addColorStop(1, 'rgba(11,11,10,.65)');
      ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);
      byId('ops-scale-bar').style.width = Math.round(1000 * s) + 'px';
    }

    function layout() {
      const r = mapWrap.getBoundingClientRect();
      if (!r.width || !r.height) return;
      const wide = r.width > 900;
      view.w = r.width; view.h = r.height; view.dpr = Math.min(2, window.devicePixelRatio || 1);
      view.s = wide ? r.height / 12500 : Math.min(r.width / 7600, r.height / 8200);
      // Launch point at the center of the map, so the get-home ring is centered in view.
      view.ox = r.width / 2; view.oy = r.height / 2;
      svg.setAttribute('viewBox', '0 0 ' + r.width + ' ' + r.height);
      drawBase(); render(true);
    }

    // Simulation step in simulated seconds.
    function say(text, secs) { S.msg = text; S.msgUntil = performance.now() + (secs || 5) * 1000; }
    function flyTo(T, dt, arrive) {
      const d = dist(S.pos, T), track = bearing(S.pos, T), sol = solve(track, S.wx);
      S.hdg = sol.hdg; S.gs = sol.gs;
      const step = sol.gs * dt;
      if (step >= d - arrive) { const f = Math.max(0, d - arrive) / Math.max(d, 1e-6); S.pos.x += (T.x - S.pos.x) * f; S.pos.y += (T.y - S.pos.y) * f; return true; }
      S.pos.x += Math.sin(track * RAD) * step; S.pos.y += Math.cos(track * RAD) * step;
      return false;
    }
    function enterOrbit(center, r) { S.center = center; S.orbitR = r; S.phi = bearing(center, S.pos); }
    function orbit(dt) {
      const track = (S.phi + 90) % 360, sol = solve(track, S.wx);
      S.hdg = sol.hdg; S.gs = sol.gs;
      S.phi = (S.phi + sol.gs * dt / S.orbitR / RAD) % 360;
      S.pos = { x: S.center.x + S.orbitR * Math.sin(S.phi * RAD), y: S.center.y + S.orbitR * Math.cos(S.phi * RAD) };
    }
    function startReturn(text) { S.mode = 'return'; S.task = null; if (text) say(text, 6); }

    function step(dt) {
      if (S.mode === 'landed' || S.mode === 'lost') return;
      S.t += dt;
      S.wxNext -= dt; S.wxAge += dt;
      if (S.wxNext <= 0) {
        const before = model(S).untilTurn;
        S.wx.dir = clamp(S.wx.dir + (rnd() * 2 - 1) * 14, 228, 284);
        S.wx.spd = clamp(S.wx.spd + (rnd() * 2 - 1) * 0.9, 2.6, 7.4);
        S.wx.oat = clamp(S.wx.oat + (rnd() * 2 - 1) * 0.5, 8, 16);
        S.wxNext = 50 + rnd() * 30; S.wxAge = 0;
        const delta = model(S).untilTurn - before;
        if (Math.abs(delta) >= 0.1 && S.mode !== 'return') say('Wind ' + f1(S.wx.spd) + ' m/s from ' + deg3(S.wx.dir) + '°. Turn-back ' + f1(Math.abs(delta)) + ' min ' + (delta >= 0 ? 'later.' : 'earlier.'), 4);
      }
      if (S.mode === 'transit') { if (flyTo(AREA, dt, AC.orbit)) { enterOrbit(AREA, AC.orbit); S.mode = 'loiter'; } }
      else if (S.mode === 'task') { if (flyTo(S.task.T, dt, 200)) { enterOrbit(S.task.T, 200); S.mode = 'hold'; S.holdLeft = S.task.holdSec; } }
      else if (S.mode === 'loiter') orbit(dt);
      else if (S.mode === 'hold') { orbit(dt); S.holdLeft -= dt; if (S.holdLeft <= 0) startReturn('Task complete. Returning home.'); }
      else if (S.mode === 'return') { if (flyTo(HOME, dt, 0)) { S.mode = 'landed'; S.landedSoc = S.soc; say('Landed with ' + pct(S.soc) + '% charge. Restart to fly again.', 600); } }
      const k = weatherFactor(S.wx);
      S.soc -= (loitering(S.mode) ? AC.loiterW : AC.transitW) * k * dt / 3600 / AC.cap;
      if (S.mode !== 'return' && S.mode !== 'landed') {
        const m = model(S);
        if (m.margin <= 0) startReturn('Turn-back point reached. Polaris prompted the return.');
        else if (m.untilTurn < 2 && !S.warned) { S.warned = true; say('Turn back in under 2 minutes.', 5); }
      }
      if (S.soc <= 0) { S.soc = 0; S.mode = 'lost'; say('Battery depleted before reaching home.', 600); }
      S.trailClock = (S.trailClock || 0) + dt;
      if (S.trailClock > 6) { S.trailClock = 0; S.trail.push([S.pos.x, S.pos.y]); if (S.trail.length > 60) S.trail.shift(); }
    }

    // Rendering.
    const el = (id) => byId(id);
    const set = (id, text) => { const n = el(id); if (n.textContent !== text) n.textContent = text; };
    const statusText = () => {
      if (S.msg && performance.now() < S.msgUntil) return S.msg;
      return { transit: 'Transit to task area', loiter: S.center === AREA ? 'Loitering over task area' : 'Loitering at current position', task: 'Flying new task',
        hold: 'Holding over task, ' + f1(Math.max(0, S.holdLeft) / 60) + ' min left', return: 'Returning home', landed: 'Landed with ' + pct(S.landedSoc) + '% charge', lost: 'Battery depleted short of home' }[S.mode];
    };
    let lastText = 0, ringR = 0, ringT = 0, limitW = 90;
    function render(force) {
      const m = model(S);
      const now = performance.now();
      // Map overlay.
      // Get-home ring: a circle centered on the launch point. Its size eases toward the target so wind updates don't make it jump.
      const fdt = ringT ? Math.min(0.25, (now - ringT) / 1000) : 0; ringT = now;
      if (force || !(ringR > 0)) ringR = m.limit; else ringR += (m.limit - ringR) * (1 - Math.exp(-fdt * 3));
      const ax = sx(S.pos.x), ay = sy(S.pos.y), hx = sx(0), hy = sy(0), rpx = ringR * view.s;
      const bound = el('ops-bound');
      bound.setAttribute('cx', hx.toFixed(2)); bound.setAttribute('cy', hy.toFixed(2)); bound.setAttribute('r', Math.max(0, rpx).toFixed(2));
      const lx = sx(ringR * Math.sin(m.brg * RAD)), ly = sy(ringR * Math.cos(m.brg * RAD));
      const reach = el('ops-reach');
      reach.setAttribute('x1', ax); reach.setAttribute('y1', ay); reach.setAttribute('x2', lx); reach.setAttribute('y2', ly);
      const noLimit = S.mode === 'landed' || S.mode === 'lost' || S.mode === 'return';
      reach.style.display = noLimit ? 'none' : '';
      const hl = el('ops-homeline'); hl.setAttribute('x1', ax); hl.setAttribute('y1', ay); hl.setAttribute('x2', hx); hl.setAttribute('y2', hy);
      el('ops-home').setAttribute('transform', 'translate(' + hx + ' ' + hy + ')');
      el('ops-ac').setAttribute('transform', 'translate(' + ax.toFixed(1) + ' ' + ay.toFixed(1) + ') rotate(' + S.hdg.toFixed(1) + ')');
      const acl = el('ops-ac-label'); acl.setAttribute('x', ax + 16); acl.setAttribute('y', ay + 24);
      el('ops-trail').setAttribute('points', S.trail.concat([[S.pos.x, S.pos.y]]).map(([x, y]) => sx(x).toFixed(1) + ',' + sy(y).toFixed(1)).join(' '));
      const area = el('ops-area'), showArea = S.mode === 'transit' || (S.mode === 'loiter' && S.center === AREA);
      area.style.display = el('ops-area-label').style.display = showArea ? '' : 'none';
      area.setAttribute('cx', sx(AREA.x)); area.setAttribute('cy', sy(AREA.y)); area.setAttribute('r', AC.orbit * view.s);
      el('ops-area-label').setAttribute('x', sx(AREA.x) + AC.orbit * view.s + 8); el('ops-area-label').setAttribute('y', sy(AREA.y) + 4);
      const chip = el('ops-limit');
      chip.style.display = noLimit ? 'none' : '';
      // Pin the LIMIT chip to the ring at a fixed bearing (045) so it rides the ring instead of chasing the aircraft.
      const cw = limitW + 14, ca = 45 * RAD;
      const cxp = clamp(hx + Math.sin(ca) * rpx + 10, 8, view.w - cw - 8), cyp = clamp(hy - Math.cos(ca) * rpx - 30, 8, view.h - 28);
      chip.setAttribute('transform', 'translate(' + cxp.toFixed(1) + ' ' + cyp.toFixed(1) + ')');
      // Task overlay (proposed or accepted).
      const tg = el('ops-taskg'), plan = S.plan || (S.task && (S.mode === 'task' || S.mode === 'hold') ? S.task : null);
      if (plan) {
        const c = S.plan ? checkTask(S, plan.T, plan.holdSec || AC.hold) : null;
        tg.style.display = '';
        tg.style.setProperty('--task', c && c.verdict === 'nogo' ? '#ef946c' : '#d7af5b');
        const tx = sx(plan.T.x), ty = sy(plan.T.y);
        el('ops-task-mark').setAttribute('transform', 'translate(' + tx + ' ' + ty + ')');
        el('ops-task-path').setAttribute('d', 'M' + ax + ' ' + ay + 'L' + tx + ' ' + ty + 'L' + hx + ' ' + hy);
        const lab = el('ops-task-label'); lab.setAttribute('x', tx + 16); lab.setAttribute('y', ty - 12);
        if (c) updateTask(c);
      } else tg.style.display = 'none';
      // Text and cards, about ten times per second.
      if (!force && now - lastText < 100) return;
      lastText = now;
      const limitTxt = 'LIMIT ' + (m.limit / 1000).toFixed(1) + ' km';
      if (el('ops-limit-text').textContent !== limitTxt) { el('ops-limit-text').textContent = limitTxt; }
      const tw = el('ops-limit-text').getComputedTextLength ? el('ops-limit-text').getComputedTextLength() : 90;
      if (tw > 0) limitW = tw;
      el('ops-limit-bg').setAttribute('width', limitW + 14); el('ops-limit-text').setAttribute('x', 7);
      const mm = Math.floor(S.t / 60), ss = Math.floor(S.t % 60);
      set('ops-clock', String(mm).padStart(2, '0') + ':' + String(ss).padStart(2, '0'));
      set('ops-status', statusText());
      const energy = el('ops-energy'), ret = S.mode === 'return', landed = S.mode === 'landed' || S.mode === 'lost';
      const warn = !ret && !landed && m.untilTurn < 2;
      energy.classList.toggle('is-warn', warn || S.mode === 'lost'); energy.classList.toggle('is-return', ret); energy.classList.toggle('is-landed', landed);
      if (landed) { set('ops-big-label', S.mode === 'lost' ? 'Energy remaining' : 'Landed with'); set('ops-big', String(pct(S.soc))); set('ops-big-unit', '%'); set('ops-badge', S.mode === 'lost' ? 'Lost' : 'Landed'); }
      else if (ret) { set('ops-big-label', 'Home in'); set('ops-big', f1(m.tHome / 60)); set('ops-big-unit', 'min'); set('ops-badge', 'Returning'); }
      else { set('ops-big-label', 'Until turn-back'); set('ops-big', f1(m.untilTurn)); set('ops-big-unit', 'min'); set('ops-badge', warn ? 'Turn back soon' : 'OK'); }
      const socP = clamp(S.soc * 100, 0, 100);
      el('ops-meter-fill').style.width = socP + '%';
      el('ops-meter-res').style.width = reserve * 100 + '%';
      el('ops-meter-turn').style.left = clamp(m.turnAt * 100, 0, 100) + '%';
      el('ops-meter-turn').style.display = landed ? 'none' : '';
      const meter = el('ops-meter'); meter.setAttribute('aria-valuenow', String(Math.round(socP))); meter.setAttribute('aria-valuetext', Math.round(socP) + '% charge, reserve ' + pct(reserve) + '%');
      set('ops-res', String(pct(reserve))); set('ops-soc', String(Math.round(socP))); set('ops-turn', String(Math.round(m.turnAt * 100)));
      set('ops-left', f1(m.left)); set('ops-home-t', f1(m.tHome / 60)); set('ops-range', (m.limit / 1000).toFixed(1));
      const v = 4 * (3.45 + 0.75 * Math.pow(clamp(S.soc, 0, 1), 0.9)), P = landed ? 0 : m.Pnow;
      set('ops-power', Math.round(P) + ' W · ' + v.toFixed(1) + ' V · ' + (P / v).toFixed(1) + ' A');
      set('ops-gridref', '16T EK ' + String(5553 + Math.round(S.pos.x)).padStart(5, '0') + ' ' + String(73585 + Math.round(S.pos.y)).padStart(5, '0'));
      set('ops-alt', landed ? '0 m' : (120 + Math.round(Math.sin(S.t / 9) * 2)) + ' m');
      set('ops-gs', landed ? '0.0 m/s' : f1(S.gs) + ' m/s'); set('ops-hdg', deg3(S.hdg) + '°'); set('ops-dist', km(m.dNow));
      set('ops-wind', f1(S.wx.spd) + ' m/s from ' + deg3(S.wx.dir) + '°'); set('ops-air', Math.round(S.wx.oat) + ' °C');
      set('ops-da', Math.round(densityAlt(S.wx) / 10) * 10 + ' ft');
      set('ops-impact', (m.impact >= 0 ? '+' : '') + Math.round(m.impact * 100) + '%');
      set('ops-wx-age', S.wxAge < 8 ? 'Updated just now' : 'Automatic, ' + Math.round(S.wxAge) + ' s ago');
      el('ops-wx-age').closest('.ops-tele').classList.toggle('is-fresh', S.wxAge < 8);
      set('ops-cells', (0.015 + (1 - S.soc) * 0.03).toFixed(2) + ' V'); set('ops-ptemp', Math.round(S.wx.oat + 12 + (1 - S.soc) * 8) + ' °C');
      set('ops-px4', f1(S.soc * AC.cap / AC.nominalW * 60) + ' min'); set('ops-pol', f1(m.left) + ' min');
      const flying = !landed;
      root.querySelector('[data-act=task]').disabled = !flying || ret;
      root.querySelector('[data-act=loiter]').disabled = !flying;
      root.querySelector('[data-act=return]').disabled = !flying || ret;
      root.querySelector('[data-act=return]').classList.toggle('is-alert', warn);
      root.querySelector('[data-act=restart]').classList.toggle('is-alert', landed);
    }

    function updateTask(c) {
      const box = el('ops-verdict');
      box.classList.toggle('is-short', c.verdict === 'short'); box.classList.toggle('is-nogo', c.verdict === 'nogo');
      const R = pct(reserve);
      if (c.verdict === 'go') { set('ops-verdict-word', 'GO'); set('ops-verdict-text', 'Lands with ' + pct(c.land) + '%, above the ' + R + '% reserve.'); }
      else if (c.verdict === 'short') { set('ops-verdict-word', 'GO, SHORTER HOLD'); set('ops-verdict-text', 'Hold up to ' + f1(Math.floor(c.maxHold / 6) / 10) + ' min to land at the ' + R + '% reserve.'); }
      else { set('ops-verdict-word', 'NO-GO'); set('ops-verdict-text', c.land <= 0 ? 'The battery runs out before the aircraft reaches home.' : 'Would land with ' + pct(c.land) + '%, below the ' + R + '% reserve.'); }
      const wind = c.along < -1.5 ? 'headwind' : c.along > 1.5 ? 'tailwind' : 'crosswind';
      set('ops-leg1', km(c.d1) + ', ' + deg3(c.brg) + '° · ' + f1(c.t1 / 60) + ' min');
      set('ops-leg2', f1((c.verdict === 'short' ? Math.floor(c.maxHold / 6) * 6 : c.holdSec) / 60) + ' min');
      set('ops-leg3', km(c.d3) + ' · ' + f1(c.t3 / 60) + ' min · ' + wind);
      set('ops-land', c.land <= 0 ? 'Runs out' : pct(c.land) + '%');
      const acc = el('ops-accept');
      acc.textContent = c.verdict === 'nogo' ? 'Send anyway' : 'Accept task';
      acc.classList.toggle('is-warn', c.verdict === 'nogo');
    }

    // Panels.
    const panels = { task: el('ops-task'), pack: el('ops-pack'), reserve: el('ops-reserve') };
    function openPanel(name) {
      Object.entries(panels).forEach(([k, p]) => { p.hidden = k !== name; });
      root.querySelectorAll('[aria-controls=ops-pack]').forEach((b) => b.setAttribute('aria-expanded', String(name === 'pack')));
      root.querySelector('[data-act=reserve]').setAttribute('aria-expanded', String(name === 'reserve'));
      root.querySelector('[data-act=task]').classList.toggle('is-active', name === 'task');
      if (name !== 'task') S.plan = null;
      render(true);
    }
    function propose(T) {
      if (S.mode === 'landed' || S.mode === 'lost' || S.mode === 'return') return;
      S.plan = { T, holdSec: AC.hold };
      openPanel('task');
      S.plan = { T, holdSec: AC.hold };
      el('ops-hint').classList.add('is-hidden');
      render(true);
      if (window.innerWidth <= 980) panels.task.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
    function acceptTask() {
      if (!S.plan) return;
      const c = checkTask(S, S.plan.T, AC.hold);
      const hold = c.verdict === 'short' ? Math.floor(c.maxHold / 6) * 6 : AC.hold;
      S.task = { T: S.plan.T, holdSec: hold };
      S.mode = 'task'; S.plan = null; S.warned = false;
      say(c.verdict === 'nogo' ? 'Task sent against the NO-GO. Polaris will prompt the return.' : 'Task accepted. Flying to the new task.', 5);
      openPanel(null);
    }

    root.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => openPanel(null)));
    el('ops-dismiss').addEventListener('click', () => openPanel(null));
    el('ops-accept').addEventListener('click', acceptTask);
    root.querySelectorAll('[data-act]').forEach((b) => b.addEventListener('click', () => {
      const act = b.dataset.act;
      if (act === 'task') {
        if (!panels.task.hidden) { openPanel(null); return; }
        const b0 = (S.hdg - 40 + 360) % 360;
        propose({ x: S.pos.x + 1400 * Math.sin(b0 * RAD), y: S.pos.y + 1400 * Math.cos(b0 * RAD) });
      } else if (act === 'loiter') {
        const phi = (S.hdg - 90 + 360) % 360, r = 250;
        enterOrbit({ x: S.pos.x - r * Math.sin(phi * RAD), y: S.pos.y - r * Math.cos(phi * RAD) }, r);
        S.mode = 'loiter'; S.task = null; say('Loitering at current position.', 4);
      } else if (act === 'return') { startReturn('Return ordered by the operator.'); openPanel(null); }
      else if (act === 'restart') { S = initial(); openPanel(null); }
      else if (act === 'reserve') openPanel(panels.reserve.hidden ? 'reserve' : null);
      else if (act === 'pack') openPanel(panels.pack.hidden ? 'pack' : null);
      render(true);
    }));
    el('ops-res-range').addEventListener('input', (e) => { reserve = Number(e.target.value) / 100; set('ops-res-out', e.target.value); S.warned = false; render(true); });
    el('ops-pause').addEventListener('click', (e) => { paused = !paused; e.currentTarget.setAttribute('aria-pressed', String(paused)); e.currentTarget.textContent = paused ? 'Resume' : 'Pause'; });
    el('ops-speed').addEventListener('change', (e) => { speed = Number(e.target.value) || 1; });
    svg.addEventListener('click', (e) => {
      const r = svg.getBoundingClientRect();
      propose({ x: (e.clientX - r.left - view.ox) / view.s, y: (view.oy - (e.clientY - r.top)) / view.s });
    });
    document.querySelectorAll('[data-reserve-demo]').forEach((link) => link.addEventListener('click', () => {
      S = initial();
      S.pos = { x: AREA.x + AC.orbit, y: AREA.y }; enterOrbit(AREA, AC.orbit); S.mode = 'loiter'; S.t = 1186;
      const m = model(S);
      S.soc = reserve + (m.Ehome + m.Pnow * 50 / 3600) / AC.cap;
      speed = 4; el('ops-speed').value = '4'; paused = false; el('ops-pause').setAttribute('aria-pressed', 'false'); el('ops-pause').textContent = 'Pause';
      openPanel(null);
    }));

    S = initial();
    let last = 0, raf = 0;
    function frame(now) {
      raf = 0;
      const dt = last ? Math.min(0.25, (now - last) / 1000) : 0;
      last = now;
      if (!paused && dt) {
        let sim = dt * speed;
        while (sim > 0) { const h = Math.min(sim, 1); step(h); sim -= h; }
      }
      render(false);
      if (visible && !document.hidden) raf = requestAnimationFrame(frame);
    }
    const kick = () => { if (!raf && visible && !document.hidden) { last = 0; raf = requestAnimationFrame(frame); } };
    if ('IntersectionObserver' in window) new IntersectionObserver((en) => { visible = en[0].isIntersecting; kick(); }, { rootMargin: '120px' }).observe(root);
    else { visible = true; }
    document.addEventListener('visibilitychange', kick);
    if ('ResizeObserver' in window) new ResizeObserver(() => layout()).observe(mapWrap);
    else window.addEventListener('resize', layout);
    layout(); kick();
  })();

  // Reserve section slider. The operator view above uses the same setting.
  (() => {
    const range = byId('reserve-range'), out = byId('reserve-value'), opsRange = byId('ops-res-range');
    if (!range || !out) return;
    const show = (v) => {
      out.textContent = v;
      range.setAttribute('aria-valuetext', v + ' percent reserve');
      range.style.setProperty('--fill', ((v - range.min) / (range.max - range.min)) * 100 + '%');
    };
    range.addEventListener('input', () => {
      show(range.value);
      if (opsRange && opsRange.value !== range.value) { opsRange.value = range.value; opsRange.dispatchEvent(new Event('input')); }
    });
    if (opsRange) opsRange.addEventListener('input', () => { if (range.value !== opsRange.value) { range.value = opsRange.value; show(range.value); } });
    show(range.value);
  })();

  const inputContent = {
    battery: { number: '01', kicker: 'Start with the pack.', description: 'Voltage, current, cell readings, and temperature come straight from the battery pack. They show the energy on board right now and set the baseline for every estimate.', path: 'M100 65 240 130' },
    controller: { number: '02', kicker: 'Read how the aircraft is flying.', description: 'Airspeed, attitude, and GPS from the flight controller show how hard the aircraft is working. Polaris uses the telemetry already on board, with no added sensors.', path: 'M460 56 354 122' },
    registry: { number: '03', kicker: 'Every pack has a history.', description: 'Each pack is tracked by ID, charge cycles, capacity, and state of health. After every landing, measured capacity updates its record, so the estimate learns how that specific pack ages.', path: 'M150 208 248 137' },
    mission: { number: '04', kicker: 'Price the task before you take it.', description: 'The route, the assigned task, and the protected reserve define what the next leg will cost. Polaris weighs that cost against the energy left to show whether the aircraft can finish the task and still get home.', path: 'M508 160 352 137' },
    weather: { number: '05', kicker: 'Conditions change. Energy changes.', description: 'Wind and temperature change both flight demand and battery behavior. They belong in the estimate, not just in the preflight briefing.', path: 'M354 218 318 158' }
  };
  // Star trails around Polaris. The sky turns around the center, each input sits on its own ring,
  // and the selected input lights its ring and feeds Polaris.
  const trails = (() => {
    const box = document.querySelector('.model-graphic'), canvas = byId('model-trails');
    if (!box || !canvas || !canvas.getContext) return { select() {} };
    const tc = canvas.getContext('2d');
    const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const inputs = [
      { key: 'battery', label: 'BATTERY PROPERTIES', r: 0.62, a: 200, below: false },
      { key: 'controller', label: 'FLIGHT CONTROLLER', r: 0.78, a: -16, below: false },
      { key: 'registry', label: 'PACK REGISTRY', r: 0.46, a: 148, below: true },
      { key: 'mission', label: 'MISSION PLAN', r: 0.7, a: 13, below: true },
      { key: 'weather', label: 'WEATHER', r: 0.33, a: 68, below: true }
    ];
    let W = 0, H = 0, D = 1, R = 1, cx = 0, cy = 0, reach = 0, layer = null, active = 'battery', hover = null, running = false, seen = true;
    const born = performance.now();
    let seed = 7;
    const rnd = () => { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646; };
    const at = (s) => { const t = s.a * Math.PI / 180; return [cx + s.r * R * Math.cos(t), cy + s.r * R * Math.sin(t)]; };

    function build() {
      const rect = box.getBoundingClientRect();
      if (!rect.width || !rect.height) return false;
      W = rect.width; H = rect.height; D = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.round(W * D); canvas.height = Math.round(H * D);
      cx = W / 2; cy = H * 0.5; R = Math.min(W / 2, H * 1.25);
      reach = Math.ceil(Math.hypot(W / 2, H / 2)) + 6;
      layer = document.createElement('canvas'); layer.width = layer.height = Math.ceil(reach * 2 * D);
      const g = layer.getContext('2d'); g.scale(D, D); g.translate(reach, reach); g.lineCap = 'butt';
      seed = 7;
      const count = Math.round(80 + W / 5);
      for (let i = 0; i < count; i++) {
        // every trail spans about the same angle, the way a long exposure records the turning sky
        const r = 12 + Math.pow(rnd(), 0.85) * (reach - 12), len = 0.7 + rnd() * 0.16, start = rnd() * Math.PI * 2;
        const bright = Math.pow(rnd(), 2.4), width = 0.5 + bright * 1.1, alpha = 0.07 + bright * 0.5;
        const tone = rnd() < 0.16 ? '215,175,91' : (rnd() < 0.3 ? '204,212,232' : '245,238,224');
        for (let k = 0; k < 10; k++) {
          g.strokeStyle = 'rgba(' + tone + ',' + (alpha * Math.pow(1 - k / 10, 1.6)) + ')'; g.lineWidth = width;
          g.beginPath(); g.arc(0, 0, r, start + len * k / 10, start + len * (k + 1) / 10 + 0.004); g.stroke();
        }
        g.fillStyle = 'rgba(' + tone + ',' + Math.min(1, alpha * 1.7) + ')';
        g.beginPath(); g.arc(r * Math.cos(start), r * Math.sin(start), width * 0.85, 0, 6.283); g.fill();
      }
      return true;
    }

    function spike(x, y, len, alpha, angle) {
      const dx = Math.cos(angle) * len, dy = Math.sin(angle) * len, l = tc.createLinearGradient(x - dx, y - dy, x + dx, y + dy);
      l.addColorStop(0, 'rgba(255,236,190,0)'); l.addColorStop(0.5, 'rgba(255,244,214,' + alpha + ')'); l.addColorStop(1, 'rgba(255,236,190,0)');
      tc.strokeStyle = l; tc.lineWidth = 1.1; tc.beginPath(); tc.moveTo(x - dx, y - dy); tc.lineTo(x + dx, y + dy); tc.stroke();
    }

    function draw(now) {
      if (!layer) return;
      const t = calm ? 0 : (now - born) / 1000, small = W < 420, fs = small ? 6 : 7;
      tc.setTransform(D, 0, 0, D, 0, 0); tc.clearRect(0, 0, W, H);
      const glow = tc.createRadialGradient(cx, cy, 0, cx, cy, R * 0.95);
      glow.addColorStop(0, 'rgba(215,175,91,.12)'); glow.addColorStop(1, 'rgba(215,175,91,0)');
      tc.fillStyle = glow; tc.fillRect(0, 0, W, H);
      // the sky turns counterclockwise around Polaris
      tc.save(); tc.translate(cx, cy); tc.rotate(-t * 0.045); tc.drawImage(layer, -reach, -reach, reach * 2, reach * 2); tc.restore();
      // each input rides its own ring, with a short trail behind it
      inputs.forEach((s) => {
        const on = s.key === active, rr = s.r * R, a = s.a * Math.PI / 180;
        tc.lineWidth = 1; tc.strokeStyle = on ? 'rgba(215,175,91,.3)' : 'rgba(200,190,170,.1)';
        tc.setLineDash(on ? [] : [2, 6]); tc.beginPath(); tc.arc(cx, cy, rr, 0, 6.283); tc.stroke(); tc.setLineDash([]);
        for (let k = 0; k < 12; k++) {
          tc.strokeStyle = (on ? 'rgba(232,196,120,' : 'rgba(235,228,214,') + ((on ? 0.9 : 0.4) * Math.pow(1 - k / 12, 1.5)) + ')';
          tc.lineWidth = on ? 1.8 : 1.1; tc.beginPath(); tc.arc(cx, cy, rr, a + k * 0.05, a + (k + 1) * 0.05 + 0.003); tc.stroke();
        }
      });
      // fade the sky into the panel instead of cutting it off at the edges
      tc.globalCompositeOperation = 'destination-in';
      const ex = Math.min(0.14, 56 / W), ey = Math.min(0.12, 20 / H);
      const fx = tc.createLinearGradient(0, 0, W, 0);
      fx.addColorStop(0, 'rgba(0,0,0,0)'); fx.addColorStop(ex, 'rgba(0,0,0,1)'); fx.addColorStop(1 - ex, 'rgba(0,0,0,1)'); fx.addColorStop(1, 'rgba(0,0,0,0)');
      tc.fillStyle = fx; tc.fillRect(0, 0, W, H);
      const fy = tc.createLinearGradient(0, 0, 0, H);
      fy.addColorStop(0, 'rgba(0,0,0,0)'); fy.addColorStop(ey, 'rgba(0,0,0,1)'); fy.addColorStop(1 - ey, 'rgba(0,0,0,1)'); fy.addColorStop(1, 'rgba(0,0,0,0)');
      tc.fillStyle = fy; tc.fillRect(0, 0, W, H);
      tc.globalCompositeOperation = 'source-over';
      inputs.forEach((s) => {
        const on = s.key === active, p = at(s), x = p[0], y = p[1];
        if (on) {
          const d = Math.hypot(x - cx, y - cy), ex2 = cx + (x - cx) * 12 / d, ey2 = cy + (y - cy) * 12 / d;
          tc.strokeStyle = 'rgba(215,175,91,.5)'; tc.lineWidth = 1; tc.beginPath(); tc.moveTo(x, y); tc.lineTo(ex2, ey2); tc.stroke();
          for (let q = 0; q < 3; q++) {
            const u = calm ? (q + 0.5) / 3 : (t * 0.45 + q / 3) % 1, px = x + (ex2 - x) * u, py = y + (ey2 - y) * u;
            tc.fillStyle = 'rgba(255,226,150,' + (0.95 * Math.sin(u * Math.PI)) + ')'; tc.beginPath(); tc.arc(px, py, 1.6, 0, 6.283); tc.fill();
          }
        }
        const beat = on && !calm ? 0.5 + 0.5 * Math.sin(t * 2.4) : 0.6, hr = on ? 13 + beat * 5 : 8;
        const halo = tc.createRadialGradient(x, y, 0, x, y, hr);
        halo.addColorStop(0, on ? 'rgba(232,196,120,.6)' : 'rgba(245,238,224,.32)'); halo.addColorStop(1, on ? 'rgba(232,196,120,0)' : 'rgba(245,238,224,0)');
        tc.fillStyle = halo; tc.beginPath(); tc.arc(x, y, hr, 0, 6.283); tc.fill();
        tc.fillStyle = on ? '#f3d48e' : '#ece5d6'; tc.beginPath(); tc.arc(x, y, on ? 3.2 : (s.key === hover ? 2.8 : 2.2), 0, 6.283); tc.fill();
        tc.font = fs + 'px ArcasMono, "Courier New", monospace'; if ('letterSpacing' in tc) tc.letterSpacing = '1px';
        tc.textBaseline = 'middle'; tc.textAlign = 'left';
        const tw = tc.measureText(s.label).width, lx = Math.max(6, Math.min(W - 6 - tw, x - tw / 2)), ly = s.below ? y + 15 : y - 13;
        tc.fillStyle = 'rgba(21,20,18,.6)'; tc.fillRect(lx - 4, ly - fs * 0.85, tw + 7, fs * 1.7);
        tc.fillStyle = on ? '#d7af5b' : (s.key === hover ? '#dccca6' : '#b3a07c'); tc.fillText(s.label, lx, ly);
      });
      // Polaris
      const pulse = calm ? 0.6 : 0.5 + 0.5 * Math.sin(t * 1.6), big = small ? 0.75 : 1;
      const ph = tc.createRadialGradient(cx, cy, 0, cx, cy, (34 + pulse * 8) * big);
      ph.addColorStop(0, 'rgba(255,230,160,.85)'); ph.addColorStop(0.28, 'rgba(215,175,91,.3)'); ph.addColorStop(1, 'rgba(215,175,91,0)');
      tc.fillStyle = ph; tc.beginPath(); tc.arc(cx, cy, (34 + pulse * 8) * big, 0, 6.283); tc.fill();
      spike(cx, cy, (22 + pulse * 6) * big, 0.95, 0); spike(cx, cy, (22 + pulse * 6) * big, 0.95, Math.PI / 2);
      spike(cx, cy, (9 + pulse * 3) * big, 0.55, Math.PI / 4); spike(cx, cy, (9 + pulse * 3) * big, 0.55, -Math.PI / 4);
      tc.fillStyle = '#fffaf0'; tc.beginPath(); tc.arc(cx, cy, 4.2 * big, 0, 6.283); tc.fill();
      tc.font = (fs + 1) + 'px ArcasMono, "Courier New", monospace'; if ('letterSpacing' in tc) tc.letterSpacing = '3px';
      tc.textAlign = 'center'; tc.fillStyle = '#ddbf85'; tc.fillText('POLARIS', cx + 1.5, cy + 24 * big);
      if ('letterSpacing' in tc) tc.letterSpacing = '0px';
      tc.textAlign = 'left';
    }

    function loop(now) { if (!running) return; draw(now); requestAnimationFrame(loop); }
    function go() { if (calm || running || !seen || document.hidden) return; running = true; requestAnimationFrame(loop); }
    function halt() { running = false; }
    function pick(e) {
      const rect = canvas.getBoundingClientRect(), mx = e.clientX - rect.left, my = e.clientY - rect.top;
      let best = null, dist = 22;
      inputs.forEach((s) => { const p = at(s), d = Math.hypot(p[0] - mx, p[1] - my); if (d < dist) { dist = d; best = s.key; } });
      return best;
    }
    box.addEventListener('pointermove', (e) => { const k = pick(e); if (k !== hover) { hover = k; box.style.cursor = k ? 'pointer' : ''; if (!running) draw(performance.now()); } });
    box.addEventListener('pointerleave', () => { hover = null; box.style.cursor = ''; if (!running) draw(performance.now()); });
    box.addEventListener('click', (e) => { const k = pick(e), tab = k && document.querySelector('[data-input="' + k + '"]'); if (tab) selectInput(tab); });
    if (build()) draw(performance.now());
    if ('ResizeObserver' in window) new ResizeObserver(() => { if (build()) draw(performance.now()); }).observe(box);
    if ('IntersectionObserver' in window) new IntersectionObserver((entries) => { seen = entries[0].isIntersecting; seen ? go() : halt(); }).observe(box);
    document.addEventListener('visibilitychange', () => { document.hidden ? halt() : go(); });
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => draw(performance.now()));
    go();
    return { select(key) { active = key; if (!running) draw(performance.now()); } };
  })();
  const inputTabs = [...document.querySelectorAll('[data-input]')];

  function selectInput(tab) {
    const key = tab.dataset.input;
    const content = inputContent[key];
    inputTabs.forEach((item) => {
      const selected = item === tab;
      item.classList.toggle('active', selected);
      item.setAttribute('aria-selected', String(selected));
      item.tabIndex = selected ? 0 : -1;
    });
    byId('context-panel').setAttribute('aria-labelledby', tab.id);
    byId('context-number').textContent = content.number;
    byId('context-kicker').textContent = content.kicker;
    byId('context-description').textContent = content.description;
    trails.select(key);
  }

  inputTabs.forEach((tab, index) => {
    tab.addEventListener('click', () => selectInput(tab));
    tab.addEventListener('keydown', (event) => {
      let target;
      if (event.key === 'ArrowDown') target = (index + 1) % inputTabs.length;
      if (event.key === 'ArrowUp') target = (index + inputTabs.length - 1) % inputTabs.length;
      if (event.key === 'Home') target = 0;
      if (event.key === 'End') target = inputTabs.length - 1;
      if (target !== undefined) {
        event.preventDefault();
        selectInput(inputTabs[target]);
        inputTabs[target].focus();
      }
    });
  });

  const menuToggle = document.querySelector('.menu-toggle');
  const mobileNav = byId('mobile-nav');
  function setMenu(open) {
    menuToggle.setAttribute('aria-expanded', String(open));
    menuToggle.setAttribute('aria-label', open ? 'Close navigation' : 'Open navigation');
    mobileNav.hidden = !open;
  }
  menuToggle.addEventListener('click', () => setMenu(mobileNav.hidden));
  mobileNav.querySelectorAll('a').forEach((link) => link.addEventListener('click', () => setMenu(false)));
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !mobileNav.hidden) {
      setMenu(false);
      menuToggle.focus();
    }
  });
  document.addEventListener('click', (event) => {
    if (!mobileNav.hidden && !mobileNav.contains(event.target) && !menuToggle.contains(event.target)) setMenu(false);
  });
  window.matchMedia('(min-width: 761px)').addEventListener('change', (event) => { if (event.matches) setMenu(false); });

  const dialog = byId('contact-dialog');
  let contactOpener;
  document.querySelectorAll('[data-contact]').forEach((button) => button.addEventListener('click', () => {
    contactOpener = button;
    setMenu(false);
    dialog.showModal();
    document.body.classList.add('modal-open');
  }));
  dialog.querySelector('.dialog-close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', (event) => {
    if (event.target !== dialog) return;
    const bounds = dialog.getBoundingClientRect();
    if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) dialog.close();
  });
  dialog.addEventListener('close', () => {
    document.body.classList.remove('modal-open');
    if (contactOpener && !contactOpener.closest('[hidden]')) contactOpener.focus();
    else menuToggle.focus();
  });

  const contactForm = byId('contact-form');
  if (contactForm) {
    const formStatus = contactForm.querySelector('.form-status');
    const formSubmit = contactForm.querySelector('button[type="submit"]');
    const setStatus = (text, kind) => {
      formStatus.textContent = text;
      formStatus.className = 'form-status' + (kind ? ' ' + kind : '');
    };
    const sentText = 'Thanks. Your message has been sent and we will reply by email.';
    contactForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const fields = new FormData(contactForm);
      if (fields.get('company')) {
        contactForm.reset();
        setStatus(sentText, 'success');
        return;
      }
      formSubmit.disabled = true;
      setStatus('Sending...');
      try {
        const response = await fetch('https://formsubmit.co/ajax/spandey@arcasuas.com', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            name: fields.get('name'),
            email: fields.get('email'),
            message: fields.get('message'),
            _subject: 'New message from arcasuas.com',
            _template: 'table',
            _captcha: 'false'
          })
        });
        const result = await response.json().catch(() => ({}));
        const delivered = response.ok && String(result.success) === 'true';
        const awaitingActivation = /activat/i.test(String(result.message || ''));
        if (!delivered && !awaitingActivation) throw new Error(result.message || 'HTTP ' + response.status);
        contactForm.reset();
        setStatus(sentText, 'success');
      } catch (error) {
        setStatus('Sorry, your message could not be sent. Please email spandey@arcasuas.com directly.', 'error');
      } finally {
        formSubmit.disabled = false;
      }
    });
    dialog.addEventListener('close', () => setStatus(''));
  }

  if ('IntersectionObserver' in window) {
    const navLinks = [...document.querySelectorAll('.desktop-nav a')];
    const observer = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return;
        navLinks.forEach((link) => {
          const selected = link.getAttribute('href') === '#' + entry.target.id;
          link.classList.toggle('active', selected);
          if (selected) link.setAttribute('aria-current', 'location');
          else link.removeAttribute('aria-current');
        });
      });
    }, { rootMargin: '-15% 0px -55% 0px', threshold: 0 });
    ['technology', 'demo', 'mission', 'discovery', 'team'].forEach((id) => observer.observe(byId(id)));
  }
})();
