#!/usr/bin/env bash
set -euo pipefail
umask 077
dir=$(mktemp -d "$HOME/lumio-viking.XXXXXXXX")
cd "$dir"
echo "Sauvegarde dans $dir"
docker cp lumio:/app/server.js original.js
grep -m1 '^const VERSION =' original.js || true
cp original.js server.js
if ! grep -q 'async function vikingFiles(' server.js; then
  command -v patch >/dev/null || { echo "Installe patch avec sudo apt install patch"; exit 1; }
  patch -F0 --forward --batch server.js <<'PATCH' || { echo "Conflit, Lumio reste intact."; exit 1; }
--- server.js
+++ server.js
@@ -3193,5 +3193,88 @@
   }
 }
+// Le hash utilisateur autorise aussi des suppressions. Ne jamais le renvoyer au navigateur.
+async function vikingFiles(input) {
+  let user = (process.env.VIKINGFILE_USER_HASH || '').trim();
+  if (!user) {
+    try { user = (await fs.promises.readFile(path.join(DATA_DIR, '.vikingfile-user'), 'utf8')).trim(); }
+    catch (e) { if (e.code !== 'ENOENT') throw new HttpError(500, 'Impossible de lire la configuration VikingFile.'); }
+  }
+  if (!user) throw new HttpError(400, 'Configure le hash VikingFile sur le serveur Lumio.');
+  const page = Number(input.page ?? 1);
+  const folder = String(input.path || '').trim();
+  if (!Number.isSafeInteger(page) || page < 1 || folder.length > 1024)
+    throw new HttpError(400, 'Page ou dossier incorrect.');
+  const body = new URLSearchParams({ user, page: String(page) });
+  if (folder) body.set('path', folder);
+  try {
+    const r = await fetch('https://vikingfile.com/api/list-files', {
+      method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(15000)
+    });
+    if (!r.ok) throw new Error();
+    const data = await r.json();
+    if (!Array.isArray(data.files) || data.error) throw new Error();
+    const files = data.files.filter(f => f && typeof f.hash === 'string' && /^[a-zA-Z0-9_-]+$/.test(f.hash) && f.hash !== user)
+      .map(f => ({ name: String(f.name || 'Fichier').replaceAll(user, '…'), size: Number(f.size) || 0, url: 'https://vikingfile.com/f/' + f.hash }));
+    return { files, page, more: Number(data.maxPages) > page };
+  } catch {
+    throw new HttpError(502, 'Liste VikingFile indisponible. Vérifie le hash du compte ou réessaie plus tard.');
+  }
+}
+
+const isVikingFile = (link) => /(^|\.)vikingfile\.com\.?$/i.test(linkHost(link));
+const downloadLabel = (link) => isVikingFile(link) ? 'VikingFile' : String(link || '').slice(0, 120);
+
+// Un lien direct peut être signé et à usage unique. Conserver le flux dès le premier GET.
+async function openVikingFile(link, job) {
+  let url = new URL(link);
+  const share = /^(www\.)?vikingfile\.com$/i.test(url.hostname) && /^\/f\/[a-z0-9_-]+\/?$/i.test(url.pathname)
+    && !url.search && !url.hash && !url.username && !url.password && !url.port;
+  const ctrl = new AbortController();
+  job.abort = () => ctrl.abort();
+  const timer = setTimeout(job.abort, 20000);
+  let opened = false;
+  try {
+    for (let hop = 0; hop <= 5; hop++) {
+      if (url.protocol !== 'https:' || url.port || url.username || url.password || !isVikingFile(url))
+        throw new Error('VikingFile refuse ce lien ou cette redirection. Utilise un lien HTTPS VikingFile.');
+      const r = await fetch(url, { signal: ctrl.signal, redirect: 'manual' });
+      if ([301, 302, 303, 307, 308].includes(r.status) && r.headers.has('location')) {
+        await r.body?.cancel();
+        url = new URL(r.headers.get('location'), url);
+        continue;
+      }
+      const type = r.headers.get('content-type') || '';
+      const disp = r.headers.get('content-disposition') || '';
+      const size = Number(r.headers.get('content-length')) || 0;
+      if (r.status !== 200 || !r.body || /html|json|xml/i.test(type) ||
+          (!/attachment/i.test(disp) && (!type || /^text\//i.test(type))) ||
+          (r.headers.has('content-length') && !size)) {
+        if (share) return null;
+        throw new Error('VikingFile ne renvoie pas de fichier. Copie un nouveau lien de téléchargement direct.');
+      }
+      const filename = disp.match(/filename\*\s*=\s*UTF-8'[^']*'([^;]+)/i)?.[1]
+        || disp.match(/filename\s*=\s*"?([^";]+)/i)?.[1];
+      const leaf = url.pathname.split('/').pop();
+      let name = filename || (/\.\w{1,8}$/.test(leaf) ? leaf : 'fichier-vikingfile');
+      try { name = decodeURIComponent(name); } catch {}
+      name = path.basename(name.replace(/\\/g, '/')).replace(/[\x00-\x1f\x7f]/g, '').trim();
+      if (!name || /^\.+$/.test(name)) name = 'fichier-vikingfile';
+      job.src = 'lien';
+      opened = true;
+      return { name, size, response: r };
+    }
+    throw new Error('VikingFile a renvoyé trop de redirections.');
+  } finally {
+    clearTimeout(timer);
+    if (!opened) ctrl.abort();
+  }
+}
+
 async function unlockLink(link, job) {
+  if (job.manual && isVikingFile(link)) {
+    const file = await openVikingFile(link, job);
+    if (file) return file;
+    if (job.cancelled) throw new Error('Téléchargement annulé');
+  }
   const host = linkHost(link);
   const errs = [];
@@ -3216,8 +3299,9 @@
   }
   // Lien direct vers un fichier (pas une page web) : pris tel quel
