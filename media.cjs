'use strict';

const fs = require('node:fs');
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
module.exports={parseRange,serveMedia};
