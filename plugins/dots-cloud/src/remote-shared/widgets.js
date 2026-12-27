// Telegram Widgets, profile 1. Only constant code goes in html. The private
// message's chat_data supplies text (textContent) and prices, never markup.
// Keep each document below 4096 bytes deflated with zlib level 9.
const base = `
*{box-sizing:border-box}
body{margin:0;padding:14px;background:#fff9f1;color:#32211c;
 --soft:#795e52;--accent:#ad3d1c;--ink:white;--line:#ead9c8;--panel:#f5eadd;
 font:14px/1.3 system-ui}
body.dark{background:#261f21;color:#fff4df;--soft:#dec7b8;--accent:#ffa884;--ink:#37190e;--line:#513e38;--panel:#403134}
main{max-width:420px;margin:auto}
header,footer,.row{display:flex;align-items:center;justify-content:space-between;gap:6px}
header{color:var(--soft);font-size:13px;font-weight:600}
.brand{color:var(--accent);display:flex;align-items:center;gap:5px;font-size:15px}
#title{font-size:20px;line-height:1.2;font-weight:750;margin:7px 0;overflow-wrap:anywhere}
button{color:inherit;background:var(--panel);padding:0;border:0;border-radius:12px;
 min-width:0;font:inherit;font-weight:600;cursor:pointer}
button:active{transform:scale(.97)}
button.on,#send{background:var(--accent);border-color:var(--accent);color:var(--ink)}
#send{width:100%;height:44px}
#send:disabled{background:var(--panel);color:var(--soft);opacity:1}
#note{color:var(--soft);font-size:13px;text-align:center;margin-top:8px}
#note:empty{display:none}
.done button{opacity:1;cursor:auto}
@media(max-width:279px){body{padding:9px}#title{font-size:17px}header{font-size:12px}}
`;
const brand = `<span class="brand"><svg width="29" height="27" viewBox="0 0 64 64"><path fill="currentColor" fill-rule="evenodd" d="M3 20Q9 20 14 24Q16 17 22 12Q26 16 26 22C30 16 35 12 42 12C54 12 62 21 62 34C62 47 52 54 37 54C17 54 3 41 3 20ZM31 33a4 4 0 1 0 8 0a4 4 0 1 0-8 0ZM45 33a4 4 0 1 0 8 0a4 4 0 1 0-8 0Z"/></svg>Dots</span>`;
const hallStyles = `
#screen{text-align:center;height:36px;margin:12px 0 5px;color:var(--soft);
 letter-spacing:3px;font-size:10px;font-weight:bold;background:radial-gradient(ellipse at top,#ffab6238,transparent 70%)}
#screen svg{display:block;width:100%;height:12px;color:var(--accent)}
#map{display:grid;grid-template-columns:14px repeat(3,1fr) 2% repeat(3,1fr) 14px;
 gap:5px;align-items:center;text-align:center;font-size:12px;color:var(--soft)}
.a{background:#f7d8ac;color:#603610}
.b{background:#f3b9a2;color:#612519}
.c{background:#d7c3e1;color:#4f3158}
.dark .a{background:#61492e;color:#ffe1b9}
.dark .b{background:#713e34;color:#ffdfcb}
.dark .c{background:#563d5a;color:#f8dafc}
#map button{border-radius:10px 10px 6px 6px;height:clamp(29px,11vw,42px);
 font-size:14px;border-bottom:3px solid #41170927}
#map .on{background:var(--accent);color:var(--ink);font-size:16px}
#map .taken{color:var(--soft);background:var(--panel);border:0;opacity:1}
#key{display:flex;justify-content:center;gap:12px;font-size:12px;margin:13px 0;color:var(--soft)}
#key i{display:inline-block;width:11px;height:11px;border-radius:4px 4px 2px 2px;margin-right:4px}
#pair{font-size:13px;width:100%;min-height:38px;padding:5px;color:var(--accent);margin-bottom:10px}
footer{border-top:1px dashed var(--line);min-height:56px;font-size:13px}
#sum{font-weight:bold;font-size:19px;white-space:nowrap}
@media(max-width:279px){
 #map{gap:3px;grid-template-columns:10px repeat(3,1fr) 2% repeat(3,1fr) 10px}
 #map button{font-size:12px}
 #key{gap:7px;font-size:11px}#key i{width:8px;height:9px;margin-right:2px}
 footer,#pair{font-size:12px}#sum{font-size:15px}
}
`;
const hallBody = `
<div id="screen"><svg viewBox="0 0 300 12"><path d="M6 9Q150 -5 294 9" stroke="currentColor" fill="none" stroke-width="3" stroke-linecap="round"/></svg>ЭКРАН</div>
<div id="map"></div>
<div id="key"></div>
<button id="pair"></button>
<footer><div id="places"></div><span id="sum"></span></footer>`;
const hallScript = `
const map=get('map'), key=get('key'), buttons=[];
const name=i=>'Ряд '+(1+Math.floor(i/6))+' · место '+(i%6+1);
const money=n=>String(n).replace(/(\\d)(\\d{3})$/,'$1 $2')+' ₽';
const prices=[...new Set(d.prices.filter(Boolean))];
prices.forEach((v,j)=>{
 const tag=add(key,'span');
 add(tag,'i').className='abc'[j];
 add(tag,'span',v+' ₽');
});
d.prices.forEach((price,i)=>{
 const n=i%6+1,r=Math.floor(i/6)+1;
 if(n===1)add(map,'span',r);
 if(n===4)add(map,'span');
 const b=add(map,'button');
 buttons.push(b);
 b.setAttribute('aria-label',name(i)+(price?' · '+price+' ₽':' занято'));
 if(price)b.onclick=()=>{
  if(locked)return;
  if(picks.includes(i))picks=picks.filter(n=>n!==i);
  else if(picks.length<2)picks.push(i);
  else{note.textContent='Снимите отметку с одного места.';return}
  refresh();
 };
 else b.disabled=true;
 if(n===6)add(map,'span',r);
});
function draw(){
 buttons.forEach((b,i)=>{
  const price=d.prices[i], on=picks.includes(i);
  b.setAttribute('aria-pressed',String(on));
  b.className=on?'on':price?'abc'[prices.indexOf(price)]:'taken';
  b.textContent=on?'✓':!price?'×':i?i%6+1:'♿';
 });
 const places=get('places');
 places.textContent=picks.length?'':'Выберите до двух мест';
 picks.forEach(i=>add(places,'div',name(i)));
 get('sum').textContent=money(picks.reduce((n,i)=>n+d.prices[i],0));
 const pair=get('pair');
 const i=d.pairs.find(n=>!picks.length||picks.length===1&&[n,n+1].includes(picks[0]));
 const [a,b]=[...picks].sort((a,b)=>a-b);
 const apart=a%6===2&&b===a+1;
 pair.textContent=i==null?(apart?'Между местами проход · ':'')+'Сбросить':
  (picks.length?'Добавить рядом':'Два рядом')+' · ряд '+(Math.floor(i/6)+1)+', '+(i%6+1)+' и '+(i%6+2)+' · '+money(d.prices[i]+d.prices[i+1]);
 pair.onclick=()=>{
  if(locked)return;
  picks=i==null?[]:[i,i+1];
  refresh();
 };
}
`;
const pollStyles = `
#list{margin:14px 0}
#list button{display:flex;align-items:center;gap:10px;width:100%;min-height:50px;
 padding:10px;text-align:left;margin-bottom:7px;overflow-wrap:anywhere}
#list b{display:block;min-width:28px;line-height:28px;border-radius:50%;text-align:center;
 background:#fff8;color:#492415;font-size:13px}
#list .on b{background:#fff4df}
.row{margin:9px 0;font-size:13px}
.row button{padding:9px 15px}
#picked{font-size:13px;margin:12px 0;color:var(--soft)}
@media(max-width:279px){#list button{padding:7px;font-size:13px;gap:6px}#list b{min-width:22px;line-height:22px}}
`;
const pollBody = `
<div id="list"></div>
<div class="row" id="nav"><button id="prev">‹</button><span id="page"></span><button id="next">›</button></div>
<div id="picked"></div>`;
const pollScript = `
let page=0;
const pages=Math.ceil(d.options.length/3);
get('prev').onclick=()=>{if(!locked&&page){page--;draw()}};
get('next').onclick=()=>{if(!locked&&page+1<pages){page++;draw()}};
function draw(){
 const list=get('list');
 list.textContent='';
 d.options.slice(page*3,page*3+3).forEach((value,k)=>{
  const i=page*3+k,b=add(list,'button'), on=picks.includes(i);
  b.className=on?'on':'';
  add(b,'b',on?'✓':i+1);
  add(b,'span',value);
  b.onclick=()=>{if(!locked){picks=on?[]:[i];refresh()}};
 });
 get('nav').style.display=pages>1?'flex':'none';
 get('page').textContent=(page+1)+' из '+pages;
 get('prev').disabled=!page;
 get('next').disabled=page===pages-1;
 get('picked').textContent=picks.length?'Выбран вариант № '+(picks[0]+1):'Выберите один вариант';
}
`;

