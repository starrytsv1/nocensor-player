'use strict';

const recordingText=s=>s.normalize('NFKC').toLocaleLowerCase().replace(/ё/g,'е').replace(/[^\p{L}\p{N}]+/gu,' ').trim();
async function resolveImported(id,offline=false){
  const info=result(id),target=recordingText(label(id));
  const local=[...await getKeys().catch(()=>[]),...tracks].filter(item=>recordingText(label(item))===target);
  if(local.length||!linked||!navigator.onLine||!info.artist)return offline?local:local[0]||null;
  const artist=info.artist.split(/, | feat\. | ft\. /i)[0];
  const title=info.title.replace(/\s*[(\[]feat\..*$/i,'');
  const matches=new Map();
  for(const query of new Set([info.artist+' '+info.title,artist+' '+title])){
    let rows;
    try{rows=await api('/api/search?q='+encodeURIComponent(query.slice(0,120)))}
    catch(e){if(offline&&!matches.size)throw e;continue}
    for(const x of rows){
      const t=recordingText(x.title||''),a=recordingText(x.artist||'');
      if(t!==target&&!(x.source!=='library'&&[recordingText(info.artist),recordingText(artist)].includes(a)&&[recordingText(info.title),recordingText(title)].includes(t)))continue;
      const candidate=x.source==='library'?x.name:(x.source==='audius'?'au:':'sc:')+JSON.stringify(x);
      if(!offline)return candidate;
      if(x.downloadable!==false)matches.set(trackKey(candidate),candidate);
    }
    if(matches.size)break;
  }
  return offline?[...matches.values()].slice(0,3):null;
}

function importReference(source,title,artist){
  if(typeof title!=='string'||!title.trim())return null;
  return 'ref:'+JSON.stringify({source,title:title.trim().slice(0,240),artist:typeof artist==='string'?artist.trim().slice(0,200):''});
}

function importGroup(name,rows,convert){
  const ids=rows.map(convert).filter(Boolean);
  return {name:String(name||'Моя музыка').slice(0,80),ids,skipped:rows.length-ids.length};
}

function spotifyGroups(data){
  const ref=t=>t&&importReference('Spotify',t.trackName||t.track,t.artistName||t.artist);
  if(Array.isArray(data.playlists))return data.playlists.filter(p=>p&&Array.isArray(p.items))
    .map(p=>importGroup(p.name,p.items,item=>ref(item?.track)));
  if(Array.isArray(data.tracks))return [importGroup('Любимые треки Spotify',data.tracks,ref)];
  throw Error('Выбери Playlist*.json или YourLibrary.json из распакованного архива Spotify.');
}

function appleGroups(text){
  const doc=new DOMParser().parseFromString(text,'application/xml');
  const root=doc.querySelector('plist > dict');
  if(!root||doc.querySelector('parsererror'))throw Error('Выбери XML, экспортированный из Медиатеки Apple Music или iTunes.');
  function fields(dict){
    const out=new Map();
    for(const key of dict?.children||[])if(key.tagName==='key')out.set(key.textContent,key.nextElementSibling);
    return out;
  }
  const top=fields(root),tracks=new Map();
  for(const [key,dict] of fields(top.get('Tracks'))){
    const record=fields(dict);
    tracks.set(key,importReference('Apple Music',record.get('Name')?.textContent,record.get('Artist')?.textContent));
  }
  const groups=[];
  for(const dict of top.get('Playlists')?.children||[]){
    const p=fields(dict),items=p.get('Playlist Items');
    if(items)groups.push(importGroup(p.get('Name')?.textContent,[...items.children],item=>tracks.get(fields(item).get('Track ID')?.textContent)));
  }
  if(!groups.length&&tracks.size)groups.push(importGroup('Медиатека Apple Music',[...tracks.values()],id=>id));
  return groups;
}

function importScreen(){
  clear('import','Перенести плейлист','Перенеси список песен в свою библиотеку.');
  const method=node('select');method.setAttribute('aria-label','Музыкальный сервис');
  for(const source of ['SoundCloud','Spotify','Apple Music'])method.append(node('option','',source));
  const controls=node('div'),preview=node('div');app.append(method,controls,preview);
  let version=0;
  function render(){
    const current=++version;controls.replaceChildren();preview.replaceChildren();
    async function previewGroups(read){
      preview.textContent='Читаю подборку…';
      try{
        const groups=await read();
        if(version!==current||appView!=='import')return;
        if(!groups.length)throw Error('В файле нет музыкальных подборок.');
        preview.replaceChildren();
        const pick=node('select');pick.setAttribute('aria-label','Плейлист для переноса');
        groups.forEach((g,i)=>{const option=node('option','',g.name+' · '+g.ids.length);option.value=i;pick.append(option)});
        if(groups.length>1){const all=node('option','','Все плейлисты ('+groups.length+')');all.value='all';pick.prepend(all);pick.value='all'}
        const selected=()=>pick.value==='all'?groups:[groups[Number(pick.value)]];
        const where=node('select');where.setAttribute('aria-label','Где сохранить');
        if(linked&&cloudPlaylistsReady&&navigator.onLine){const cloud=node('option','','В Telegram');cloud.value='cloud';where.append(cloud)}
        const device=node('option','','На этом устройстве');device.value='local';where.append(device);
        const details=node('p','help'),save=button('Перенести',async()=>{
          save.disabled=true;
          try{
            const batch=selected(),kind=where.value;
            const candidates=new Map();
            const available=[...tracks,...await getKeys().catch(()=>[])];
            for(const id of available){
              if(kind==='cloud'&&localItem(id))continue;
              candidates.set(recordingText(label(id)),id);
            }
            const imported=[];let added=0;
            if(await changeCollection(kind,dest=>{
              for(const g of batch){
                const ids=g.ids.map(id=>id.startsWith('ref:')&&result(id).artist?candidates.get(recordingText(label(id)))||id:id);
                const title=g.name.trim().slice(0,80)||'Мой плейлист';
                let name=title;
                for(let i=2;Object.hasOwn(dest,name);i++){
                  if(dest[name].length===ids.length&&dest[name].every((id,j)=>trackKey(id)===trackKey(ids[j])))break;
                  name=title.slice(0,72)+' ('+i+')';
                }
                if(!Object.hasOwn(dest,name)){dest[name]=ids;added++}
                imported.push({name,ids});
              }
            })){
              if(imported.length===1){const {name,ids}=imported[0];showList(name,ids,kind);
                notice(added?'Перенесено: '+ids.length+'.':'Этот плейлист уже перенесён.');
              }else{home();notice('Добавлено плейлистов: '+added+'. Уже в библиотеке: '+(imported.length-added)+'.')}
            }
          }catch{notice('Не удалось перенести плейлист.',true)}finally{save.disabled=false}
        },'primary');
        function update(){
          const batch=selected(),count=batch.reduce((n,g)=>n+g.ids.length,0),skipped=batch.reduce((n,g)=>n+g.skipped,0);
          const large=where.value==='cloud'&&batch.some(g=>g.ids.length>1000);
          save.disabled=large;
          details.textContent='Песен: '+count+'. '+(skipped?'Пропущено недоступных или немузыкальных записей: '+skipped+'. ':'')+
            (large?'Лимит облачного плейлиста — 1000 песен. Выбери сохранение на устройстве.':'');
        }
        pick.onchange=where.onchange=update;preview.append(pick,where,details,save);update();
      }catch(e){if(version===current)preview.textContent=e.message}
    }
    if(method.value==='SoundCloud'){
      const input=node('input');input.type='url';input.placeholder='https://soundcloud.com/…';input.setAttribute('aria-label','Ссылка SoundCloud');
      const read=button('Прочитать ссылку',async()=>{
        read.disabled=true;
        await previewGroups(async()=>{
          if(!linked)throw Error('Для чтения ссылки открой плеер из Telegram с интернетом.');
          const response=await serverFetch('/api/import/soundcloud',{method:'POST',headers:authHeaders({'content-type':'application/json'}),body:JSON.stringify({url:input.value.trim()}),signal:AbortSignal.timeout(55000)});
          const set=await response.json();if(!response.ok)throw Error(set.error||'Источник не ответил.');
          return [{name:set.name,ids:set.tracks.map(x=>'sc:'+JSON.stringify(x)),skipped:set.skipped}];
        });read.disabled=false;
      });
      controls.append(node('p','help','Вставь ссылку на публичный плейлист или на лайки профиля (/likes).'),input,read);
    }else{
      const spotify=method.value==='Spotify';
      const input=node('input');input.type='file';input.accept=spotify?'.json':'.xml';
      input.onchange=async()=>{const file=input.files[0];if(!file)return;input.disabled=true;
        await previewGroups(async()=>{
          const bytes=await file.arrayBuffer();
          const bom=new Uint8Array(bytes,0,Math.min(2,bytes.byteLength));
          const encoding=bom[0]===255&&bom[1]===254?'utf-16le':bom[0]===254&&bom[1]===255?'utf-16be':'utf-8';
          const text=new TextDecoder(encoding).decode(bytes);
          if(!spotify)return appleGroups(text);
          let data;try{data=JSON.parse(text)}catch{throw Error('Не удалось прочитать JSON. Распакуй архив Spotify и выбери файл плейлиста.')}
          return spotifyGroups(data||{});
        });input.disabled=false;
      };
      controls.append(node('p','help',spotify?'Выгрузи данные аккаунта Spotify, распакуй ZIP и выбери Playlist*.json или YourLibrary.json.':'В Apple Music или iTunes на компьютере экспортируй плейлист или медиатеку в формате XML.'),input,
        node('p','help','Порядок песен сохранится. Для песен без совпадения в библиотеке можно выбрать запись через поиск.'));
    }
  }
  method.onchange=render;render();
}
