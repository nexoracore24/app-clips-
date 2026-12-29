// Interfaz sin dependencias. html`` escapa todo valor que no venga de otro html``.
class Raw { constructor(s) { this.s = s; } toString() { return this.s; } }
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const part = (v) => Array.isArray(v) ? v.map(part).join('') : v instanceof Raw ? v.s : v === false ? '' : esc(v);
const html = (s, ...v) => new Raw(s.reduce((a, x, i) => a + x + (i < v.length ? part(v[i]) : ''), ''));
const $ = (q, r = document) => r.querySelector(q), $$ = (q, r = document) => [...r.querySelectorAll(q)];
const view = $('#view');

async function api(path, body, method = body === undefined ? 'GET' : 'POST') {
  const isForm = body instanceof FormData;
  const r = await fetch(`/api/${path}`, { method, headers: { 'x-empire': '1', ...(body !== undefined && !isForm ? { 'content-type': 'application/json' } : {}) }, body: body === undefined ? undefined : isForm ? body : JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  if (r.status === 401 && path !== 'login') { login(); throw new Error('Inicia sesión'); }
  if (!r.ok) throw new Error(d.error ?? `Error ${r.status}`);
  return d;
}
let tt;
const toast = (m) => { const t = $('#toast'); t.textContent = m; t.className = 'on'; clearTimeout(tt); tt = setTimeout(() => { t.className = ''; }, 6000); };

const S = { artists: [], status: null, artist: localStorage.artist ?? '' };
const cur = () => S.artists.find((a) => a.id === S.artist);
const plat = (p) => S.status.platforms.find((x) => x.platform === p);
const fmt = (p, f) => plat(p)?.formats.find((x) => x.id === f)?.label ?? f;
const num = (n) => n === null || n === undefined ? '—' : new Intl.NumberFormat('es').format(n);
const date = (d) => d ? new Date(d).toLocaleString('es', { dateStyle: 'medium', timeStyle: 'short' }) : 'sin fecha';
const localInput = (d) => { const x = new Date(d); return new Date(x - x.getTimezoneOffset() * 60000).toISOString().slice(0, 16); };
const tzName = Intl.DateTimeFormat().resolvedOptions().timeZone;
const STATUS = { draft: ['Borrador', ''], pending_approval: ['Por aprobar', 'warn'], scheduled: ['Programada', ''], publishing: ['Publicando', ''], awaiting_user: ['Termina en TikTok', 'warn'], published: ['Publicada', 'ok'], failed: ['Fallida', 'err'], uncertain: ['Sin confirmar', 'err'], canceled: ['Cancelada', ''] };
const tag = (s) => html`<span class="tag ${STATUS[s][1]}">${STATUS[s][0]}</span>`;
const thumb = (a) => a.kind === 'audio' ? html`<div class="thumb">♪</div>` : html`<img class="thumb" loading="lazy" src="/api/assets/${a.id}/thumb" alt="${a.title}">`;
const q = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v)).toString();

const FIELDS = [['genre', 'Género musical'], ['language', 'Idioma'], ['personality', 'Personalidad', 1], ['biography', 'Biografía', 1], ['voice', 'Voz', 1], ['sound', 'Sonido', 1], ['appearance', 'Apariencia', 1], ['wardrobe', 'Vestuario', 1], ['visual_style', 'Estilo visual', 1], ['visual_prompt', 'Descripción fija para generar su imagen', 1], ['tone', 'Cómo habla en redes', 1], ['themes', 'Temas'], ['avoid', 'Qué evitar']];