function template(style, body, script) {
  return `<style>${base}${style}</style><main>
<header>${brand}<span id="meta"></span></header>
<div id="title"></div>${body}
<button id="send" disabled>Проверить выбор</button>
<div id="note"></div></main>
<script>
const W=window.TelegramWidget;
const get=id=>document.querySelector('#'+id), send=get('send'), note=get('note');
if(!W||!W.chatData)note.textContent='Откройте карточку в личном чате с ботом.';
else{
 const theme=()=>document.body.className=W.colorScheme;
 theme();
 W.onEvent('themeChanged',theme);
 const d=JSON.parse(W.chatData);
 get('title').textContent=d.title;
 get('meta').textContent=d.meta;
 let picks=[],locked=false;
 function add(parent,tag,text=''){
  const el=document.createElement(tag);
  el.textContent=text;
  parent.appendChild(el);
  return el;
 }
 function refresh(){
  note.textContent='';
  send.disabled=!picks.length;
  draw();
 }
 ${script}
 send.onclick=async()=>{
  if(!picks.length||locked)return;
  locked=send.disabled=true;
  note.textContent='';
  send.textContent='Проверяю…';
  let code;
  try{code=(await W.request((d.prices?'s:':'p:')+picks.join(','))).result}
  catch(e){code=e.code}
  if(code==='received'||code==='expired'){
   send.textContent=code==='received'?'Передано в Dots':'Карточка устарела';
   document.querySelector('main').className='done';
   document.querySelectorAll('button').forEach(b=>b.disabled=true);
   const pair=get('pair');
   if(pair)pair.style.display='none';
  }else{
   locked=send.disabled=false;
   send.textContent='Проверить выбор';
   note.textContent=code==='RATE_LIMITED'||code==='BUSY'?'Подождите несколько секунд.':
    code==='NOT_ALLOWED'?'Откройте версию с кнопками.':'Нет подтверждения. Проверьте чат.';
  }
 };
 refresh();
 W.ready();
}
</script>`;
}

