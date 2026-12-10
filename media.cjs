'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {pipeline} = require('node:stream');

function parseRange(header, size) {
  if (header == null) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || !size || (!m[1] && !m[2])) return false;
  const a = m[1] === '' ? undefined : Number(m[1]);
  const b = m[2] === '' ? undefined : Number(m[2]);
  if ((a !== undefined && !Number.isSafeInteger(a)) ||
      (b !== undefined && !Number.isSafeInteger(b))) return false;
  if (a === undefined) return b ? {start: Math.max(0, size-b), end:size-1} : false;
  const end = Math.min(b ?? size-1, size-1);
  return a >= size || end < a ? false : {start:a, end};
}
function serveMedia(req, res, file, mime) {
  if (!['GET','HEAD'].includes(req.method)) {
    res.writeHead(405, {Allow:'GET, HEAD'});
    return res.end();
  }
  const size = fs.statSync(file).size;
  res.setHeader('Content-Type', mime);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('X-Content-Type-Options','nosniff');
  const range = parseRange(req.headers.range, size);
  if (range === false) {
    res.writeHead(416, {'Content-Range':'bytes */'+size, 'Content-Length':'0'});
    return res.end();
  }
  if (range) {
    res.writeHead(206, {
      'Content-Range':'bytes '+range.start+'-'+range.end+'/'+size,
      'Content-Length':range.end-range.start+1
    });
  } else {
    res.writeHead(200, {'Content-Length':size});
  }
  if (req.method === 'HEAD' || size === 0) return res.end();
  pipeline(fs.createReadStream(file, range || undefined),res,()=>{});
}
function validateTrackLink(input) {
  if (typeof input !== 'string' || input.length>1600) return null;
  try {
    const u=new URL(input);
    if (u.origin!=='https://soundcloud.com' || u.username || u.password ||
        !/^\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/?$/.test(u.pathname) ||
        ['discover','search','you','stream','charts','pages','settings'].includes(u.pathname.split('/')[1])) return null;
    return 'https://soundcloud.com'+u.pathname.replace(/\/$/,'');
  } catch {return null;}
}
function makeMediaCache(yt,ffmpeg) {
  const entries = new Map();
  const maxEntries = 12, ttl = 15*60_000;
  function remove(key,entry) {
    entries.delete(key);
    if(entry.file) void fsp.rm(path.dirname(entry.file),{recursive:true,force:true}).catch(()=>{});
  }
  function prune(now) {
    for(const [key,entry] of entries) if(entry.file&&now-entry.used>ttl) remove(key,entry);
    if(entries.size>=maxEntries) {
      const old=[...entries].filter(([,entry])=>entry.file).sort((a,b)=>a[1].used-b[1].used)[0];
      if(old) remove(...old);
    }
  }
  async function build(url, fast = true) {
    const dir=await fsp.mkdtemp(path.join(os.tmpdir(),'nocensor-'));
    const file=path.join(dir,'track.m4a');
    try {
      await new Promise((resolve,reject)=>{
        const source=spawn(yt,['--ignore-config','--no-playlist','--quiet','--socket-timeout','7',
          '--retries','1','--fragment-retries','1','--concurrent-fragments','4','--max-filesize','30M','-f',fast?'bestaudio[acodec^=mp4a]':'bestaudio','-o','-','--',url],
          {cwd:dir,windowsHide:true,stdio:['ignore','pipe','ignore']});
        const converter=spawn(ffmpeg,['-nostdin','-hide_banner','-loglevel','error','-i','pipe:0',
          '-map','0:a:0','-vn','-t','1200',...(fast?['-c:a','copy']:['-c:a','aac','-b:a','128k']),'-movflags','+faststart',file],
          {cwd:dir,windowsHide:true,stdio:['pipe','ignore','ignore']});
        let codes=0, settled=false;
        const timer=setTimeout(()=>finish(Error('Audio preparation timed out')),100_000);
        function finish(error) {
          if(settled) return;
          settled=true;
          clearTimeout(timer);
          if(error){source.kill('SIGKILL');converter.kill('SIGKILL');reject(error);}
          else resolve();
        }
        for(const proc of [source,converter]) {
          proc.once('error',finish);
          proc.once('close',code=>{if(code!==0)finish(Error('Audio preparation failed'));else if(++codes===2)finish();});
        }
        source.stdout.on('error',finish);
        converter.stdin.on('error',finish);
        source.stdout.pipe(converter.stdin);
      });
      if ((await fsp.stat(file)).size<100) throw Error('Empty audio');
      return file;
    } catch(e) {
      await fsp.rm(dir,{recursive:true,force:true}).catch(()=>{});
      if(fast)return build(url,false);
      throw e;
    }
  }
  return function get(url) {
    const now=Date.now();
    const old=entries.get(url);
    if(old&&(!old.file||now-old.used<=ttl)) {old.used=now;return old.promise;}
    if(old) remove(url,old);
    prune(now);
    if ([...entries.values()].filter(e=>!e.file).length>=2) {
      return Promise.reject(Object.assign(Error('Audio preparation busy'),{status:503}));
    }
    const entry={used:now,file:null,promise:null};
    entries.set(url,entry);
    entry.promise=build(url).then(file=>{entry.file=file;entry.used=Date.now();return file;},e=>{entries.delete(url);throw e;});
    return entry.promise;
  };
}
module.exports={parseRange,serveMedia,validateTrackLink,makeMediaCache};
