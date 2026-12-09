const d = JSON.parse(require('fs').readFileSync('/tmp/am.json','utf8'));
const sells = d.data.filter(o=>o.type==='sell' && o.visible);
console.log('orders', d.data.length, 'sells', sells.length, 'cheapest', sells.sort((a,b)=>a.platinum-b.platinum).slice(0,3).map(o=>o.platinum));
