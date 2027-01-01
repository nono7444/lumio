// Android : la WebView n'affiche pas les PDF toute seule. Cette petite page les dessine avec PDF.js (Mozilla, Apache 2.0),
// page par page, seulement celles qui sont près de l'écran (un gros livre ne remplit pas la mémoire du téléphone).
const PDFJS = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174';

/** Adresse d'un lien (https://serveur) : la page doit avoir la même pour lire le fichier. */
export const originOf = (uri: string) => /^https?:\/\/[^/]+/.exec(uri)?.[0] ?? '';

export const pdfPage = (uri: string) => `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=5,user-scalable=yes">
<style>body{margin:0;background:#525659;color:#fff;font:16px sans-serif}#m{padding:45vh 24px 0;text-align:center}
.p{position:relative;margin:0 auto 8px;background:#fff}.p canvas{display:block;width:100%;height:100%}</style>
<script src="${PDFJS}/pdf.min.js"></script></head><body><div id="m">Ouverture du livre…</div><script>
(async function(){
  var m=document.getElementById('m');
  function post(o){if(window.ReactNativeWebView)window.ReactNativeWebView.postMessage(JSON.stringify(o))}
  try{
    pdfjsLib.GlobalWorkerOptions.workerSrc='${PDFJS}/pdf.worker.min.js';
    var pdf=await pdfjsLib.getDocument({url:${JSON.stringify(uri).replace(/</g, '\\u003c')},isEvalSupported:false}).promise;
    var first=(await pdf.getPage(1)).getViewport({scale:1});
    var W=document.documentElement.clientWidth,dpr=Math.min(window.devicePixelRatio||1,2);
    m.remove();
    function paint(d){
      if(d.on)return; d.on=true;
      pdf.getPage(d.n).then(function(pg){
        if(!d.on)return;
        var s=W/pg.getViewport({scale:1}).width,v=pg.getViewport({scale:s*dpr}),c=document.createElement('canvas');
        d.style.height=Math.round(v.height/dpr)+'px'; c.width=v.width; c.height=v.height;
        d.innerHTML=''; d.appendChild(c);
        d.task=pg.render({canvasContext:c.getContext('2d'),viewport:v});
        return d.task.promise;
      }).catch(function(){});
    }
    function clear(d){if(!d.on)return;d.on=false;if(d.task)d.task.cancel();var c=d.firstChild;if(c){c.width=0;c.height=0}d.innerHTML=''}
    var io=new IntersectionObserver(function(l){l.forEach(function(e){e.isIntersecting?paint(e.target):clear(e.target)})},{rootMargin:'150% 0px'});
    for(var i=1;i<=pdf.numPages;i++){
      var d=document.createElement('div'); d.className='p'; d.n=i; d.style.height=Math.round(W*first.height/first.width)+'px';
      document.body.appendChild(d); io.observe(d);
    }
    post({pages:pdf.numPages});
  }catch(e){m.textContent='Ce PDF ne s’ouvre pas dans Lumio.';if(!m.parentNode)document.body.appendChild(m);post({error:String(e&&e.message||e)})}
})();
</script></body></html>`;