// ---------- Páginas
const pages = {
  inicio: ['Inicio', async () => {
    const [todo, notes] = await Promise.all([api(`targets?${q({ status: 'pending_approval,failed,uncertain,awaiting_user', artistId: S.artist })}`), api('notifications')]);
    const missing = S.status.platforms.filter((p) => !p.configured);
    const proposed = S.artists.filter((a) => a.status === 'proposed');
    api('notifications/read', {}).catch(() => {});
    return html`<h1>${cur()?.name ?? 'Todos los artistas'}</h1>
      ${!S.artists.length && html`<div class="card"><h3>Empieza por un artista</h3><p>Trae uno tuyo o deja que la IA invente uno. Puedes tener de los dos a la vez.</p><a href="#artistas">Ir a Artistas</a></div>`}
      ${(missing.length || !S.status.ai || !S.status.https) && html`<div class="note"><b>Falta configurar</b>
        ${missing.length > 0 && html`<p>Redes sin credenciales: ${missing.map((m) => m.label).join(', ')}. <a href="#cuentas">Ver cómo</a></p>`}
        ${!S.status.ai && html`<p>La IA no está conectada (ANTHROPIC_API_KEY). Todo lo manual funciona.</p>`}
        ${!S.status.https && html`<p>PUBLIC_URL no es HTTPS: las redes no podrán conectarse ni descargar tus archivos.</p>`}</div>`}
      ${proposed.length > 0 && html`<h2>Artistas propuestos por la IA</h2><div class="grid">${proposed.map(artistCard)}</div>`}
      <h2>Necesita tu atención</h2>${todo.length ? todo.map(targetCard) : html`<p class="mute">Nada pendiente.</p>`}
      <h2>Avisos</h2>${notes.length ? notes.slice(0, 20).map((n) => html`<div class="card"><div class="row"><span class="tag ${{ error: 'err', warn: 'warn' }[n.level] ?? ''}">${{ error: 'Error', warn: 'Aviso', info: 'Info' }[n.level]}</span><b class="grow">${n.title}</b><span class="mute small">${date(n.created_at)}</span></div>${n.body && html`<p>${n.body}</p>`}</div>`) : html`<p class="mute">Sin avisos.</p>`}`;
  }],
  artistas: ['Artistas', async () => html`<h1>Artistas</h1>
    <div class="grid">
      <form class="card" data-submit="newArtist"><h3>Mi artista</h3><p class="mute small">Ya existe y lo traes tú. Después completas su ficha y subes sus fotos.</p>
        <label>Nombre<input name="name" required maxlength="120"></label><label>Género musical<input name="genre"></label><button class="p">Crear artista</button></form>
      <form class="card" data-submit="invent"><h3>Que lo invente la IA</h3><p class="mute small">Nombre, historia, sonido e imagen. Tú lo apruebas antes de que haga nada.</p>
        <label>Indicaciones (opcional)<textarea name="brief" placeholder="Ej.: cantante de cumbia electrónica, misteriosa, en español"></textarea></label>
        <button class="p" ${S.status.ai ? '' : 'disabled'}>Inventar artista</button>${!S.status.ai && html`<p class="small mute">Requiere ANTHROPIC_API_KEY.</p>`}</form>
    </div><h2>Tu catálogo</h2><div class="grid">${S.artists.map(artistCard)}</div>${!S.artists.length && html`<p class="mute">Todavía no hay artistas.</p>`}`],
  ficha: [null, async (p) => {
    const a = S.artists.find((x) => x.id === p.get('id'));
    if (!a) return html`<p>Artista no encontrado.</p>`;
    const [assets, songs, campaigns] = await Promise.all(['assets', 'songs', 'campaigns'].map((x) => api(`artists/${a.id}/${x}`)));
    const opt = (list, empty) => html`<option value="">${empty}</option>${list.map((x) => html`<option value="${x.id}">${x.title}</option>`)}`;
    return html`<div class="row"><h1 class="grow">${a.name}</h1><span class="tag">${a.origin === 'ai' ? 'Creado por la IA' : 'Creado por ti'}</span></div>
      ${a.status === 'proposed' && html`<div class="note"><p>Propuesta de la IA. Cambia lo que quieras y apruébala.</p><div class="row"><button class="p" data-act="artistStatus" data-id="${a.id}" data-v="active">Aprobar artista</button><button data-act="artistStatus" data-id="${a.id}" data-v="archived">Descartar</button></div></div>`}
      <form class="card" data-submit="saveArtist" data-id="${a.id}"><h3>Identidad</h3>
        <label>Nombre<input name="name" value="${a.name}" required></label>
        ${FIELDS.map(([k, l, big]) => big ? html`<label>${l}<textarea name="${k}">${a.identity[k] ?? ''}</textarea></label>` : html`<label>${l}<input name="${k}" value="${a.identity[k] ?? ''}"></label>`)}
        <label>Zona horaria<input name="timezone" value="${a.timezone}"></label>
        <label>Cuando la IA prepara publicaciones<select name="approval_mode"><option value="manual">Me pide aprobación</option><option value="auto" ${a.approval_mode === 'auto' ? 'selected' : ''}>Las programa sola</option></select></label>
        ${a.playbook.length > 0 && html`<label>Aprendizajes que aplica al escribir (uno por línea)<textarea name="playbook">${a.playbook.join('\n')}</textarea></label>`}
        <button class="p">Guardar</button><p class="mute small">Cada cambio conserva la versión anterior.</p></form>
      <h2>Fotos, vídeos y audio</h2><form class="card" data-submit="upload" data-id="${a.id}"><div class="row">
        <input type="file" name="file" accept="image/*,video/*,audio/*" multiple required aria-label="Archivos"><select name="kind" style="width:auto" aria-label="Tipo de imagen"><option value="photo">Foto</option><option value="reference">Referencia visual</option><option value="cover">Portada</option><option value="logo">Logotipo</option></select><button class="p">Subir</button></div>
        <label class="check"><input type="checkbox" name="ai" checked>Hecho con IA</label></form>
      <div class="assets">${assets.map((x) => html`<figure>${thumb(x)}<figcaption>${x.title}<br><span class="mute">${[x.width && `${x.width}×${x.height}`, x.duration_ms && `${Math.round(x.duration_ms / 1000)} s`].filter(Boolean).join(' · ')}</span><br>
        ${x.kind === 'video' && x.width > x.height && html`<button class="link" data-act="vertical" data-id="${x.id}">Crear versión vertical</button><br>`}<button class="link" data-act="del" data-path="assets/${x.id}" data-ask="¿Borrar este archivo?">Borrar</button></figcaption></figure>`)}</div>
      <h2>Canciones</h2><form class="card" data-submit="add" data-path="artists/${a.id}/songs"><div class="row"><input class="grow" name="title" placeholder="Título" required aria-label="Título"><select name="audio_asset_id" class="grow" aria-label="Audio">${opt(assets.filter((x) => x.kind === 'audio'), 'Sin audio')}</select><select name="cover_asset_id" class="grow" aria-label="Portada">${opt(assets.filter((x) => ['cover', 'photo'].includes(x.kind)), 'Sin portada')}</select></div>
        <label>De qué habla<input name="notes"></label><button>Añadir canción</button></form>${songs.map((s) => html`<div class="card row"><b class="grow">${s.title}</b><button class="link" data-act="del" data-path="songs/${s.id}" data-ask="¿Borrar esta canción?">Borrar</button></div>`)}
      <h2>Campañas</h2><form class="card" data-submit="add" data-path="artists/${a.id}/campaigns"><label>Nombre<input name="name" required></label><label>Objetivo<input name="goal"></label><div class="row"><label class="grow">Desde<input type="date" name="starts_on"></label><label class="grow">Hasta<input type="date" name="ends_on"></label></div><button>Añadir campaña</button></form>${campaigns.map((s) => html`<div class="card row"><div class="grow"><b>${s.name}</b><p class="mute small">${s.goal} ${s.starts_on ?? ''} ${s.ends_on ? `→ ${s.ends_on}` : ''}</p></div><button class="link" data-act="del" data-path="campaigns/${s.id}" data-ask="¿Borrar esta campaña?">Borrar</button></div>`)}
      ${a.status === 'active' && html`<h2>Archivar</h2><button data-act="artistStatus" data-id="${a.id}" data-v="archived" data-ask="Se cancelará todo lo programado de ${a.name}. ¿Archivar?">Archivar artista</button>`}`;
  }],
  publicar: ['Publicar', async () => {
    const a = cur();
    if (!a) return html`<h1>Publicar</h1><p>Elige un artista arriba a la derecha.</p>`;
    if (a.status !== 'active') return html`<h1>Publicar</h1><p>Primero <a href="#ficha?id=${a.id}">aprueba este artista</a>.</p>`;
    const [accounts, assets, songs, campaigns] = await Promise.all([api(`accounts?artistId=${a.id}`), ...['assets', 'songs', 'campaigns'].map((x) => api(`artists/${a.id}/${x}`))]);
    const ok = accounts.filter((x) => x.status === 'connected'), media = assets.filter((x) => x.kind !== 'audio');
    if (!ok.length) return html`<h1>Publicar</h1><p>${a.name} no tiene cuentas conectadas. <a href="#cuentas">Conectar una</a></p>`;
    return html`<h1>Publicar como ${a.name}</h1><form id="composer" data-submit="post">
      <div class="card"><h3>1. Archivos</h3>${media.length ? html`<div class="assets">${media.map((x) => html`<figure><label>${thumb(x)}<input type="checkbox" name="asset" value="${x.id}"> <span class="small">${x.title}</span></label></figure>`)}</div>` : html`<p>Sube fotos o vídeos en <a href="#ficha?id=${a.id}">su ficha</a>.</p>`}
        <label class="check"><input type="checkbox" name="aiLabel" checked>Declarar como contenido hecho con IA. Es obligatorio en las redes si es realista; quítalo solo si no lleva IA.</label></div>
      <div class="card"><h3>2. Dónde</h3>${ok.map((x) => html`<div class="row"><label class="check grow"><input type="checkbox" name="account" value="${x.id}" data-platform="${x.platform}" data-change="targets">${plat(x.platform).label} · ${x.username}</label><select style="width:auto" data-format="${x.id}" data-change="targets" aria-label="Formato">${plat(x.platform).formats.map((f) => html`<option value="${f.id}">${f.label}</option>`)}</select></div>`)}</div>
      <div class="card"><h3>3. Idea</h3><label>Qué quieres contar<textarea name="brief"></textarea></label><div class="row"><label class="grow">Canción<select name="songId"><option value="">Ninguna</option>${songs.map((s) => html`<option value="${s.id}">${s.title}</option>`)}</select></label><label class="grow">Campaña<select name="campaignId"><option value="">Ninguna</option>${campaigns.map((s) => html`<option value="${s.id}">${s.name}</option>`)}</select></label></div>
        <button type="button" data-act="copy" ${S.status.ai ? '' : 'disabled'}>Escribir los textos con IA</button></div>
      <div id="targets"></div>
      <div class="card"><h3>4. Cuándo</h3><label>Fecha y hora (${tzName})<input type="datetime-local" name="at" value="${localInput(Date.now() + 3600000)}"></label>
        <div class="row"><button class="p" name="go" value="schedule">Programar</button><button name="go" value="now">Publicar ahora</button><button name="go" value="draft">Guardar borrador</button></div>
        <details><summary>O que la IA planifique varias: una publicación por archivo</summary><p class="small mute">Empieza el día elegido, una cada N días. ${a.approval_mode === 'manual' ? 'Te pedirá aprobación.' : 'Se programarán solas.'}</p><div class="row"><label>Cada cuántos días<input type="number" name="everyDays" value="1" min="1" max="30"></label><button type="button" data-act="plan" ${S.status.ai ? '' : 'disabled'}>Crear plan</button></div></details></div></form>`;
  }],
  calendario: ['Calendario', async (p) => {
    const [y, m] = (p.get('m') ?? localInput(Date.now()).slice(0, 7)).split('-').map(Number);
    const first = new Date(y, m - 1, 1), start = new Date(y, m - 1, 1 - (first.getDay() + 6) % 7);
    const days = Array.from({ length: 42 }, (_, i) => new Date(start.getFullYear(), start.getMonth(), start.getDate() + i));
    const items = await api(`targets?${q({ artistId: S.artist, from: days[0].toISOString(), to: new Date(start.getFullYear(), start.getMonth(), start.getDate() + 42).toISOString() })}`);
    const nav = (d) => { const x = new Date(y, m - 1 + d, 1); return `#calendario?m=${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}`; };
    return html`<div class="row"><h1 class="grow">${first.toLocaleDateString('es', { month: 'long', year: 'numeric' })}</h1><a class="btn" href="${nav(-1)}">← Anterior</a><a class="btn" href="${nav(1)}">Siguiente →</a></div>
      <div class="cal">${['Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom'].map((d) => html`<div class="dow" style="min-height:0"><b>${d}</b></div>`)}${days.map((d) => {
        const list = items.filter((t) => t.status !== 'canceled' && new Date(t.published_at ?? t.scheduled_at).toDateString() === d.toDateString()).reverse();
        return html`<div class="${d.getMonth() === m - 1 ? '' : 'out'} ${d.toDateString() === new Date().toDateString() ? 'today' : ''} ${list.length ? '' : 'empty'}"><b>${d.toLocaleDateString('es', { day: 'numeric', month: 'short' })}</b>${list.map((t) => html`<a class="${t.status}" href="#publicaciones?id=${t.id}" title="${STATUS[t.status][0]}">${new Date(t.published_at ?? t.scheduled_at).toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit' })} ${plat(t.platform).label} · ${t.artist}</a>`)}</div>`;
      })}</div>`;
  }],
  publicaciones: ['Publicaciones', async (p) => {
    let items = await api(`targets?${q({ artistId: p.get('id') ? '' : S.artist })}`);
    if (p.get('id')) items = items.filter((t) => t.id === p.get('id'));
    return html`<h1>Publicaciones</h1>${p.get('id') && html`<p><a href="#publicaciones">Ver todas</a></p>`}${items.length ? items.map(targetCard) : html`<p class="mute">Todavía no hay publicaciones.</p>`}`;
  }],
  analitica: ['Analítica', async (p) => {
    const by = p.get('by') ?? 'artist', days = p.get('days') ?? '90';
    const [d, recs] = await Promise.all([api(`analytics?${q({ artistId: S.artist, by, days })}`), S.artist ? api(`artists/${S.artist}/recommendations`) : []]);
    const cols = [['Publ.', 'posts'], ['Visualiz.', 'views'], ['Media', 'avg_views'], ['Interacción %', 'engagement'], ['Retención %', 'retention'], ['Comentarios', 'comments'], ['Compartidos', 'shares']];
    const last = Object.values(Object.groupBy(d.followers, (f) => f.account_id)).map((l) => ({ ...l.at(-1), diff: l.at(-1).followers - l[0].followers, days: l.length }));
    return html`<h1>Analítica</h1><p class="mute">Datos oficiales de cada red. «—» significa que la red no da ese dato o aún no ha llegado.</p>
      <div class="row"><label>Comparar por<select data-change="by">${[['artist', 'Artista'], ['song', 'Canción'], ['platform', 'Red'], ['format', 'Formato'], ['hour', 'Hora']].map(([k, l]) => html`<option value="${k}" ${k === by ? 'selected' : ''}>${l}</option>`)}</select></label><label>Periodo<select data-change="days">${[7, 30, 90, 365].map((n) => html`<option value="${n}" ${String(n) === days ? 'selected' : ''}>${n} días</option>`)}</select></label></div>
      ${d.groups.length ? html`<div class="card scroll"><table><thead><tr><th></th>${cols.map(([l]) => html`<th class="n">${l}</th>`)}</tr></thead><tbody>${d.groups.map((g) => html`<tr><td>${by === 'platform' ? plat(g.name)?.label : g.name}</td>${cols.map(([, k]) => html`<td class="n">${num(g[k])}</td>`)}</tr>`)}</tbody></table></div>` : html`<p>Aún no hay publicaciones en este periodo.</p>`}
      <h2>Seguidores</h2>${last.length ? html`<div class="grid">${last.map((f) => html`<div class="card"><b>${plat(f.platform).label} · ${f.username}</b><p>${num(f.followers)} ${f.days > 1 && html`<span class="mute">(${f.diff >= 0 ? '+' : ''}${num(f.diff)} en el periodo)</span>`}</p></div>`)}</div>` : html`<p class="mute">Sin datos todavía.</p>`}
      <h2>Recomendaciones</h2>${S.artist ? html`<button data-act="recommend" ${S.status.ai ? '' : 'disabled'}>Analizar resultados</button>${recs.map((r) => html`<div class="card" style="margin-top:12px"><h3>${r.title}</h3><p>${r.evidence}</p><p class="mute">Regla: ${r.rule}</p>${r.status === 'open' ? html`<div class="row"><button class="p" data-act="rec" data-id="${r.id}" data-v="apply">Aplicar desde ahora</button><button data-act="rec" data-id="${r.id}" data-v="dismiss">Descartar</button></div>` : html`<span class="tag ok">Aplicada</span>`}</div>`)}` : html`<p class="mute">Elige un artista para ver sus recomendaciones.</p>`}
      <h2>Mejores publicaciones</h2>${d.posts.filter((x) => x.views !== null).slice(0, 10).map((x) => html`<div class="card"><div class="row"><b class="grow">${plat(x.platform).label} · ${x.artist}</b><span>${num(x.views)} visualizaciones</span></div><p class="small">${(x.title || x.caption).slice(0, 140)}</p><p class="mute small">${num(x.likes)} me gusta · ${num(x.comments)} comentarios · ${num(x.shares)} compartidos · retención ${num(x.retention_pct)} % · dato de ${date(x.captured_at)}</p>${x.external_url && html`<a href="${x.external_url}" target="_blank" rel="noopener">Ver</a>`}</div>`)}`;
  }],
  cuentas: ['Cuentas', async (p) => {
    const accounts = await api(`accounts?${q({ artistId: S.artist })}`);
    const pick = p.get('choose') && await api(`oauth/${encodeURIComponent(p.get('choose'))}`).catch((e) => { toast(e.message); return null; });
    return html`<h1>Cuentas</h1>${p.get('msg') && html`<div class="note">${p.get('msg')}</div>`}
      ${pick && html`<div class="note"><b>¿Cuál es la de este artista?</b><div class="row">${pick.profiles.map((x) => html`<button data-act="choose" data-state="${p.get('choose')}" data-id="${x.externalId}">${x.username}</button>`)}</div></div>`}
      ${accounts.map((x) => html`<div class="card row"><div class="grow"><b>${plat(x.platform).label} · ${x.username}</b><p class="mute small">${x.artist} · ${num(x.followers)} seguidores · ${x.published_24h} publicadas en 24 h</p>${x.status_detail && html`<p class="small">${x.status_detail}</p>`}</div>${x.status === 'connected' ? html`<span class="tag ok">Conectada</span>` : html`<span class="tag err">Reconectar</span>`}<button data-act="del" data-path="accounts/${x.id}" data-ask="Se cancelará lo programado en esta cuenta. ¿Desconectar?">Desconectar</button></div>`)}
      <h2>Conectar ${cur() ? `para ${cur().name}` : ''}</h2>${!S.artist && html`<p class="mute">Elige un artista arriba para conectar sus cuentas.</p>`}
      <div class="grid">${S.status.platforms.map((k) => html`<div class="card"><h3>${k.label}</h3>${k.configured ? html`<button class="p" data-act="connect" data-p="${k.platform}" ${S.artist ? '' : 'disabled'}>Conectar ${k.label}</button>` : html`<p class="small">Sin configurar. Define <code>${k.env.join(' y ')}</code> y registra esta dirección de retorno:</p><p class="small"><code style="overflow-wrap:anywhere">${k.redirectUri}</code></p>`}
        <details><summary>Qué no permite y alternativas</summary>${k.limitations.map((l) => html`<p class="small"><b>${l.limit}</b><br>${l.alternative}</p>`)}</details></div>`)}</div>`;
  }],
  motor: ['Motor', async () => { const jobs = await api('jobs'); const n = { publish: 'Publicar', metrics: 'Estadísticas', account_sync: 'Seguidores', plan: 'Plan con IA', recommend: 'Recomendaciones', vertical: 'Versión vertical' }, st = { queued: 'En cola', running: 'En marcha', done: 'Hecho', dead: 'Fallido' };
    return html`<h1>Motor</h1><p class="mute">Últimos trabajos de la cola.</p><div class="card scroll"><table><thead><tr><th>Trabajo</th><th>Estado</th><th>Próximo o último</th><th class="n">Intentos</th><th>Último error</th></tr></thead><tbody>${jobs.map((j) => html`<tr><td>${n[j.type] ?? j.type}</td><td>${st[j.status]}</td><td>${date(j.status === 'queued' ? j.run_at : j.updated_at)}</td><td class="n">${j.attempts}/${j.max_attempts}</td><td class="small">${j.last_error}</td></tr>`)}</tbody></table></div><button data-act="logout">Cerrar sesión</button>`; }],
};