-  if (job.manual && !job.cancelled && /^https?:\/\//i.test(link)) {
+  if (job.manual && !job.cancelled && !tbFirst && /^https?:\/\//i.test(link)) {
     const r = await directLink(link).catch(() => null);
     if (r) { job.src = 'lien'; return r; }
   }
+  if (tbFirst && job.manual) throw new HttpError(502, [...errs, 'VikingFile affiche une page. Colle le lien direct du fichier.'].join(' · '));
   if (!tries.length) throw new HttpError(400, 'Aucun service de débridage configuré (AllDebrid ou TorBox)');
   throw new HttpError(502, `${errs.join(' · ')}${host ? ` (hébergeur : ${host})` : ''}`);
@@ -5214,21 +5298,21 @@
 const downloads = [];
 
-async function downloadTo(url, dest, job) {
+async function downloadTo(url, dest, job, response) {
   await fs.promises.mkdir(path.dirname(dest), { recursive: true });
   const part = `${dest}.part`;
-  const ctrl = new AbortController();
-  job.abort = () => ctrl.abort();
-  const r = await fetch(url, { signal: ctrl.signal });
+  let r = response;
+  if (!r) {
+    const ctrl = new AbortController();
+    job.abort = () => ctrl.abort();
+    r = await fetch(url, { signal: ctrl.signal });
+  }
   if (!r.ok || !r.body) throw new Error(`Téléchargement : HTTP ${r.status}`);
   if (!job.size) job.size = Number(r.headers.get('content-length')) || 0;
-  const out = fs.createWriteStream(part);
+  const start = job.done;
   let last = Date.now();
   let lastBytes = job.done;
-  const reader = r.body.getReader();
-  try {
-    for (;;) {
-      const { done, value } = await reader.read();
-      if (done) break;
-      if (!out.write(Buffer.from(value))) await new Promise((res) => out.once('drain', res));
+  await require('node:stream/promises').pipeline(r.body, async function* (source) {
+    for await (const value of source) {
+      yield value;
       job.done += value.length;
       const now = Date.now();
@@ -5239,7 +5323,8 @@
       }
     }
-  } finally {
-    await new Promise((res) => out.end(res));
-  }
+  }, fs.createWriteStream(part));
+  const expected = Number(r.headers.get('content-length'));
+  if (response && expected && !r.headers.has('content-encoding') && job.done - start !== expected)
+    throw new Error('Fichier VikingFile incomplet. Relance le téléchargement.');
   await fs.promises.rename(part, dest);
 }
@@ -5387,5 +5472,5 @@
 }
 async function runDownload(job) {
-  if (!job.quiet) notify({ title: '⬇️ Téléchargement AllDebrid lancé', message: job.name || job.link.slice(0, 120), tags: ['arrow_down'], click: 'lumio://downloads' });
+  if (!job.quiet) notify({ title: '⬇️ Téléchargement lancé', message: job.name || downloadLabel(job.link), tags: ['arrow_down'], click: 'lumio://downloads' });
   try {
     const { full } = safePath(job.root, job.folder);
@@ -5467,5 +5552,5 @@
       }
       job.current = path.basename(rel);
-      await downloadTo(u.url, path.join(full, rel), job);
+      await downloadTo(u.url, path.join(full, rel), job, u.response);
       (job.written = job.written || []).push(path.join(full, rel));
     }
@@ -5482,4 +5567,6 @@
     job.status = job.cancelled ? 'cancelled' : 'error';
     job.error = String((e && e.message) || e);
+  } finally {
+    if (job.manual && isVikingFile(job.link)) job.abort?.();
   }
 }
