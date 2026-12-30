'use strict';

const http=require('node:http'), fs=require('node:fs'), path=require('node:path');
const crypto=require('node:crypto');
const {Readable}=require('node:stream');
const {pipeline}=require('node:stream/promises');
const {serveMedia}=require('./media.cjs');

const work=process.env.PLAYER_DATA_DIR||path.resolve(__dirname,'../../../work');
const dir=process.env.PLAYER_MUSIC_DIR||path.join(work,'music-export','files');
const token=process.env.TELEGRAM_BOT_TOKEN||fs.readFileSync(path.join(work,'bot-token.txt'),'utf8').trim();
const owner=Number(process.env.TELEGRAM_OWNER_ID||fs.readFileSync(path.join(work,'owner-id.txt'),'utf8'));
if(!token||!Number.isSafeInteger(owner)||owner<=0) throw Error('Telegram token and owner ID are required');
const dbUrl=process.env.DATABASE_URL?new URL(process.env.DATABASE_URL):null;
if(dbUrl&&process.env.DATABASE_CA) dbUrl.searchParams.delete('sslmode');
const db=dbUrl?new (require('pg').Pool)({connectionString:dbUrl.toString(),connectionTimeoutMillis:8_000,
  query_timeout:12_000,ssl:process.env.DATABASE_CA?{ca:process.env.DATABASE_CA,rejectUnauthorized:true}:
    process.env.PGSSL==='true'?{rejectUnauthorized:true}:undefined}):null;