const artistCard = (a) => html`<div class="card row top">${a.photo_id ? html`<img class="thumb" src="/api/assets/${a.photo_id}/thumb" alt="">` : html`<div class="thumb">${a.name[0]}</div>`}<div class="grow"><h3><a href="#ficha?id=${a.id}">${a.name}</a></h3><p class="small mute">${a.identity.genre || 'Sin género'} · ${a.accounts} cuentas · ${a.songs} canciones</p><div class="row"><span class="tag">${a.origin === 'ai' ? 'IA' : 'Tuyo'}</span>${a.status === 'proposed' && html`<span class="tag warn">Por aprobar</span>`}${a.approval_mode === 'auto' && html`<span class="tag">Automático</span>`}</div></div></div>`;

function targetCard(t) {
  const b = (act, l, p) => html`<button class="${p ? 'p' : ''}" data-act="target" data-id="${t.id}" data-v="${act}">${l}</button>`;
  const editable = ['draft', 'pending_approval', 'scheduled', 'failed', 'canceled'].includes(t.status), full = [t.caption, t.hashtags.map((h) => `#${h.replace(/^#/, '')}`).join(' ')].filter(Boolean).join('\n\n');
  return html`<div class="card"><div class="row"><b class="grow">${plat(t.platform).label} · ${t.username} · ${fmt(t.platform, t.format)}</b>${tag(t.status)}</div>
    <p class="mute small">${t.artist} · ${date(t.published_at ?? t.scheduled_at)}${t.created_by === 'ai' ? ' · propuesta por la IA' : ''}${t.campaign ? ` · ${t.campaign}` : ''}</p>
    ${t.error_message && ['failed', 'uncertain'].includes(t.status) && html`<div class="note err"><b>${t.error_message}</b><p>${t.error_hint}</p></div>`}
    <div class="row top">${(t.assets ?? []).slice(0, 4).map(thumb)}<div class="grow">${t.title && html`<b>${t.title}</b>`}<p class="text small" data-text>${full}</p></div></div>
    <div class="row">${t.status === 'pending_approval' && b('approve', 'Aprobar', 1)}${t.status === 'uncertain' && html`${b('published', 'Sí, se publicó')}${b('not-published', 'No se publicó: reintentar')}`}${t.status === 'awaiting_user' && html`<button class="p" data-act="clip">Copiar texto</button>`}
      ${editable && b('now', t.status === 'failed' ? 'Reintentar ahora' : 'Publicar ahora')}${editable && t.status !== 'canceled' && b('cancel', 'Cancelar')}${t.status === 'awaiting_user' && b('cancel', 'Dejar de esperar')}
      ${t.external_url && html`<a href="${t.external_url}" target="_blank" rel="noopener">Ver en ${plat(t.platform).label}</a>`}</div>
    ${editable && html`<details><summary>Editar</summary><form data-submit="edit" data-id="${t.id}">${plat(t.platform).titleMax > 0 && html`<label>Título<input name="title" value="${t.title}"></label>`}<label>Texto<textarea name="caption">${t.caption}</textarea></label><label>Hashtags<input name="hashtags" value="${t.hashtags.join(' ')}"></label><label>Fecha y hora<input type="datetime-local" name="at" value="${t.scheduled_at ? localInput(t.scheduled_at) : ''}"></label><button>Guardar</button></form></details>`}
    <details data-events="${t.id}"><summary>Historial</summary><div class="small"></div></details></div>`;
}