@@ -5699,5 +5786,11 @@
 <header><img src="/dl/lumio/icon.png" alt=""><h1>Téléchargements</h1><button id="out">Se déconnecter</button></header>
 <div class="cols"><section class="panel"><h2>Nouveau téléchargement</h2>
+<details id="vfAccount" style="margin:12px 0"><summary style="cursor:pointer;color:#8dbbff">Mes fichiers VikingFile</summary>
+<p class="dim">Ouvre un fichier sur VikingFile avec ton compte connecté. Pour le télécharger sur Lumio, colle ici un lien direct utilisable sans session.</p>
+<form id="vfForm" class="row"><input id="vfPath" aria-label="Dossier VikingFile" placeholder="Dossier VikingFile (facultatif)" style="flex:1;min-width:0"><button>Afficher</button></form>
+<p id="vfMsg" role="status" class="dim"></p><div id="vfList" style="max-height:270px;overflow:auto"></div>
+<div class="row"><button id="vfPrev" type="button" hidden>Précédent</button><button id="vfNext" type="button" hidden>Suivant</button></div></details>
 <textarea id="links" aria-label="Liens" placeholder="Colle tes liens ici, un par ligne : magnet, VikingFile et autres hébergeurs, lien direct vers un fichier"></textarea>
+<div id="vikingHint" role="status" hidden style="margin-top:10px;padding:12px;border-radius:12px;background:#142339;color:#bedaff;line-height:1.45"><strong>VikingFile</strong><br><span id="vikingText"></span></div>
 <div id="lpwr" class="x"><input id="lpw" type="text" aria-label="Mot de passe des liens" placeholder="Mot de passe des liens, s’il y en a un" autocomplete="off" autocapitalize="none" spellcheck="false"></div>
 <button id="drop" type="button">Glisse des fichiers .torrent ici, ou clique pour les choisir</button><input id="file" type="file" accept=".torrent" multiple hidden>
@@ -5721,8 +5814,38 @@
 function left(s){if(!isFinite(s)||s<=0)return '';if(s>604800)return 'durée inconnue';if(s<60)return Math.ceil(s)+' s restantes';if(s<3600)return Math.round(s/60)+' min restantes';return Math.floor(s/3600)+' h '+String(Math.floor(s%3600/60)).padStart(2,'0')+' restantes'}
 function say(t,bad){$('msg').textContent=t;$('msg').className=bad?'bad':'ok'}
-function logout(m){token=null;store.set(KEY,null);clearTimeout(timer);$('app').hidden=true;$('login').hidden=false;$('lmsg').textContent=m||'';$('u').focus()}
+function logout(m){clearViking();$('vfAccount').open=false;$('vfPath').value='';token=null;store.set(KEY,null);clearTimeout(timer);$('app').hidden=true;$('login').hidden=false;$('lmsg').textContent=m||'';$('u').focus()}
 function api(method,url,body){var asked=token;return fetch(url,{method:method,headers:Object.assign({'X-Jellyfin-Token':token||''},body?{'Content-Type':'application/json'}:{}),body:body?JSON.stringify(body):undefined}).then(function(r){return r.json().catch(function(){return {}}).then(function(j){
  if(r.status===401&&asked===token){logout('Session terminée : reconnecte-toi.')}
  if(!r.ok)throw new Error(j.error||('Le serveur a répondu '+r.status));return j})},function(){throw new Error('Serveur Lumio injoignable')})}
