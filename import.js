'use strict';

const recordingText=s=>s.normalize('NFKC').toLocaleLowerCase().replace(/ё/g,'е').replace(/[^\p{L}\p{N}]+/gu,' ').trim().replace(/бульв(?:а(?:р(?: д(?:е(?:п(?:о)?)?)?)?)?)?(?= |$)/g,'boulevard depo').replace(/фара(?:о(?:н)?)?(?= |$)/g,'pharaoh');
