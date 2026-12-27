const fs=require('node:fs');
fs.mkdirSync('public',{recursive:true});
for(const f of ['index.html','import.js','sw.js','manifest.webmanifest','icon-192.png','icon-512.png']){
  fs.copyFileSync(f,'public/'+f);
}