+var vfSeq=0,vfPage=1,vfPath='';
+function clearViking(){
+ vfSeq++;$('vfList').replaceChildren();$('vfMsg').textContent='';$('vfNext').hidden=$('vfPrev').hidden=true
+}
+function listViking(page,dir){
+ clearViking();var id=vfSeq;$('vfMsg').textContent='Chargement…';
+ api('POST','/api/downloads/vikingfile/files',{page:page,path:dir}).then(function(r){
+  if(id!==vfSeq)return;
+  vfPage=r.page;vfPath=dir;
+  $('vfMsg').textContent=r.files.length?'Page '+vfPage+' · Ouvrir sur VikingFile':'Aucun fichier dans ce dossier.';
+  r.files.forEach(function(f){
+   var a=el('a','',f.name+' · '+size(f.size));a.href=f.url;a.target='_blank';a.rel='noopener noreferrer';
+   a.style.cssText='display:block;color:#8dbbff;padding:10px 0;overflow-wrap:anywhere';$('vfList').append(a)
+  });
+  $('vfPrev').hidden=vfPage<=1;$('vfNext').hidden=!r.more;
+ }).catch(function(e){if(id===vfSeq)$('vfMsg').textContent=e.message})
+}
+$('vfAccount').ontoggle=function(){if(this.open&&token)listViking(1,$('vfPath').value);else clearViking()};
+$('vfForm').onsubmit=function(e){e.preventDefault();listViking(1,$('vfPath').value)};
+$('vfNext').onclick=function(){listViking(vfPage+1,vfPath)};
+$('vfPrev').onclick=function(){listViking(vfPage-1,vfPath)};
+function showViking(){
+ var links=$('links').value.trim().split(/\s+/),vf=links.filter(function(x){
+  try{return /(^|\.)vikingfile\.com\.?$/i.test(new URL(x).hostname)}catch(e){return false}
+ });
+ $('vikingHint').hidden=!vf.length;
+ $('vikingText').textContent=!vf.length?'':vf.some(function(x){return !/^https:\/\//i.test(x)})?'Utilise un lien HTTPS VikingFile.':
+  'Lumio essaie le téléchargement direct depuis le serveur, sans passer par qBittorrent. Seules les pages de partage classiques peuvent ensuite passer par TorBox ou AllDebrid. Les boutons torrent ne changent rien pour VikingFile.';
+}
+$('links').addEventListener('input',showViking);
 function drawMode(){$('direct').className=cache?'':'on';$('cache').className=cache?'on':'';$('direct').setAttribute('aria-pressed',!cache);$('cache').setAttribute('aria-pressed',cache);$('mode').textContent=cache?'Passe par AllDebrid (puis TorBox) : rapide si le fichier est déjà en cache.':'Passe par qBittorrent, derrière le VPN, sans AllDebrid.'}
 function drawDisks(list){$('disks').textContent='';if(!list.length){$('disks').append(el('p','dim','Aucun disque trouvé sur le serveur.'));return}
@@ -5750,5 +5873,5 @@
   f.onsubmit=function(v){v.preventDefault();g.disabled=true;api('POST','/api/files/extract',{root:at.root,folder:at.folder,file:e.name,password:i.value}).then(function(){lastPwd=i.value;f.hidden=true;xsay('Extraction lancée : '+e.name);load()}).catch(function(x){xsay(x.message,true)}).then(function(){g.disabled=false})}})}
 var LABEL={queued:'En attente',debrid:'Débridage en cours…',downloading:'Téléchargement',done:'Terminé',error:'Erreur',cancelled:'Annulé'};