const hallHtml = template(hallStyles, hallBody, hallScript);
const pollHtml = template(pollStyles, pollBody, pollScript);

// Match the desktop suggestion in physical coordinates. Column 3 is an
// aisle, so places 3 and 4 can be chosen separately but never form a pair.
export function nearby(hall) {
  const pairs = [];
  for (const [r, row] of hall.entries()) {
    for (let col = 0; col < row.length - 1; col++) {
      const a = row[col], b = row[col + 1];
      if (col === 2 || !a || !b || a.type !== b.type || !['стандарт', 'комфорт'].includes(a.type)) continue;
      const x = col < 3 ? col : col + 1;
      const distance = (2 * x + 2 - 7) ** 2 + (2 * r + 1 - hall.length) ** 2;
      pairs.push({ index: a.id, price: a.price + b.price, distance });
    }
  }
  return pairs.sort((a, b) => a.price - b.price || a.distance - b.distance).map(p => p.index);
}

// A widget cannot scroll. Switch long choices to the paginated keyboard,
// where Telegram can display their full labels above the buttons.
export function choiceWidget(draft, movie, hall) {
  let data, caption;
  if (draft.seats) {
    const [title, time, room] = movie.split(' · ');
    data = { title, meta: time + ' · ' + room, prices: hall.flat().map(s => s?.price || 0), pairs: nearby(hall) };
    caption = 'Демо · ' + movie + '. Без бронирования.\n× занято · ♿ ряд 1, место 1. С кнопками — /seats.';
  } else {
    if (draft.label.length > 42 || draft.options.some(v => v.length > 32)) return;
    data = { title: draft.label, meta: 'Один ответ', options: draft.options };
    caption = 'Личный выбор. Для версии с кнопками замените начало команды на /choose.';
  }
  const chat_data = JSON.stringify(data);
  if (Buffer.byteLength(chat_data) > 1024) return;
  return { html: draft.seats ? hallHtml : pollHtml, chat_data, allow_queries: true,
    caption: caption + '\nКарточка действует до 10 минут. Проверка без вызова модели.' };
}
