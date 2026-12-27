import test from 'node:test';
import assert from 'node:assert/strict';
import { boundedFindings } from '../core/execution/context-budget.js';
import { sourcedFinding, researchSources, webReferences, inheritResearch, researchMetadata } from '../core/execution/web-references.js';

const page = 'https://example.net/docs/Name_(term)';
const result = {isError:false,meta:{truncated:false,statusCode:200,url:page}};
const search = {isError:false,meta:{truncated:false,sources:[{url:page},{url:'https://example.org/topics/2'}]}};
const r = (url, partial=false)=>({isError:false,meta:{truncated:partial,statusCode:200,url}});

test('a snippet is not a read, a read is not a search, and exact addresses are distinct',()=>{
  for (const prompt of ['Открой в интернете '+page+' и найди номер.', 'Пожалуйста, прочитай [описание]('+page+').',
    'Сверь название через web_fetch. '+page, 'Open '+page+'#part.', 'Please read <'+page+'>']) {
    const ledger=researchSources(prompt), out={};
    assert.ok(ledger.add('web_search',search));
    assert.equal(ledger.fulfilled(),false,prompt);
    assert.ok(ledger.add('web_fetch',r(page+'-2')));
    assert.equal(ledger.fulfilled(),false,prompt);
    assert.equal(ledger.add('web_fetch',{...result,meta:{...result.meta,statusCode:404}}),false);
    ledger.retain(out);assert.deepEqual(researchMetadata(page,[out]),{});
    assert.ok(ledger.add('web_fetch',result));
    assert.equal(ledger.fulfilled(),true);
  }
  for(const prompt of ['Найди через web_search и дай ссылку.','Find the title using web_search.']) {
    const ledger=researchSources(prompt);
    ledger.add('web_fetch',result);assert.equal(ledger.fulfilled(),false);
    ledger.add('web_search',search);assert.equal(ledger.fulfilled(),true);
  }
  for(const prompt of ['Найди в интернете ограничение для '+page, 'Check the title. Use web_search or web_fetch.']){
    const ledger=researchSources(prompt);ledger.add('web_search',search);assert.ok(ledger.fulfilled());
  }
});

test('receipts store only positions for distinct links in the visible answer, never URLs, evidence or prompts',()=>{
  const text='Сводка 🐋 [путь]('+page+'#p). Затем https://example.org/topics/2, '+page+' и <https://example.net/unknown>.';
  const one=researchSources(), two=researchSources();
  const a={}, b={}, ignored={}, lane1={}, lane2={};
  one.add('web_search',search);one.retain(a);inheritResearch(lane1,a);
  two.add('web_fetch',r(new URL('/after',page).href,true),page);two.retain(b);inheritResearch(lane2,b);
  const review=researchMetadata(text,[lane2,lane1,ignored]);
  assert.equal(review.webSources.pages,1);assert.equal(review.webSources.found,2);
  assert.deepEqual(review.webSources.references.map(({start,end,via,partial})=>[text.slice(start,end),via,partial]),[
    [page+'#p','read',true],['https://example.org/topics/2','search',undefined],['https://example.net/unknown','unseen',undefined],
  ]);
  assert.doesNotMatch(JSON.stringify([a,b,ignored,lane1,lane2,review]),/example\.|https|unknown|after|topics/i);
  assert.deepEqual(researchMetadata(text,[ignored]),{});
  assert.equal(researchMetadata(text,[lane1]).webSources.references[0].via,'search');
  inheritResearch(lane1,ignored);assert.deepEqual(researchMetadata(text,[lane1]),{});
});

test('page fragments share a resource, queries do not, and partial details never override a complete read',()=>{
  const a=researchSources('Read '+page+'?x=3#intro'), out={};
  a.add('web_fetch',result);assert.equal(a.fulfilled(),false);
  for (const partial of [true,false,true]) a.add('web_fetch',r(page+'?x=3',partial));
  assert.ok(a.fulfilled());a.retain(out);
  const body='[A]('+page+'?x=3#other) [B]('+page+'?x=4) [C]('+page+')';
  const m=researchMetadata(body,[out]).webSources;
  assert.equal(m.pages,2);assert.deepEqual(m.references.map(x=>x.via),['read','unseen','read']);
  assert.ok(!m.references[0].partial);
  assert.equal(researchMetadata('Нет ссылок',[out]).webSources.references.length,0);
  assert.equal(researchMetadata(Array.from({length:200},(_,i)=>'https://example.org/'+i).join('\n'),[out]).webSources.more,true);
});

test('long, balanced source addresses survive a compact synthesis when the byte budget permits',()=>{
  const long=page+'?p='+'x'.repeat(360);
  const text='[Название]('+long+'). [Другой](https://example.org/).';
  assert.deepEqual([...webReferences(text)].map(x=>x.href),[long,'https://example.org/']);
  const rows=[{index:1,title:'тема',bodyMarkdown:'Я'.repeat(5000)+text}];
  const findings=boundedFindings(rows,1600);
  assert.deepEqual(findings[0].sourceReferences,[long,'https://example.org/']);
  assert.ok(Buffer.byteLength(JSON.stringify(findings))<=1600);
  assert.doesNotMatch(findings[0].findings,/example\.net|x{80}/);
  const smaller=boundedFindings(rows,320);
  assert.ok(Buffer.byteLength(JSON.stringify(smaller))<=320);
  assert.ok(!JSON.stringify(smaller).includes('x'.repeat(50)));
});

test('unseen worker links never become source candidates for the synthesizer',()=>{
  const ledger = researchSources(), original = {}, real = 'https://example.org/topics/2';
  const lane = { title: 'Source', bodyMarkdown: 'Read [' + page + '](' + page + '#a) https://madeup.example/path then '
    + real + ' and ' + real + '?extra=true or [novel](https://madeup.example/path).' };
  assert.equal(sourcedFinding(lane), lane);
  ledger.add('web_fetch', result);
  ledger.add('web_search', search);
  ledger.retain(original);
  inheritResearch(lane, original);
  const filtered = sourcedFinding(lane);
  assert.ok(filtered.bodyMarkdown.includes(page + '#a'));
  assert.ok(filtered.bodyMarkdown.includes(real));
  assert.doesNotMatch(filtered.bodyMarkdown, /madeup|extra=true/);
  assert.equal(filtered.bodyMarkdown.match(/unverified address omitted/g).length, 3);
  assert.match(lane.bodyMarkdown, /madeup/);
  assert.equal(filtered.title, lane.title);
});