-function via(j){var n={alldebrid:'AllDebrid',torbox:'TorBox'}[j.source];return j.source==='direct'?'Torrent direct · VPN':j.source==='lien'?'Lien direct':n?(j.torrent?'Cache '+n:n):''}
+function via(j){if(j.vikingFile&&j.source==='lien')return 'VikingFile · Direct';var n={alldebrid:'AllDebrid',torbox:'TorBox'}[j.source];return j.source==='direct'?'Torrent direct · VPN':j.source==='lien'?'Lien direct':n?(j.torrent?'Cache '+n:n):''}
 function drawJobs(list){var box=$('jobs');
  var ids=list.map(function(j){return j.id}).join();if(box.dataset.ids!==ids){box.textContent='';box.dataset.ids=ids;if(!list.length)box.append(el('p','dim','Aucun téléchargement pour l’instant.'));
@@ -5761,5 +5884,5 @@
 var lastDone='';
 function load(){clearTimeout(timer);if(!token)return;var wait=5000;api('GET','/api/downloads').then(function(r){drawJobs(r.downloads);var dn=r.downloads.filter(function(j){return j.status==='done'}).map(function(j){return j.id}).join();if(lastDone&&dn!==lastDone.slice(1)&&$('arch').querySelector('form:not([hidden])')===null)openFolder();lastDone='.'+dn;if(r.downloads.some(function(j){return ['queued','debrid','downloading'].indexOf(j.status)>=0}))wait=1500}).catch(function(){}).then(function(){if(token){clearTimeout(timer);timer=setTimeout(load,document.hidden?15000:wait)}})}
-function start(){$('login').hidden=true;$('app').hidden=false;drawMode();if(!$('lpwr').querySelector('select'))$('lpwr').append(favSelect($('lpw'),say));api('GET','/api/downloads/passwords').then(favSet).catch(function(){});api('GET','/api/files/disks').then(function(r){if(!r.disks.some(function(d){return d.name===root})){root=r.disks[0]?r.disks[0].name:null;folder=''}drawDisks(r.disks);openFolder()}).catch(function(e){say(e.message,true)});load()}
+function start(){showViking();$('login').hidden=true;$('app').hidden=false;drawMode();if(!$('lpwr').querySelector('select'))$('lpwr').append(favSelect($('lpw'),say));api('GET','/api/downloads/passwords').then(favSet).catch(function(){});api('GET','/api/files/disks').then(function(r){if(!r.disks.some(function(d){return d.name===root})){root=r.disks[0]?r.disks[0].name:null;folder=''}drawDisks(r.disks);openFolder()}).catch(function(e){say(e.message,true)});load()}
 function b64(file){return new Promise(function(ok,no){var r=new FileReader();r.onload=function(){ok(String(r.result).split(',')[1]||'')};r.onerror=function(){no(new Error('Fichier illisible'))};r.readAsDataURL(file)})}
 function setBusy(v){busy=v;$('go').disabled=v;$('drop').disabled=v;$('go').textContent=v?'Envoi…':'Télécharger'}
@@ -5769,5 +5892,5 @@
  good.reduce(function(q,f){return q.then(function(){return b64(f).then(function(d){return api('POST','/api/downloads/torrent',Object.assign({name:f.name,data:d},at))}).then(function(){n++},function(e){errs.push(f.name+' : '+e.message)})})},Promise.resolve()).then(function(){setBusy(false);done(n,errs)})}
 $('go').onclick=function(){var t=$('links').value.trim();if(!t)return say('Colle un lien, ou glisse un fichier .torrent.',true);if(!root)return say('Choisis d’abord un disque.',true);if(busy)return;setBusy(true);
- api('POST','/api/downloads',{link:t,root:root,folder:folder,cache:cache,password:$('lpw').value||undefined}).then(function(r){$('links').value=(r.failed||[]).map(function(x){return x.link}).join('\n');$('lpw').value='';done(r.downloads.length,(r.failed||[]).map(function(x){return x.error}))}).catch(function(e){say(e.message,true)}).then(function(){setBusy(false)})};
+ api('POST','/api/downloads',{link:t,root:root,folder:folder,cache:cache,password:$('lpw').value||undefined}).then(function(r){$('links').value=(r.failed||[]).map(function(x){return x.link}).join('\n');$('lpw').value='';showViking();done(r.downloads.length,(r.failed||[]).map(function(x){return x.error}))}).catch(function(e){say(e.message,true)}).then(function(){setBusy(false)})};
 $('links').onkeydown=function(e){if(e.key==='Enter'&&(e.metaKey||e.ctrlKey)){e.preventDefault();$('go').click()}};
 $('direct').onclick=function(){cache=false;save();drawMode()};$('cache').onclick=function(){cache=true;save();drawMode()};
