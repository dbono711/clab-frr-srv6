// Packet walk renderer. Scenario-agnostic: everything it draws comes from
// PW.topology, PW.facts and the scenario objects in PW.scenarios.
(() => {
  'use strict';
  const T = PW.topology;
  const SVGNS = 'http://www.w3.org/2000/svg';
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

  const $ = (s) => document.querySelector(s);
  const el = (tag, attrs = {}, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') n.className = v;
      else if (k === 'html') n.innerHTML = v;
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else if (v !== undefined && v !== null && v !== false) n.setAttribute(k, v);
    }
    for (const kid of kids.flat()) if (kid != null) n.append(kid.nodeType ? kid : document.createTextNode(kid));
    return n;
  };
  const sv = (tag, attrs = {}, parent) => {
    const n = document.createElementNS(SVGNS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null) continue;
      // CSS custom properties only resolve reliably through style, not presentation attributes.
      if ((k === 'fill' || k === 'stroke') && String(v).includes('var(')) n.style[k] = v;
      else n.setAttribute(k, v);
    }
    if (parent) parent.appendChild(n);
    return n;
  };
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  // ---------------------------------------------------------------- Topology
  const nodeById = Object.fromEntries(T.nodes.map((n) => [n.id, n]));
  for (const l of T.links) l.id = `${l.a.join(':')}--${l.b.join(':')}`;
  const NODE_W = 98, NODE_H = 40;
  const ROLE = {
    p: { tag: 'P router', color: 'var(--p)' },
    pe: { tag: 'PE', color: 'var(--pe)' },
    border: { tag: 'border', color: 'var(--border)' },
    rr: { tag: 'route reflector', color: 'var(--rr)' },
    host: { tag: 'client', color: 'var(--host)' },
  };
  const vrfColor = (v) => (T.vrfs[v] || T.vrfs.default).color;
  const nodeColor = (n) => (n.tenant ? vrfColor(n.tenant) : ROLE[n.role].color);

  // ---------------------------------------------------------------- Facts
  // Deploy-time values render as stable tokens, never real values: they
  // change every time the lab is redeployed. Hover/click gives the command
  // that reveals the real one on a running lab.
  function renderValue(v) {
    if (v && typeof v === 'object' && v.fact) {
      const f = PW.facts[v.fact] || { label: v.fact, how: '' };
      return el('span', {
        class: 'fact', tabindex: 0,
        title: `Assigned when the lab is deployed, so it changes on every redeploy.${f.how ? `\nClick to copy the command that shows it:\n${f.how}` : ''}`,
        onclick: () => f.how && copy(f.how),
      }, `‹${f.label}›`);
    }
    return document.createTextNode(String(v));
  }
  const valueKey = (v) => (v && typeof v === 'object' ? JSON.stringify(v) : String(v));

  // ---------------------------------------------------------------- IPv6 / uSID helpers
  // Expand an IPv6 address to its eight 16-bit groups (no leading zeros).
  function groups(addr) {
    const a = String(addr).replace(/\/\d+$/, '');
    const [l, r] = a.includes('::') ? a.split('::') : [a, null];
    const left = l ? l.split(':') : [];
    const right = r ? r.split(':') : [];
    const fill = r === null ? [] : Array(8 - left.length - right.length).fill('0');
    return [...left, ...fill, ...right].map((g) => (g.replace(/^0+/, '') || '0').toLowerCase());
  }
  const outerOf = (step) => (step.packet || []).find((l) => l.name === 'Outer IPv6');

  // ---------------------------------------------------------------- State
  const state = { scenario: null, i: 0, playing: false, timer: null, anim: null };

  // ---------------------------------------------------------------- SVG scene
  const svg = $('#topo');
  svg.setAttribute('viewBox', T.viewBox.join(' '));
  const gLinks = sv('g', {}, svg);
  const gPath = sv('g', {}, svg);
  const gNodes = sv('g', {}, svg);
  const gIf = sv('g', {}, svg);
  const gPacket = sv('g', {}, svg);
  const nodeEls = {};

  function drawStatic() {
    for (const l of T.links) {
      const a = nodeById[l.a[0]], b = nodeById[l.b[0]];
      if (!a || !b) continue;
      sv('line', { x1: a.x, y1: a.y, x2: b.x, y2: b.y, class: `link ${l.kind} ${l.plane ? `plane-${l.plane}` : ''}` }, gLinks);
      if (l.metric) {
        // Only non-default IS-IS metrics are labelled; every other link is 10.
        const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
        const t = sv('text', { x: mx + 8, y: my, class: 'metric' }, gLinks);
        t.textContent = `metric ${l.metric}`;
      }
    }
    for (const n of T.nodes) {
      const g = sv('g', { class: 'node', transform: `translate(${n.x},${n.y})`, 'data-id': n.id, tabindex: 0 }, gNodes);
      const pulse = sv('rect', { class: 'pulse', x: -NODE_W / 2, y: -NODE_H / 2, width: NODE_W, height: NODE_H, rx: 9 }, g);
      pulse.style.transformOrigin = 'center';
      pulse.style.transformBox = 'fill-box';
      sv('rect', { x: -NODE_W / 2, y: -NODE_H / 2, width: NODE_W, height: NODE_H, rx: 9 }, g);
      sv('rect', { class: 'stripe', x: -NODE_W / 2, y: -NODE_H / 2, width: 5, height: NODE_H, rx: 2, fill: nodeColor(n) }, g);
      const t = sv('text', { y: -5 }, g); t.textContent = n.label;
      const r = sv('text', { y: 10, class: 'role' }, g); r.textContent = n.sub || ROLE[n.role].tag;
      if (n.cloud) {
        // A simulated Internet attached to this node (a dummy interface in a VRF).
        const { dx, dy, text } = n.cloud;
        sv('line', { x1: 0, y1: 0, x2: dx, y2: dy, class: 'link access' }, g).parentNode.insertBefore(g.lastChild, g.firstChild);
        const c = sv('g', { transform: `translate(${dx},${dy})` }, g);
        sv('path', { class: 'cloud', d: 'M-46,10 a14,14 0 0,1 8,-24 a18,18 0 0,1 32,-8 a16,16 0 0,1 30,4 a13,13 0 0,1 18,16 a12,12 0 0,1 -6,22 h-74 a12,12 0 0,1 -8,-10z' }, c);
        const ct = sv('text', { class: 'cloud-text', y: 8 }, c); ct.textContent = text;
      }
      g.addEventListener('mouseenter', () => showTip(n));
      g.addEventListener('mouseleave', hideTip);
      g.addEventListener('focus', () => showTip(n));
      g.addEventListener('blur', hideTip);
      nodeEls[n.id] = g;
    }
    // Legend
    const lg = sv('g', { class: 'legend', transform: `translate(20,${T.viewBox[3] - 20})` }, svg);
    const items = [
      [{ class: 'path-now req' }, 'request'],
      [{ class: 'path-now rep' }, 'reply'],
      [{ class: 'alt' }, 'path the packet did not take'],
      [{ class: 'link core plane-red' }, 'RED plane'],
      [{ class: 'link core plane-blue' }, 'BLUE plane'],
      [{ class: 'link core' }, 'cross-link'],
      [{ class: 'link access' }, 'access'],
    ];
    let x = 0;
    for (const [attrs, label] of items) {
      sv('line', { x1: x, y1: 0, x2: x + 26, y2: 0, ...attrs }, lg);
      const t = sv('text', { x: x + 32, y: 0 }, lg); t.textContent = label;
      x += 40 + label.length * 5.9;
    }
  }

  function showTip(n) {
    const tip = $('#tip');
    const rows = Object.entries(n.meta || {}).map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('');
    tip.innerHTML = `<b>${esc(n.id)}</b><dl>${rows}</dl>`;
    tip.hidden = false;
    const box = svg.getBoundingClientRect();
    const stage = svg.parentElement.getBoundingClientRect();
    const s = Math.min(box.width / T.viewBox[2], box.height / T.viewBox[3]);
    const ox = box.left - stage.left + (box.width - T.viewBox[2] * s) / 2;
    const oy = box.top - stage.top + (box.height - T.viewBox[3] * s) / 2;
    let left = ox + n.x * s + 14;
    const top = oy + (n.y + NODE_H / 2) * s + 6;
    left = Math.min(left, stage.width - 290);
    tip.style.left = `${Math.max(8, left)}px`;
    tip.style.top = `${top}px`;
  }
  function hideTip() { $('#tip').hidden = true; }

  const clear = (g) => { while (g.firstChild) g.firstChild.remove(); };
  const phaseCls = (s) => (s.phase === 'reply' ? 'rep' : 'req');

  // A hop is a straight wire between two nodes. A link crossed in both
  // directions (or by request and reply) is offset sideways a little per
  // phase so the two lines stay distinguishable.
  function hopGeom(hop, phase) {
    const a = nodeById[hop.from[0]], b = nodeById[hop.to[0]];
    const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 1;
    const off = phase === 'reply' ? -4 : 4;
    // Offset relative to a canonical direction, so A→B and B→A sit on the same side for a phase.
    const sgn = (a.x < b.x || (a.x === b.x && a.y < b.y)) ? 1 : -1;
    const ox = (-dy / d) * off * sgn, oy = (dx / d) * off * sgn;
    const A = { x: a.x + ox, y: a.y + oy }, B = { x: b.x + ox, y: b.y + oy };
    return { d: `M${A.x},${A.y} L${B.x},${B.y}`, at: (t) => [A.x + (B.x - A.x) * t, A.y + (B.y - A.y) * t], a: A, b: B };
  }
  const hopLine = (hop, cls, parent, phase) => sv('path', { d: hopGeom(hop, phase).d, class: cls }, parent);

  function ifLabels(hop, phase) {
    const g = hopGeom(hop, phase);
    const put = (t, name) => {
      const [x, y] = g.at(t);
      const [nx, ny] = g.at(t < 0.5 ? t + 0.01 : t - 0.01);
      const dx = nx - x, dy = ny - y, d = Math.hypot(dx, dy) || 1;
      const lbl = sv('text', { x: x - (dy / d) * 11, y: y + (dx / d) * 11 + 4, class: 'ifname', 'text-anchor': 'middle' }, gIf);
      lbl.textContent = name;
    };
    const len = Math.hypot(g.b.x - g.a.x, g.b.y - g.a.y) || 1;
    const f = Math.min(62, len * 0.38) / len;
    put(f, hop.from[1]); put(1 - f, hop.to[1]);
  }

  // The outer IPv6 destination riding the current hop: the uSID carrier,
  // so the shift-and-forward is visible on the map itself.
  function daLabel(step) {
    const o = outerOf(step);
    if (!o || !step.hop) return;
    const g = hopGeom(step.hop, step.phase);
    const [mx, my] = g.at(0.5);
    const bg = sv('rect', { rx: 5, class: `da-bg ${phaseCls(step)}` }, gIf);
    const tx = sv('text', { x: mx, y: my - 16, class: 'da-label', 'text-anchor': 'middle', 'dominant-baseline': 'middle' }, gIf);
    tx.textContent = `DA ${o.fields.dst}`;
    const bb = tx.getBBox();
    Object.entries({ x: bb.x - 6, y: bb.y - 3, width: bb.width + 12, height: bb.height + 6 }).forEach(([k, v]) => bg.setAttribute(k, v));
  }

  function drawScene() {
    const sc = state.scenario, step = sc.steps[state.i];
    clear(gPath); clear(gIf); clear(gPacket);
    if (state.anim) cancelAnimationFrame(state.anim);

    // Whole path: future hops faint, past hops solid, current hop bold.
    sc.steps.forEach((s, j) => {
      if (!s.hop) return;
      const cls = j < state.i ? 'path-done' : j === state.i ? 'path-now' : 'path-future';
      hopLine(s.hop, `${cls} ${phaseCls(s)}`, gPath, s.phase);
    });
    (step.alt || []).forEach((h) => hopLine(h, 'alt', gPath, step.phase));
    if (step.hop) { ifLabels(step.hop, step.phase); daLabel(step); }

    const onPath = new Set(sc.steps.flatMap((s) => [s.at, s.hop && s.hop.to[0]]).filter(Boolean));
    for (const [id, g] of Object.entries(nodeEls)) {
      g.classList.toggle('active', id === step.at);
      g.classList.toggle('req', id === step.at && step.phase !== 'reply');
      g.classList.toggle('rep', id === step.at && step.phase === 'reply');
      g.classList.toggle('on-path', onPath.has(id));
      g.classList.toggle('dim', !onPath.has(id));
      g.querySelector('.pulse').setAttribute('stroke', step.phase === 'reply' ? 'var(--rep)' : 'var(--req)');
    }

    // Packet: sits on the processing node, then rides the hop.
    const at = nodeById[step.at];
    const dot = sv('circle', { r: 8, class: `packet ${phaseCls(step)}`, cx: at.x, cy: at.y - NODE_H / 2 - 12 }, gPacket);
    if (step.hop) {
      const g = hopGeom(step.hop, step.phase);
      const dur = 900, t0 = performance.now() + 250;
      const ease = (t) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);
      const place = (t) => { const [x, y] = g.at(t); dot.setAttribute('cx', x); dot.setAttribute('cy', y); };
      const frame = (now) => {
        const t = Math.max(0, Math.min(1, (now - t0) / dur));
        place(ease(t));
        if (t < 1) state.anim = requestAnimationFrame(frame);
      };
      if (reduceMotion) place(0.5);
      else { place(0); state.anim = requestAnimationFrame(frame); }
    }
  }

  // ---------------------------------------------------------------- Panel
  function diffPacket(prev, cur) {
    const prevBy = Object.fromEntries((prev || []).map((l) => [l.name, l]));
    const curNames = new Set(cur.map((l) => l.name));
    const out = [];
    // Layers popped since the previous step, shown ghosted on top.
    if (prev) for (const l of prev) if (!curNames.has(l.name)) out.push({ layer: l, popped: true });
    for (const l of cur) {
      const p = prevBy[l.name];
      const changed = new Set();
      if (p) for (const [k, v] of Object.entries(l.fields)) if (!(k in p.fields) || valueKey(p.fields[k]) !== valueKey(v)) changed.add(k);
      out.push({ layer: l, pushed: prev && !p, changed });
    }
    return out;
  }

  function lookupTable(lk, phase) {
    const head = el('div', { class: 'lookup-head' },
      el('span', {}, lk.vrf ? el('span', { class: 'vrf-dot', style: `background:${vrfColor(lk.vrf)}` }) : null, lk.title),
      el('span', { class: 'key' }, lk.live ? el('span', { class: 'live', title: 'Matches output captured from the running lab' }, 'live ✓') : null, 'lookup ', renderValue(lk.key)));
    const table = el('table', {},
      el('thead', {}, el('tr', {}, lk.headers.map((h) => el('th', {}, h)))),
      el('tbody', {}, lk.rows.map((r) => el('tr', { class: r.hit ? 'hit' : '' }, r.cells.map((c) => el('td', {}, ...[].concat(c).map(renderValue)))))));
    return el('div', { class: `lookup ${phase}` }, head, table);
  }

  // The outer destination drawn as its eight 16-bit groups: the 32-bit block,
  // then one uSID per slot. The first slot after the block is the active uSID.
  function carrierStrip(step, prevStep) {
    const o = outerOf(step);
    if (!o) return null;
    const sc = state.scenario;
    const gs = groups(o.fields.dst);
    const prev = prevStep && outerOf(prevStep);
    const shifted = prev && groups(prev.fields.dst).slice(3).join(':') === gs.slice(2, 7).join(':') && prev.fields.dst !== o.fields.dst;
    const label = (g, i) => {
      if (i < 2) return i === 0 ? 'block' : '';
      if (g === '0') return 'empty';
      return T.usids[g] || (sc.functions && sc.functions[g]) || 'function';
    };
    const cells = gs.map((g, i) => el('div', { class: ['slot', i < 2 && 'block', i === 2 && 'active', g === '0' && i > 1 && 'empty'].filter(Boolean).join(' ') },
      el('span', { class: 'g' }, g), el('span', { class: 'l' }, label(g, i))));
    return el('div', { class: 'carrier' },
      el('div', { class: 'carrier-head' }, el('span', {}, 'Outer destination as a uSID carrier'),
        shifted ? el('span', { class: 'shifted' }, '← shifted 16 bits') : null),
      el('div', { class: 'slots' }, cells),
      el('div', { class: 'carrier-note' }, 'fcdd:dd00 is the uSID block; the highlighted slot is the active uSID, the one the next node holding a matching SID acts on.'));
  }

  function packetStack(step, prevStep) {
    const rows = diffPacket(prevStep && prevStep.packet, step.packet);
    return el('div', { class: 'stack' }, rows.map(({ layer, popped, pushed, changed }) => {
      const outer = /^Outer IPv6/.test(layer.name);
      const cls = ['layer', outer && 'outer', popped && 'popped', pushed && 'pushed'].filter(Boolean).join(' ');
      return el('div', { class: cls },
        el('div', { class: 'layer-head' },
          el('span', { class: 'name' }, layer.name),
          el('span', { class: 'tags' },
            outer ? el('span', { class: 'tag tier srv6' }, 'SRv6 encap') : null,
            popped ? el('span', { class: 'tag pop' }, 'removed') : pushed ? el('span', { class: 'tag push' }, 'added') : null)),
        el('dl', { class: 'fields' }, Object.entries(layer.fields).flatMap(([k, v]) => [
          el('dt', {}, k), el('dd', { class: changed && changed.has(k) ? 'changed' : '' }, renderValue(v)),
        ])));
    }));
  }

  function renderPanel() {
    const sc = state.scenario, step = sc.steps[state.i], prev = sc.steps[state.i - 1];
    const panel = $('#panel');
    panel.replaceChildren();
    const ph = phaseCls(step);

    const ov = el('details', { class: 'overview' },
      el('summary', {}, 'About this walk'),
      el('div', { class: 'inner' },
        el('p', { class: 'endpoints' }, `${sc.src.ip} (${sc.src.label})`, ' → ', `${sc.dst.ip} (${sc.dst.label})`, ` · ${sc.protocol}`),
        ...[].concat(sc.summary).map((p) => el('p', { html: p })),
        sc.expect ? el('div', { class: 'expect' }, el('div', { html: sc.expect.text }), cmdBox(sc.expect.cmd)) : null));
    if (state.i === 0) ov.open = true;
    panel.append(ov);

    const node = nodeById[step.at];
    panel.append(el('div', { class: 'step-head' },
      el('div', { class: 'kicker' },
        el('span', { class: `phase ${ph}` }, step.phase === 'reply' ? 'Reply' : 'Request'),
        `Step ${state.i + 1} of ${sc.steps.length}`),
      el('h2', {}, step.title),
      el('div', { class: 'at' }, node.id, step.hop ? `  ·  ${step.hop.from.join(' ')} → ${step.hop.to.join(' ')}` : '  ·  processing'),
      step.captured ? el('div', { class: 'captured', title: 'This hop was seen in a packet capture on the live lab' }, `● seen in live capture: ${step.captured}`) : null));

    panel.append(el('div', { class: 'body', html: step.body.map((p) => `<p>${p}</p>`).join('') }));
    if (step.changes && step.changes.length) panel.append(el('div', { class: 'chips' }, step.changes.map((c) => el('span', { class: 'chip' }, c))));

    if (step.lookups && step.lookups.length) {
      panel.append(el('h3', {}, 'Decision'));
      step.lookups.forEach((lk) => panel.append(lookupTable(lk, ph)));
    }

    panel.append(el('h3', {}, step.hop ? 'On the wire' : 'Packet after this step'));
    const strip = carrierStrip(step, prev);
    if (strip) panel.append(strip);
    panel.append(packetStack(step, prev));

    if (step.verify && step.verify.length) {
      panel.append(el('h3', {}, 'Check it on the live lab'));
      panel.append(el('ul', { class: 'verify' }, step.verify.map((v) => el('li', {}, el('div', { class: 'label' }, v.label), cmdBox(v.cmd)))));
    }
    panel.scrollTop = 0;
  }

  function cmdBox(cmd) {
    return el('div', { class: 'cmd' }, el('code', {}, cmd), el('button', {
      class: 'copy', type: 'button', onclick: (e) => { copy(cmd); e.target.textContent = 'copied'; setTimeout(() => (e.target.textContent = 'copy'), 1200); },
    }, 'copy'));
  }
  function copy(text) { try { navigator.clipboard.writeText(text); } catch (_) { /* clipboard blocked: ignore */ } }

  // ---------------------------------------------------------------- Timeline
  function renderTimeline() {
    const sc = state.scenario, ol = $('#steps');
    ol.replaceChildren();
    sc.steps.forEach((s, j) => {
      const node = nodeById[s.at];
      const first = j > 0 && sc.steps[j - 1].phase !== s.phase;
      const cls = [phaseCls(s), j < state.i && 'done', j === state.i && 'current', first && 'phase-start'].filter(Boolean).join(' ');
      ol.append(el('li', { class: cls },
        el('button', { type: 'button', title: `${j + 1}. ${s.title}`, 'aria-current': j === state.i ? 'step' : null, onclick: () => go(j) },
          el('span', { class: 'bar-seg' }), el('span', { class: 'lbl' }, node.label))));
    });
    const cur = ol.children[state.i];
    if (cur) cur.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  // ---------------------------------------------------------------- Facts dialog
  // The deploy-time values the current scenario actually references.
  function scenarioFacts() {
    const keys = new Set();
    JSON.stringify(state.scenario, (k, v) => { if (v && typeof v === 'object' && v.fact) keys.add(v.fact); return v; });
    return [...keys].filter((k) => PW.facts[k]).sort();
  }
  function renderFactsButton() {
    $('#facts-btn').textContent = `Lab-specific values (${scenarioFacts().length})`;
  }
  function openFacts() {
    const list = $('#facts-list');
    list.replaceChildren(...scenarioFacts().map((k) => PW.facts[k]).map((f) => el('div', { class: 'fact-row' },
      el('div', { class: 'k' }, el('span', { class: 'fact' }, `‹${f.label}›`)),
      cmdBox(f.how))));
    $('#facts').showModal();
  }

  // ---------------------------------------------------------------- Navigation
  function go(i) {
    const n = state.scenario.steps.length;
    state.i = Math.max(0, Math.min(n - 1, i));
    location.replace(`#/${state.scenario.id}/${state.i + 1}`);
    drawScene(); renderPanel(); renderTimeline();
    if (state.i === n - 1) stop();
  }
  function play() {
    if (state.i === state.scenario.steps.length - 1) go(0);
    state.playing = true; $('#play').textContent = '❚❚'; $('#play').setAttribute('aria-label', 'Pause (space)');
    state.timer = setInterval(() => go(state.i + 1), 2600);
  }
  function stop() {
    state.playing = false; clearInterval(state.timer);
    $('#play').textContent = '▶'; $('#play').setAttribute('aria-label', 'Play (space)');
  }
  function loadScenario(id, stepNo = 1) {
    stop();
    state.scenario = PW.scenarios.find((s) => s.id === id) || PW.scenarios[0];
    $('#scenario').value = state.scenario.id;
    renderFactsButton();
    go(stepNo - 1);
  }

  function init() {
    if (!PW.scenarios.length) { $('#panel').textContent = 'No scenarios loaded.'; return; }
    drawStatic();
    const sel = $('#scenario');
    PW.scenarios.forEach((s) => sel.append(el('option', { value: s.id }, s.title)));
    sel.addEventListener('change', () => loadScenario(sel.value));
    $('#prev').addEventListener('click', () => { stop(); go(state.i - 1); });
    $('#next').addEventListener('click', () => { stop(); go(state.i + 1); });
    $('#play').addEventListener('click', () => (state.playing ? stop() : play()));
    $('#facts-btn').addEventListener('click', openFacts);
    document.addEventListener('keydown', (e) => {
      if (e.target.closest('select, input, textarea, dialog[open]')) return;
      if (e.key === 'ArrowRight') { stop(); go(state.i + 1); }
      else if (e.key === 'ArrowLeft') { stop(); go(state.i - 1); }
      else if (e.key === 'Home') { stop(); go(0); }
      else if (e.key === 'End') { stop(); go(state.scenario.steps.length - 1); }
      else if (e.key === ' ') { e.preventDefault(); state.playing ? stop() : play(); }
    });
    const fromHash = () => {
      const [, id, n] = (location.hash.match(/^#\/([^/]+)\/(\d+)/) || []);
      if (state.scenario && id === state.scenario.id && n && +n - 1 === state.i) return;
      loadScenario(id, n ? +n : 1);
    };
    addEventListener('hashchange', fromHash);
    fromHash();
  }
  init();
})();