// ---------- Redactor
const chosen = () => $$('[name=account]:checked').map((i) => ({ accountId: i.value, platform: i.dataset.platform, format: $(`[data-format="${i.value}"]`).value }));
const tags = (s) => (s ?? '').split(/[\s,]+/).map((x) => x.replace(/^#+/, '')).filter(Boolean);
async function drawTargets() {
  const box = $('#targets'), old = Object.fromEntries($$('[data-target]', box).map((e) => [e.dataset.target, { el: e, key: e.dataset.key }]));
  const next = [];
  for (const t of chosen()) {
    const key = `${t.platform}:${t.format}`;
    if (old[t.accountId]?.key === key) { next.push(old[t.accountId].el); continue; }
    const k = plat(t.platform), d = document.createElement('div');
    d.className = 'card'; Object.assign(d.dataset, { target: t.accountId, key });
    let extra = html``;
    if (t.platform === 'youtube') extra = html`<label>Quién puede verlo<select data-o="privacy"><option value="public">Público</option><option value="unlisted">Oculto</option><option value="private">Privado</option></select></label>`;
    if (key === 'tiktok:draft') extra = html`<p class="small mute">El vídeo llega a tu app de TikTok. El texto se pega allí: te lo dejaremos listo para copiar.</p>`;
    if (key === 'tiktok:direct') {
      try {
        const i = await api(`accounts/${t.accountId}/tiktok`), L = { PUBLIC_TO_EVERYONE: 'Todo el mundo', MUTUAL_FOLLOW_FRIENDS: 'Amigos', FOLLOWER_OF_CREATOR: 'Seguidores', SELF_ONLY: 'Solo yo' };
        extra = html`<p class="small">Se publicará como <b>${i.creator_nickname}</b>.</p><label>Quién puede verlo<select data-o="privacy"><option value="">Elige…</option>${i.privacy_level_options.map((o) => html`<option value="${o}">${L[o] ?? o}</option>`)}</select></label>
          ${[['allowComment', 'Permitir comentarios', i.comment_disabled], ['allowDuet', 'Permitir dúo', i.duet_disabled], ['allowStitch', 'Permitir pegar', i.stitch_disabled], ['promotesOwnBrand', 'Promociona tu propia marca'], ['paidPartnership', 'Es una colaboración pagada con otra marca']].map(([o, l, off]) => html`<label class="check"><input type="checkbox" data-o="${o}" ${off ? 'disabled' : ''}>${l}</label>`)}
          <label class="check"><input type="checkbox" data-o="musicConsent"><span>Al publicar, acepto la <a href="https://www.tiktok.com/legal/page/global/music-usage-confirmation/en" target="_blank" rel="noopener">confirmación de uso de música de TikTok</a>. Si es una colaboración pagada, también su <a href="https://www.tiktok.com/legal/page/global/bc-policy/en" target="_blank" rel="noopener">política de contenido de marca</a>.</span></label>`;
      } catch (e) { extra = html`<div class="note err">${e.message}</div>`; }
    }
    d.innerHTML = html`<h3>${k.label} · ${fmt(t.platform, t.format)}</h3>${k.titleMax > 0 && html`<label>Título<input data-f="title" maxlength="${k.titleMax}"></label>`}<label>Texto (máx. ${k.captionMax})<textarea data-f="caption"></textarea></label><label>Hashtags<input data-f="hashtags" placeholder="cumbia nuevamusica"></label>${extra}`.s;
    next.push(d);
  }
  box.replaceChildren(...next);
}
const readTargets = (at) => $$('[data-target]').map((e) => ({ accountId: e.dataset.target, format: e.dataset.key.split(':')[1], title: $('[data-f=title]', e)?.value ?? '', caption: $('[data-f=caption]', e).value, hashtags: tags($('[data-f=hashtags]', e).value),
  options: Object.fromEntries($$('[data-o]', e).map((i) => [i.dataset.o, i.type === 'checkbox' ? i.checked : i.value]).filter(([, v]) => v !== '')), scheduledAt: at }));
const composer = () => { const f = $('#composer'), d = new FormData(f); return { artistId: S.artist, assetIds: d.getAll('asset'), brief: d.get('brief'), songId: d.get('songId') || null, campaignId: d.get('campaignId') || null, aiLabel: d.has('aiLabel'), at: d.get('at'), everyDays: Number(d.get('everyDays')) }; };

// ---------- Acciones
const acts = {
  async artistStatus(d) { await api(`artists/${d.id}`, { status: d.v }, 'PATCH'); await load(); location.hash = '#artistas'; },
  async vertical(d) { await api(`assets/${d.id}/vertical`, {}); toast('Creando la versión vertical. Te avisaremos en Inicio.'); return false; },
  async del(d) { await api(d.path, undefined, 'DELETE'); await load(); },
  async connect(d) { location.href = (await api('accounts/connect', { platform: d.p, artistId: S.artist })).url; return false; },
  async choose(d) { await api(`oauth/${encodeURIComponent(d.state)}`, { externalId: d.id }); location.hash = '#cuentas'; },
  async target(d) { await api(`targets/${d.id}/${d.v}`, {}); toast('Hecho.'); },
  async clip(d, el) { await navigator.clipboard.writeText($('[data-text]', el.closest('.card')).textContent); toast('Texto copiado.'); return false; },
  async recommend() { await api(`artists/${S.artist}/recommendations`, {}); },
  async rec(d) { await api(`recommendations/${d.id}/${d.v}`, {}); await load(); },
  async logout() { await api('logout', {}); login(); return false; },
  async copy() {
    const c = composer(), t = chosen(); if (!t.length) throw new Error('Elige al menos una cuenta.');
    const uniq = [...new Map(t.map((x) => [`${x.platform}:${x.format}`, { platform: x.platform, format: x.format }])).values()];
    const v = await api('copy', { artistId: c.artistId, brief: c.brief, songId: c.songId, assetIds: c.assetIds, targets: uniq });
    for (const e of $$('[data-target]')) { const x = v.find((y) => y.key === e.dataset.key); if ($('[data-f=title]', e)) $('[data-f=title]', e).value = x.title; $('[data-f=caption]', e).value = x.caption; $('[data-f=hashtags]', e).value = x.hashtags.join(' '); }
    toast('Textos listos. Revísalos antes de publicar.'); return false;
  },
  async plan() {
    const c = composer(), t = chosen(); if (!t.length || !c.assetIds.length) throw new Error('Elige archivos y al menos una cuenta.');
    await api(`artists/${S.artist}/plan`, { assetIds: c.assetIds, targets: t, from: c.at.slice(0, 10), hour: Number(c.at.slice(11, 13)), everyDays: c.everyDays, brief: c.brief, songId: c.songId, campaignId: c.campaignId });
    toast('La IA está preparando el plan. Te avisaremos en Inicio.'); return false;
  },
};
const submits = {
  async login(f) { await api('login', { password: f.get('password') }); await load(); $('#top').hidden = false; },
  async newArtist(f) { const a = await api('artists', { name: f.get('name'), identity: { genre: f.get('genre') }, timezone: tzName }); await load(); setArtist(a.id); location.hash = `#ficha?id=${a.id}`; },
  async invent(f) { toast('Inventando el artista…'); const a = await api('artists/invent', { brief: f.get('brief'), timezone: tzName }); await load(); location.hash = `#ficha?id=${a.id}`; },
  async saveArtist(f, d) { const o = Object.fromEntries(f); await api(`artists/${d.id}`, { name: o.name, timezone: o.timezone, approval_mode: o.approval_mode, identity: Object.fromEntries(FIELDS.map(([k]) => [k, o[k]])), ...(o.playbook !== undefined ? { playbook: o.playbook.split('\n').map((x) => x.trim()).filter(Boolean) } : {}) }, 'PATCH'); await load(); toast('Guardado.'); },
  async upload(f, d) { const files = f.getAll('file'); for (const [i, x] of files.entries()) { toast(`Subiendo ${i + 1} de ${files.length}…`); const b = new FormData(); b.set('file', x); await api(`artists/${d.id}/assets?${q({ kind: f.get('kind'), ai: f.has('ai') ? '1' : '0' })}`, b); } await load(); toast('Subido.'); },
  async add(f, d) { await api(d.path, Object.fromEntries([...f].filter(([, v]) => v))); await load(); },
  async edit(f, d) { await api(`targets/${d.id}`, { ...(f.has('title') ? { title: f.get('title') } : {}), caption: f.get('caption'), hashtags: tags(f.get('hashtags')), ...(f.get('at') ? { scheduledAt: new Date(f.get('at')).toISOString() } : {}) }, 'PATCH'); toast('Guardado.'); },
  async post(_f, _d, go) {
    const { at, everyDays: _e, ...c } = composer(), when = go === 'now' ? new Date() : new Date(at);
    if (go === 'schedule' && when < new Date()) throw new Error('Esa hora ya ha pasado.');
    await api('posts', { ...c, action: go === 'draft' ? 'draft' : 'schedule', targets: readTargets(when.toISOString()) });
    toast({ now: 'En cola: se publica en unos segundos.', schedule: 'Programada.', draft: 'Borrador guardado.' }[go]); location.hash = '#publicaciones';
  },
};

async function perform(btn, fn) {
  if (btn) btn.disabled = true;
  try { if (await fn() !== false) await render(); } catch (e) { toast(e.message); } finally { if (btn) btn.disabled = false; }
}
document.addEventListener('click', (e) => { const el = e.target.closest('[data-act]'); if (!el || (el.dataset.ask && !confirm(el.dataset.ask))) return; perform(el, () => acts[el.dataset.act](el.dataset, el)); });
document.addEventListener('submit', (e) => { const f = e.target; if (!f.dataset.submit) return; e.preventDefault(); const b = e.submitter; perform(b, () => submits[f.dataset.submit](new FormData(f), f.dataset, b?.value)); });
document.addEventListener('change', (e) => {
  const c = e.target.dataset.change; if (c === 'targets') drawTargets().catch((x) => toast(x.message));
  if (c === 'by' || c === 'days') { const [h, p] = location.hash.split('?'), u = new URLSearchParams(p); u.set(c, e.target.value); location.hash = `${h}?${u}`; }
  if (e.target.id === 'artist') { setArtist(e.target.value); render(); }
});
document.addEventListener('toggle', async (e) => { const id = e.target.dataset?.events; if (!id || !e.target.open) return; const ev = await api(`targets/${id}/events`).catch(() => []); $('div', e.target).innerHTML = html`${ev.map((x) => html`<p>${date(x.created_at)} · <b>${x.event.replaceAll('_', ' ')}</b> ${x.detail}</p>`)}`.s; }, true);

function setArtist(id) { S.artist = id; localStorage.artist = id; $('#artist').value = id; }
async function load() {
  [S.status, S.artists] = await Promise.all([api('status'), api('artists')]);
  if (S.artist && !cur()) S.artist = localStorage.artist = '';
  $('#artist').innerHTML = html`<option value="">Todos los artistas</option>${S.artists.map((a) => html`<option value="${a.id}">${a.name}</option>`)}`.s; $('#artist').value = S.artist;
}
let turn = 0;
async function render() {
  if (!S.status) return;
  const my = ++turn, [name, p] = (location.hash.slice(1) || 'inicio').split('?'), page = Object.hasOwn(pages, name) ? name : 'inicio';
  $('#nav').innerHTML = html`${Object.entries(pages).filter(([, v]) => v[0]).map(([k, v]) => html`<a href="#${k}" class="${k === page ? 'on' : ''}">${v[0]}${k === 'inicio' && S.status.unread ? ` (${S.status.unread})` : ''}</a>`)}`.s;
  try { const out = await pages[page][1](new URLSearchParams(p)); if (my === turn) view.innerHTML = out.s; } catch (e) { if (S.status && my === turn) view.innerHTML = html`<div class="note err">${e.message}</div>`.s; }
}
function login() { S.status = null; turn++; $('#top').hidden = true; view.innerHTML = html`<form class="card" data-submit="login" style="max-width:360px;margin:12vh auto"><h1>AI MUSIC EMPIRE</h1><label>Contraseña<input type="password" name="password" required autocomplete="current-password"></label><button class="p">Entrar</button></form>`.s; }
addEventListener('hashchange', () => { scrollTo(0, 0); render(); });
load().then(() => { $('#top').hidden = false; return render(); }).catch(() => {});