@@ -5818,7 +5941,7 @@
 const jobSource = (j) => j.direct ? 'direct' : j.extract || !j.link ? null : j.src || (/^adid:/.test(j.link) ? 'alldebrid' : /^tbid:/.test(j.link) ? 'torbox' : null);
 const publicJob = (j) => ({
-  id: j.id, name: j.name, link: j.link.slice(0, 120), root: j.root, folder: j.folder, status: j.status,
+  id: j.id, name: j.name, link: downloadLabel(j.link), root: j.root, folder: j.folder, status: j.status,
   size: j.size || 0, done: j.done || 0, speed: j.speed || 0, current: j.current, error: j.error,
-  createdAt: j.createdAt, finishedAt: j.finishedAt, by: j.by, source: jobSource(j), torrent: /^(magnet:|adid:|tbid:|qbit:|[a-f0-9]{40}$)/i.test(j.link || ''),
+  createdAt: j.createdAt, finishedAt: j.finishedAt, by: j.by, vikingFile: isVikingFile(j.link), source: jobSource(j), torrent: /^(magnet:|adid:|tbid:|qbit:|[a-f0-9]{40}$)/i.test(j.link || ''),
 });
 
@@ -18933,4 +19056,8 @@
     if (p.startsWith('/api/files') || p.startsWith('/api/downloads') || p === '/api/alldebrid') {
       requireAdmin(user);
+      if (req.method === 'POST' && p === '/api/downloads/vikingfile/files') {
+        res.setHeader('Cache-Control', 'private, no-store');
+        return send(res, 200, await vikingFiles(await readBody(req, 4096)));
+      }
       if (req.method === 'GET' && p === '/api/alldebrid') {
         const out = { configured: Boolean(process.env.ALLDEBRID_KEY || config.alldebridKey), fromEnv: Boolean(process.env.ALLDEBRID_KEY), disks: disks().length };
PATCH
fi
grep -q 'id="vfAccount"' server.js
grep -q "p === '/api/downloads/vikingfile/files'" server.js
docker exec -i lumio node --check < server.js
curl -fsSL "https://raw.githubusercontent.com/nono7444/lumio/d7299b28718b4cef1c6db0947c4ba56521780970/server/lumio/test/vikingfile.test.cjs" -o tests.cjs
echo 'ec2b36eea24584f8ebd8600f337164e639acdb3277e66130dbb77c4699932abf  tests.cjs' | sha256sum -c -
tmp=$(docker exec lumio mktemp -d)
docker exec lumio mkdir "$tmp/test"
docker cp server.js "lumio:$tmp/server.js"
docker cp tests.cjs "lumio:$tmp/test/check.cjs"
docker exec lumio node --test "$tmp/test/check.cjs"
docker exec lumio rm "$tmp/test/check.cjs" "$tmp/server.js"
docker exec lumio rmdir "$tmp/test" "$tmp"
docker cp lumio:/app/server.js current.js
cmp original.js current.js
if docker exec lumio sh -c 'test -s /data/.vikingfile-user || test -n "$VIKINGFILE_USER_HASH"'; then
  echo "Hash existant conservé"
else
  read -rsp 'Hash utilisateur VikingFile (saisie masquée) : ' vf </dev/tty
  echo
  [[ -n "$vf" && ! "$vf" =~ [[:space:]] ]] || exit 1
  printf '%s' "$vf" | docker exec -i lumio sh -ec 'umask 077; set -C; cat > /data/.vikingfile-user'
  unset vf
fi
chmod 644 server.js
restore() {
  trap - EXIT
  echo "Restauration du code Lumio. Le hash reste dans /data."
  docker cp original.js lumio:/app/server.js
  docker restart lumio
}
trap restore EXIT
docker cp server.js lumio:/app/server.js
docker restart lumio
for i in {1..20}; do
  sleep 2
  if docker exec lumio sh -ec 'url="http://127.0.0.1:${PORT:-3456}"; curl -fsS --max-time 3 "$url/health" >/dev/null; curl -fsS --max-time 4 "$url/telecharger" | grep -q vfAccount' 2>/dev/null; then
    trap - EXIT
    echo "Page Lumio DL vérifiée. Ouvre Mes fichiers VikingFile."
    exit 0
  fi
done
exit 1