if(process.env.REQUIRE_DATABASE==='true'&&!db) throw Error('Persistent database is required');
db?.on('error',e=>console.error('Idle database connection closed',e.code));
let dbReady;
function ensureTable() {
  if(!db) return Promise.resolve();
  if(!dbReady) dbReady=db.query('CREATE TABLE IF NOT EXISTS player_state (owner_id TEXT PRIMARY KEY, playlists JSONB NOT NULL)')
    .catch(e=>{dbReady=undefined;throw e;});
  return dbReady;
}
const secret=crypto.createHmac('sha256','WebAppData').update(token).digest();
const sessionSecret=crypto.createHmac('sha256',token).update('nocensor-session-v2').digest();
const mediaSecret=crypto.createHmac('sha256',token).update('nocensor-media-v2').digest();
function isHashEqual(a,b) {
  return /^[a-f0-9]{64}$/.test(b||'')&&crypto.timingSafeEqual(a,Buffer.from(b,'hex'));
}
function authorized(raw) {
  try{
    const p=new URLSearchParams(raw), hash=p.get('hash');
    if(p.getAll('hash').length!==1 || new Set(p.keys()).size!==[...p].length) return false;
    p.delete('hash');
    const check=[...p.entries()].sort(([a],[b])=>a<b?-1:a>b?1:0).map(([k,v])=>k+'='+v).join('\n');
    const now=Math.floor(Date.now()/1000), stamp=Number(p.get('auth_date'));
    return Number.isSafeInteger(stamp)&&stamp<=now+60&&now-stamp<86400&&
      JSON.parse(p.get('user')).id===owner&&isHashEqual(crypto.createHmac('sha256',secret).update(check).digest(),hash);
  }catch{return false;}
}
function signedSession(exp,key=sessionSecret) {
  return crypto.createHmac('sha256',key).update(String(owner)+':'+exp).digest();
}
function validSession(raw,key=sessionSecret) {
  const m=/^(\d{10})\.([a-f0-9]{64})$/.exec(raw||'');
  return !!(m&&Number(m[1])>=Date.now()/1000&&isHashEqual(signedSession(m[1],key),m[2]));
}
function sessionOK(req) {
  const raw=(req.headers.cookie||'').split(';').map(s=>s.trim()).find(s=>s.startsWith('nocensor_session='));
  return validSession(raw?.slice('nocensor_session='.length)) ||
    validSession(req.headers.authorization?.replace(/^NoCensor /,''));
}
function json(res,status,obj) {
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});
  res.end(JSON.stringify(obj));
}
function allFiles() {
  try{return fs.readdirSync(dir,{withFileTypes:true}).filter(e=>e.isFile()&&/\.(mp3|m4a|aac|wav|ogg|flac)$/i.test(e.name))
    .map(e=>e.name).sort((a,b)=>a.localeCompare(b,'ru'));}catch(e){if(e.code==='ENOENT')return[];throw e;}
}
const MIME={'.mp3':'audio/mpeg','.m4a':'audio/mp4','.aac':'audio/aac','.wav':'audio/wav','.ogg':'audio/ogg','.flac':'audio/flac'};
function normalize(s) {return s.normalize('NFKC').toLocaleLowerCase().replace(/ё/g,'е').replace(/[^\p{L}\p{N}]+/gu,' ').trim().replace(/бульв(?:а(?:р(?: д(?:е(?:п(?:о)?)?)?)?)?)?(?= |$)/g,'boulevard depo').replace(/фара(?:о(?:н)?)?(?= |$)/g,'pharaoh');}
function rank(items,q) {
  const normalized=normalize(q), words=normalized.split(/\s+/).filter(Boolean);
  const number=new Intl.Collator('ru',{numeric:true});
  const score=x=>{
    const title=normalize(x.title), text=normalize(x.artist+' '+x.title);
    return (x.source==='library'?5:0)+(title===normalized?60:text.includes(normalized)?32:0)+
      words.filter(w=>text.includes(w)).length*12-
      (/\b(remix|sped\s*up|slowed|nightcore|reverb|mashup|clean|edit|instrumental|piano|cover|live|karaoke)\b|ремикс|замедленн|кавер|караоке/i.test(text)&&!/remix|ремикс|slowed|sped up|cover|live|piano|nightcore|караоке|кавер/i.test(normalized)?125:0)-
      (x.duration>0&&x.duration<=30?18:0);
  };
  const seen=new Set();
  return [...items].sort((a,b)=>score(b)-score(a)||number.compare(a.title,b.title)).filter(x=>{
    const k=x.source+'|'+normalize(x.artist+' '+x.title);
    if(seen.has(k)) return false;
    seen.add(k);return true;
  }).slice(0,35);
}
const audiusCache=new Map();
const audiusEnabled=process.env.ENABLE_AUDIUS!=='false';
async function commons(q){
  const params=new URLSearchParams({action:'query',generator:'search',gsrnamespace:6,gsrsearch:'filetype:audio '+q,gsrlimit:5,prop:'imageinfo',iiprop:'url|mime',format:'json'});
  const response=await fetch('https://commons.wikimedia.org/w/api.php?'+params.toString().replaceAll('+','%20'),{headers:{'User-Agent':'NoCensorPlayer/1.0 (https://github.com/starrytsv1/nocensor-player)'},signal:AbortSignal.timeout(10000)});
  const json=await response.json();
  if(!response.ok||json.error)throw Error('Commons unavailable');
  return Object.values(json.query?.pages||{}).flatMap(page=>{
    const info=page.imageinfo?.[0];
    if(!(info?.mime?.startsWith('audio/')||info?.mime==='application/ogg')||!info.url.startsWith('https://upload.wikimedia.org/wikipedia/commons/'))return [];
    const audio=new URL(info.url);
    if(!/\.(mp3|wav|m4a)$/i.test(audio.pathname))audio.pathname=audio.pathname.replace('/commons/','/commons/transcoded/')+'/'+audio.pathname.split('/').pop()+'.mp3';
    return [{title:page.title.slice(5).replace(/\.[^.]+$/,''),artist:'',source:'commons',url:'https://commons.wikimedia.org/?curid='+page.pageid,audio:audio.href,original:info.url,downloadable:true}];
  });
}
async function audius(q){
  const canonical=normalize(q);
  const queries=new Set([q,canonical,canonical.replace(/boulevard depo/g,'бульвар депо').replace(/pharaoh/g,'фараон')]);
  const batches=await Promise.allSettled([...queries].map(searchAudius));
  if(batches.every(x=>x.status==='rejected'))throw Error('Audius unavailable');
  return [...new Map(batches.flatMap(x=>x.value||[]).map(t=>[t.id,t])).values()];
}
async function searchAudius(q) {
  if(!audiusEnabled) return [];
  const k=q.toLocaleLowerCase(), cached=audiusCache.get(k);
  if(cached&&Date.now()-cached.at<180_000)return cached.result;
  if(audiusCache.size>=40) audiusCache.delete(audiusCache.keys().next().value);
  const url=new URL('https://api.audius.co/v1/tracks/search');
  url.search=new URLSearchParams({query:q,limit:100,app_name:'NoCensor'}).toString();
  const result=fetch(url,{signal:AbortSignal.timeout(8_000)}).then(async r=>{
    if(!r.ok)throw Error('Audius unavailable');
    const rows=(await r.json()).data;
    if(!Array.isArray(rows))throw Error('Audius search response invalid');
    return rows.filter(x=>x.is_downloadable===true&&!x.is_download_gated&&x.access?.download!==false&&x.is_streamable===true&&!x.stream_conditions&&/^[A-Za-z0-9]{2,24}$/.test(x.id))
      .map(x=>({id:x.id,source:'audius',title:String(x.title||'Без названия').slice(0,200),
        artist:String(x.user?.name||'').slice(0,160),duration:Number(x.duration)||0,
        downloadable:x.is_downloadable===true&&!x.is_download_gated&&x.access?.download!==false,
        url:/^\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/?$/.test(x.permalink||'')?'https://audius.co'+x.permalink:null}));
  }).catch(e=>{audiusCache.delete(k);throw e;});
  audiusCache.set(k,{at:Date.now(),result});return result;
}
const stateFile=path.join(work,'miniapp-playlists.json');
async function readState() {
  if(db){
    await ensureTable();
    const r=await db.query('SELECT playlists FROM player_state WHERE owner_id=$1',[String(owner)]);
    return r.rows[0]?.playlists||{};
  }
  try{return JSON.parse(await fs.promises.readFile(stateFile,'utf8'));}
  catch(e){if(e.code==='ENOENT')return {};throw e;}
}
let fileWrites=Promise.resolve();
async function writeState(playlists) {
  if(db){
    await ensureTable();
    await db.query('INSERT INTO player_state(owner_id,playlists) VALUES($1,$2::jsonb) ON CONFLICT(owner_id) DO UPDATE SET playlists=EXCLUDED.playlists',
      [String(owner),JSON.stringify(playlists)]);return;
  }
  const write=async()=>{
    await fs.promises.mkdir(work,{recursive:true});
    await fs.promises.writeFile(stateFile+'.tmp',JSON.stringify(playlists),{mode:0o600});
    await fs.promises.rename(stateFile+'.tmp',stateFile);
  };
  const current=fileWrites.then(write);fileWrites=current.catch(()=>{});await current;
}
async function requestJSON(req) {
  const chunks=[];let size=0;
  for await(const c of req) {
    size+=c.length;
    if(size>500_000)throw Object.assign(Error('Request too large'),{status:413});
    chunks.push(c);
  }
  try{return JSON.parse(Buffer.concat(chunks).toString('utf8'));}
  catch{throw Object.assign(Error('Invalid JSON'),{status:400});}
}
function validatePlaylists(p) {
  if(!p||typeof p!=='object'||Array.isArray(p)||Object.keys(p).length>200||
      Object.entries(p).some(([k,v])=>!k.trim()||k.length>80||
        !Array.isArray(v)||v.length>1000||v.some(s=>typeof s!=='string'||!s||s.length>2500))) {
    throw Object.assign(Error('Invalid playlists'),{status:400});
  }
}
const staticFiles=new Map([['/',['index.html','text/html; charset=utf-8']],['/sw.js',['sw.js','text/javascript; charset=utf-8']],
  ['/import.js',['import.js','text/javascript; charset=utf-8']],
  ['/manifest.webmanifest',['manifest.webmanifest','application/manifest+json']],['/icon-192.png',['icon-192.png','image/png']],
  ['/icon-512.png',['icon-512.png','image/png']]]);

