'use strict';
const CACHE='nocensor-shell-v12';
const FILES=['/','/import.js','/manifest.webmanifest','/icon-192.png','/icon-512.png'];
self.addEventListener('install',e=>e.waitUntil(caches.open(CACHE).then(c=>c.addAll(FILES)).then(()=>self.skipWaiting())));
self.addEventListener('activate',e=>e.waitUntil(caches.keys().then(keys=>Promise.all(keys
  .filter(k=>k.startsWith('nocensor-shell-')&&k!==CACHE).map(k=>caches.delete(k)))).then(()=>self.clients.claim())));
self.addEventListener('fetch',e=>{
  const url=new URL(e.request.url);
  if(e.request.method!=='GET'||url.origin!==self.location.origin) return;
  const key=url.pathname;
  if(url.search&&key!=='/')return;
  if(!FILES.includes(key)||key==='/'&&e.request.mode!=='navigate')return;
  if(key!=='/'){e.respondWith(caches.match(key).then(r=>r||fetch(e.request)));return;}
  const update=fetch(e.request).then(async r=>{
    if(r.ok&&r.headers.get('content-type')?.includes('text/html')&&(await r.clone().text()).includes('nocensor-snapshot')){const c=await caches.open(CACHE);await c.put(key,r.clone());}
    return r;
  });
  e.waitUntil(update.then(()=>{},()=>{}));
  e.respondWith(caches.match(key).then(r=>r||update.catch(()=>new Response('Нет сети. Открой плеер один раз с интернетом.',{status:503,headers:{'content-type':'text/plain; charset=utf-8'}}))));
});
