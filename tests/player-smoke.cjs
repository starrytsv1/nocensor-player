'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),fsp=require('node:fs/promises');
const os=require('node:os'),path=require('node:path'),crypto=require('node:crypto'),net=require('node:net');
const {spawn,execFileSync}=require('node:child_process');
const {parseRange}=require('../media.cjs');
const token='local-test-fixture-only',owner=123456789;
function signed(id=owner,time=Math.floor(Date.now()/1e3)){
  const p=new URLSearchParams({auth_date:String(time),user:JSON.stringify({id})});
  const key=crypto.createHmac('sha256','WebAppData').update(token).digest();
  p.set('hash',crypto.createHmac('sha256',key).update([...p].sort().map(x=>x.join('=')).join('\n')).digest('hex'));
  return p.toString();
}
async function main(){
  const data=await fsp.mkdtemp(path.join(os.tmpdir(),'nocensor-tests-'));
  let server,browser;
  try{
    const dir=path.join(data,'music'), local=path.join(dir,'Тестовый тон.mp3'), wav=path.join(data,'sample.wav');
    fs.mkdirSync(dir);
    for(const output of [local,wav])execFileSync('ffmpeg',['-y','-v','error','-f','lavfi','-i','sine=frequency=440:duration=4',output]);
    const stub=path.join(data,'fake-yt-dlp');
    fs.writeFileSync(stub,"#!/usr/bin/env node\nconst fs=require('node:fs');const args=process.argv.slice(2);if(args.some(x=>x.startsWith('scsearch')))console.log(JSON.stringify({entries:[{webpage_url:'https://soundcloud.com/test/ton',title:'Тестовый тон',uploader:'Fixture',duration:49},{webpage_url:'https://soundcloud.com/test/remix',title:'Тестовый тон remix',uploader:'Fixture',duration:9}]}));else if(args.includes('https://soundcloud.com/test/ton'))fs.createReadStream("+JSON.stringify(wav)+").pipe(process.stdout);else process.exitCode=1;\n",{mode:0o700});
    const sock=net.createServer().listen(0,'127.0.0.1');await new Promise(r=>sock.once('listening',r));const port=sock.address().port;
    await new Promise(r=>sock.close(r));const base='http://127.0.0.1:'+port;
    const start=async()=>{
      const proc=spawn(process.execPath,[path.resolve(__dirname,'../server.cjs')],{stdio:['ignore','pipe','pipe'],env:{
        ...process.env,PORT:String(port),HOST:'127.0.0.1',PLAYER_DATA_DIR:data,PLAYER_MUSIC_DIR:dir,
        TELEGRAM_BOT_TOKEN:token,TELEGRAM_OWNER_ID:String(owner),YT_DLP_PATH:stub,FFMPEG_PATH:'ffmpeg',
        DATABASE_URL:'',REQUIRE_DATABASE:'false',ENABLE_AUDIUS:'false'
      }});
      await new Promise((yes,no)=>{const t=setTimeout(()=>no(Error('startup timeout')),8000);
        proc.stdout.on('data',d=>{if(String(d).includes('Player listening')){clearTimeout(t);yes()}});
        proc.on('exit',c=>{clearTimeout(t);no(Error('startup exit '+c))});});
      return proc;
    };
    const stop=async()=>{if(server&&!server.killed){const closed=new Promise(r=>server.once('close',r));server.kill();await closed}};
    server=await start();
    assert.equal((await fetch(base+'/healthz')).status,200);
    assert.equal((await fetch(base+'/api/tracks')).status,403);
    for(const bad of [signed(owner+1),signed(owner,1),signed(owner,Math.floor(Date.now()/1000)+600)]) {
      assert.equal((await fetch(base+'/api/session',{method:'POST',headers:{authorization:'Telegram '+bad}})).status,403);
    }
    const r=await fetch(base+'/api/session',{method:'POST',headers:{authorization:'Telegram '+signed()}});
    assert.equal(r.status,200);const keys=await r.json(), cookie=r.headers.get('set-cookie').split(';')[0];
    assert.match(r.headers.get('set-cookie'),/HttpOnly/);
    const api=(p,o={})=>fetch(base+p,{...o,headers:{authorization:'NoCensor '+keys.session,...o.headers}});
    const lib=await api('/api/tracks');assert.deepEqual(await lib.json(),['Тестовый тон.mp3']);
    assert.equal((await fetch(base+'/api/playlists?ticket='+keys.media)).status,403);
    const search=await (await api('/api/search?q='+encodeURIComponent('тестовый тон'))).json();
    assert.deepEqual(search.map(x=>x.source),['library','soundcloud','soundcloud']);
    assert.equal(search[1].url,'https://soundcloud.com/test/ton');
    const audio=base+'/audio?name='+encodeURIComponent('Тестовый тон.mp3');
    const part=await fetch(audio+'&ticket='+keys.media,{headers:{range:'bytes=0-1'}});
    assert.equal(part.status,206);assert.equal((await part.arrayBuffer()).byteLength,2);
    assert.match(part.headers.get('content-range'),/^bytes 0-1\/\d+$/);
    assert.equal((await fetch(audio,{headers:{cookie,range:'bytes=99999999-'}})).status,416);
    assert.equal((await fetch(audio,{headers:{cookie,range:'bytes=-15'}})).headers.get('content-length'),'15');
    assert.equal((await fetch(audio,{method:'HEAD',headers:{cookie}})).headers.get('accept-ranges'),'bytes');
    assert.deepEqual(parseRange('bytes=-102',100),{start:0,end:99});
    const stream='/stream?url='+encodeURIComponent(search[1].url);
    const p=await api(stream,{headers:{range:'bytes=0-1'}});
    assert.equal(p.status,206);assert.equal(p.headers.get('content-type'),'audio/mp4');await p.arrayBuffer();
    const full=await api(stream);
    const converted=path.join(data,'test.m4a');fs.writeFileSync(converted,Buffer.from(await full.arrayBuffer()));
    const format=execFileSync('ffprobe',['-v','error','-of','json','-show_entries','stream=codec_name:format=duration',converted],{encoding:'utf8'});
    assert.equal(JSON.parse(format).streams[0].codec_name,'aac');
    assert(Number(JSON.parse(format).format.duration)>3.9);
    await assert.doesNotReject(async()=>{const p=await api('/stream?url='+encodeURIComponent('https://soundcloud.com/test/unavailable'));assert.equal(p.status,502);await p.arrayBuffer()});
    const playlists={'Мои треки':['Тестовый тон.mp3']};
    assert.equal((await api('/api/playlists',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(playlists)})).status,200);
    await stop();server=await start();
    assert.deepEqual(await (await api('/api/playlists')).json(),playlists);
    console.log('HTTP: owner-only access, local and SoundCloud search, MP4/AAC, byte ranges, unavailable source, persistent playlist passed');
    if(process.env.TEST_BROWSER==='1'){
      const {chromium}=require('playwright');
      browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE||undefined,args:['--no-sandbox'],headless:true});
      const ctx=await browser.newContext({viewport:{width:390,height:810},isMobile:true,hasTouch:true});
      let external=0;await ctx.route('https://telegram.org/**',r=>{external++;return r.abort()});
      await ctx.addInitScript(v=>{if(navigator.onLine) window.Telegram={WebApp:{initData:v,ready(){}}}},signed());
      const page=await ctx.newPage(),broken=[];
      page.on('pageerror',e=>broken.push(e.message));
      await page.goto(base);
      await page.getByText('Личная коллекция, поиск и плейлисты.').waitFor();
      await page.getByRole('button',{name:'Поиск',exact:true}).click();
      await page.getByPlaceholder('Исполнитель или название').fill('тестовый тон');
      await page.getByRole('button',{name:'Найти',exact:true}).click();
      await page.getByRole('link',{name:'Источник',exact:true}).first().waitFor();
      await page.getByRole('button',{name:'Воспроизвести Fixture — Тестовый тон',exact:true}).click();
      await page.waitForFunction(()=>document.querySelector('audio').currentTime>0.1);
      await page.evaluate(()=>{const s=document.querySelector('#seek');s.value='2.5';s.dispatchEvent(new Event('input'))});
      await page.waitForFunction(()=>document.querySelector('audio').currentTime>=2.5);
      await page.getByRole('button',{name:'Моя музыка',exact:true}).click();
      await page.locator('#file-input').setInputFiles(local);
      await page.getByText('Импортировано на это устройство: 1.',{exact:false}).waitFor();
      await page.evaluate(()=>navigator.serviceWorker.ready);
      await page.waitForFunction(()=>!!navigator.serviceWorker.controller);
      await ctx.setOffline(true);await page.reload();
      await page.getByRole('button',{name:'Скачанные',exact:false}).click();
      await page.getByRole('button',{name:'Воспроизвести Тестовый тон',exact:true}).click();
      await page.waitForFunction(()=>document.querySelector('audio').currentTime>0.1);
      assert.deepEqual(broken,[]);
      assert.equal(external,0);
      console.log('Chromium: mobile viewport, playback and seek, local import, loaded offline after reload, playback without Internet passed');
    }
  }finally{
    if(browser)await browser.close();
    if(server&&!server.killed){const closed=new Promise(r=>server.once('close',r));server.kill();await closed;}
    await fsp.rm(data,{recursive:true,force:true});
  }
}
main().catch(e=>{console.error(e);process.exitCode=1;});