const catalogs=new Map();
const cc=/^https?:\/\/creativecommons\.org\/(?:licenses\/by(?:-[a-z]+)*|publicdomain\/(?:zero|mark))\//i;
function signedTrack(key,track){
  const id=Buffer.from(key).toString('base64url');
  const sign=crypto.createHmac('sha256',mediaSecret).update('catalog:'+id).digest('base64url');
  return {...track,id:id+'.'+sign,downloadable:true};
}
async function metadata(url){
  const r=await fetch(url,{signal:AbortSignal.timeout(7500),headers:{'User-Agent':'NoCensorPlayer/1.0 (https://github.com/starrytsv1/nocensor-player)'}});
  if(!r.ok)throw Error('Catalog '+r.status);
  return r.json();
}
async function openMusic(q){
  const d=await metadata('https://api.openverse.org/v1/audio/?category=music&source=jamendo&page_size=20&q='+encodeURIComponent(q));
  return d.results.flatMap(x=>{
    if(!cc.test(x.license_url)||!x.title||x.duration<30000)return [];
    const id=x.foreign_landing_url?.match(/^https:\/\/www\.jamendo\.com\/track\/(\d+)/)?.[1];
    if(!id||!x.url?.startsWith('https://prod-1.storage.jamendo.com/')||new URL(x.url).searchParams.get('trackid')!==id)return [];
    return [signedTrack('j:'+id,{source:'jamendo',artist:x.creator||'',title:x.title,duration:Math.round(x.duration/1000),url:x.foreign_landing_url,license:x.license_url})];
  });
}
async function archiveMusic(q,collection){
  const words=normalize(q).split(' ').map(w=>'"'+w+'"').join(' AND ');
  const query='mediatype:audio AND collection:'+collection+' AND licenseurl:* AND (creator:('+words+') OR title:('+words+') OR description:('+words+'))';
  const result=await metadata('https://archive.org/advancedsearch.php?output=json&rows=4&fl[]=identifier&q='+encodeURIComponent(query));
  const albums=await Promise.allSettled(result.response.docs.map(async({identifier:id})=>{
    if(!/^[\w.-]+$/.test(id))return [];
    const item=await metadata('https://archive.org/metadata/'+id),m=item.metadata;
    if(item.is_dark||m['access-restricted-item']==='true'||!cc.test(m.licenseurl))return [];
    return item.files.flatMap(f=>{
      if(f.private||!/^([^/\\]+)\.mp3$/i.test(f.name)||Number(f.size)>50000000||!(Number(f.length)>=30))return [];
      const artist=String(f.artist||m.creator||'').slice(0,160);
      const title=String(f.title||f.name.slice(0,-4)).slice(0,200);
      if(!normalize(q).split(' ').every(w=>normalize(artist+' '+title).includes(w)))return [];
      return [signedTrack('a:'+id+'/'+encodeURIComponent(f.name),{source:collection,artist,title,duration:Math.round(Number(f.length)),url:'https://archive.org/details/'+id,license:String(m.licenseurl)})];
    });
  }));
  if(albums.length&&albums.every(x=>x.status==='rejected'))throw Error('metadata unavailable');
  return albums.flatMap(x=>x.value||[]);
}
function catalogSearch(source,q){
  const key=source+':'+q.toLowerCase(),hit=catalogs.get(key);
  if(hit&&hit.until>Date.now())return hit.promise;
  if(catalogs.size>=100)catalogs.delete(catalogs.keys().next().value);
  const promise=(source==='openverse'?openMusic(q):archiveMusic(q,source)).catch(e=>{catalogs.delete(key);throw e});
  catalogs.set(key,{promise,until:Date.now()+600000});return promise;
}
async function catalogMedia(req,res,u){
  const [id,sign]=(u.searchParams.get('id')||'').split('.');
  if(!id||!sign||crypto.createHmac('sha256',mediaSecret).update('catalog:'+id).digest('base64url')!==sign)return json(res,403,{});
  const key=Buffer.from(id,'base64url').toString();
  const url=key.startsWith('j:')?'https://prod-1.storage.jamendo.com/?trackid='+key.slice(2)+'&format=mp32':'https://archive.org/download/'+key.slice(2);
  const abort=new AbortController();res.once('close',()=>abort.abort());
  const r=await fetch(url,{method:req.method,signal:AbortSignal.any([abort.signal,AbortSignal.timeout(120000)]),headers:req.headers.range?{range:req.headers.range}:{}});
  if(!r.ok||! /^(audio\/|application\/octet-stream)/i.test(r.headers.get('content-type')||'')){
    await r.body?.cancel();return json(res,502,{error:'File unavailable'});
  }
  res.writeHead(r.status,{'Content-Type':'audio/mpeg',...Object.fromEntries(['content-range','content-length','accept-ranges'].filter(k=>r.headers.has(k)&&!r.headers.has('content-encoding')).map(k=>[k,r.headers.get(k)]))});
  if(!r.body)return res.end();
  return pipeline(Readable.fromWeb(r.body),res);
}
async function handle(req,res) {
  const u=new URL(req.url,'http://localhost');
  res.setHeader('Cache-Control','no-store');
  res.setHeader('Referrer-Policy','no-referrer');
  if(req.headers.origin==='https://nocensor-go.onrender.com'){
    res.setHeader('Access-Control-Allow-Origin',req.headers.origin);
    res.setHeader('Vary','Origin');
    if(req.method==='OPTIONS'){
      res.writeHead(204,{'Access-Control-Allow-Methods':'GET,POST,HEAD','Access-Control-Allow-Headers':'Authorization,Content-Type,Range','Access-Control-Max-Age':'3600'});
      return res.end();
    }
  }
  if(staticFiles.has(u.pathname)){
    if(!['GET','HEAD'].includes(req.method))return json(res,405,{error:'Method not allowed'});
    const [file,type]=staticFiles.get(u.pathname), p=path.join(__dirname,file), stat=await fs.promises.stat(p);
    res.writeHead(200,{'Content-Type':type,'Content-Length':stat.size});
    if(req.method==='HEAD')return res.end();
    return fs.createReadStream(p).on('error',()=>res.destroy()).pipe(res);
  }
  if(u.pathname==='/healthz')return json(res,200,{ok:true,version:'player-3'});
  if(u.pathname==='/api/session'&&req.method==='POST') {
    if(!authorized(req.headers.authorization?.replace(/^Telegram /,''))) return json(res,403,{error:'Telegram authorization required'});
    const exp=Math.floor(Date.now()/1000)+86400;
    const secure=req.socket.encrypted||req.headers['x-forwarded-proto']==='https';
    const session=exp+'.'+signedSession(exp).toString('hex');
    const mediaExp=Math.floor(Date.now()/1000)+4*3600;
    const media=mediaExp+'.'+signedSession(mediaExp,mediaSecret).toString('hex');
    res.setHeader('Set-Cookie','nocensor_session='+session+
      '; Max-Age=86400; HttpOnly; SameSite=Lax; Path=/'+(secure?'; Secure':''));
    return json(res,200,{ok:true,session,media});
  }
  const mediaOK=['/audio','/audius-stream','/catalog-media'].includes(u.pathname)&&validSession(u.searchParams.get('ticket'),mediaSecret);
  if(!mediaOK&&!sessionOK(req)&&!authorized(u.searchParams.get('auth')||''))return json(res,403,{error:'Telegram authorization required'});
  if(u.pathname==='/catalog-media'&&['GET','HEAD'].includes(req.method))return catalogMedia(req,res,u);
  if(u.pathname==='/audius-stream'&&['GET','HEAD'].includes(req.method)){
    const id=u.searchParams.get('id');
    if(!/^[A-Za-z0-9]{2,24}$/.test(id||''))return json(res,400,{error:'Invalid track ID'});
    const abort=new AbortController();
    res.once('close',()=>abort.abort());
    const file=await fetch('https://api.audius.co/v1/tracks/'+id+'/stream?app_name=NoCensor',{method:req.method,headers:req.headers.range?{range:req.headers.range}:{},signal:abort.signal});
    if(!file.ok){await file.body?.cancel();return json(res,file.status,{error:'Audio unavailable'});}
    for(const key of ['content-type','content-range','accept-ranges','content-length']){
      if(file.headers.has(key)&&!file.headers.has('content-encoding'))res.setHeader(key,file.headers.get(key));
    }
    res.statusCode=file.status;
    if(!file.body)return res.end();
    return pipeline(Readable.fromWeb(file.body),res);
  }  if(u.pathname==='/api/download'&&req.method==='GET'){
    let url;
    if(u.searchParams.has('id')){
      const id=u.searchParams.get('id');
      if(!/^[A-Za-z0-9]{2,24}$/.test(id))return json(res,400,{error:'Invalid track ID'});
      url='https://api.audius.co/v1/tracks/'+id+'/download?app_name=NoCensor';
    }
    else return json(res,400,{error:'Missing ID'});
    const abort=new AbortController();
    res.once('close',()=>abort.abort());
    try{
      const file=await fetch(url,{signal:AbortSignal.any([abort.signal,AbortSignal.timeout(120_000)])});
      if(!file.ok||!file.body){await file.body?.cancel();return json(res,[401,403,404].includes(file.status)?403:502,{error:'Download unavailable'});}
      const type=file.headers.get('content-type')||'application/octet-stream';
      if(!/^(audio\/|application\/(octet-stream|ogg)|binary\/octet-stream)/i.test(type)){await file.body.cancel();return json(res,502,{error:'Invalid audio response'});}
      res.setHeader('Content-Type',type);
      if(file.headers.has('content-length')&&!file.headers.has('content-encoding'))res.setHeader('Content-Length',file.headers.get('content-length'));
      await pipeline(Readable.fromWeb(file.body),res);
    }catch{if(!res.headersSent&&!res.destroyed)return json(res,502,{error:'Download interrupted'});res.destroy();}
    return;
  }
  if(u.pathname==='/api/search'&&req.method==='GET') {
    const q=(u.searchParams.get('q')||'').trim();
    if(!q||q.length>120||!normalize(q))return json(res,400,{error:'Invalid query'});
    const words=normalize(q).split(/\s+/);
    const local=allFiles().filter(name=>words.every(w=>normalize(name).includes(w))).map(name=>
      ({name,source:'library',artist:'',title:name.replace(/\.[^.]+$/,''),duration:0}));
    const source=u.searchParams.get('source');
    if(['openverse','freemusicarchive','netlabels'].includes(source)){
      try{return json(res,200,rank(await catalogSearch(source,q),q))}
      catch{return json(res,502,{error:'Catalog unavailable'})}
    }
    if(source==='commons'){
      try{return json(res,200,rank(await commons(q),q))}
      catch{return json(res,502,{error:'Commons unavailable'})}
    }
    if(source==='library') return json(res,200,rank(local,q));
    if(source==='audius') {
      try{return json(res,200,rank(await (audius(q)),q));}
      catch{return json(res,502,{error:'Music source unavailable'});}
    }
    const results=await Promise.allSettled([commons(q),audius(q)]);
    if(results.every(x=>x.status==='rejected')&&!local.length)return json(res,502,{error:'Music sources unavailable'});
    return json(res,200,rank(local.concat(...results.flatMap(x=>x.status==='fulfilled'?[x.value]:[])),q));
  }
  if(u.pathname==='/api/tracks'&&req.method==='GET') return json(res,200,allFiles());
  if(u.pathname==='/api/playlists') {
    if(req.method==='GET') {
      try{return json(res,200,await readState());}
      catch(e){console.error('Playlist DB',e.code||e.name);return json(res,503,{error:'Playlist storage unavailable'});}
    }
    if(req.method==='POST') {
      const state=await requestJSON(req);validatePlaylists(state);
      try{await writeState(state);return json(res,200,{ok:true});}
      catch{return json(res,503,{error:'Playlist storage unavailable'});}
    }
    return json(res,405,{error:'Method not allowed'});
  }
  if(u.pathname==='/audio') {
    const name=u.searchParams.get('name');
    if(!allFiles().includes(name))return json(res,404,{error:'Track not found'});
    return serveMedia(req,res,path.join(dir,name),MIME[path.extname(name).toLowerCase()]);
  }
  return json(res,404,{error:'Not found'});
}
http.createServer((req,res)=>handle(req,res).catch(e=>{
  if(res.destroyed)return;
  if(res.headersSent)return res.destroy();
  json(res,e.status||500,{error:e.status?e.message:'Service unavailable'});
})).listen(Number(process.env.PORT||3874),process.env.HOST||'127.0.0.1',()=>console.log('Player listening'));
