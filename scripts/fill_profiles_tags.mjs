#!/usr/bin/env node
/** 扫 AV League 12 类标签目录，匹配词典缺档者建档。 */
import { spawnSync } from 'node:child_process';
import { readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const SCRIPT_FILE=fileURLToPath(import.meta.url);const ROOT=path.resolve(path.dirname(SCRIPT_FILE),'..');
if((process.env.HTTPS_PROXY||process.env.https_proxy)&&process.env.NODE_USE_ENV_PROXY!=='1'){const c=spawnSync(process.execPath,[SCRIPT_FILE,...process.argv.slice(2)],{stdio:'inherit',env:{...process.env,NODE_USE_ENV_PROXY:'1'}});process.exit(c.status??1);}
const UA='Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const BASE='https://www.av-league.com';const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const norm=s=>String(s??'').normalize('NFKC').toLowerCase().replace(/[\s・･·\-_()（）]/g,'');
const today=new Date().toISOString().slice(0,10);
async function fetchText(url,retries=4){let e;for(let a=1;a<=retries;a++){try{const r=await fetch(url,{headers:{'user-agent':UA},signal:AbortSignal.timeout(20000)});if(!r.ok)throw new Error(r.status);return await r.text();}catch(err){e=err;if(a<retries)await sleep(400*a);}}throw e;}
function strip(s){return String(s??'').replace(/&amp;/g,'&').replace(/<[^>]+>/g,' ').replace(/\s+/g,' ').trim();}
function parseList(html){const out=[];for(const chunk of html.split('<div class="l-box">').slice(1)){const m=chunk.match(/<div class="l-name">\s*<a href="\/actress\/(\d+)\.html">([\s\S]*?)<\/a>/);if(!m)continue;const img=chunk.match(/<div class="l-pic"><img[^>]+src="([^"]+)"/);const cup=chunk.match(/<span class="l-metric-badge"><strong>([^<]+)<\/strong><small>カップ<\/small><\/span>/);const vote=chunk.match(/<div class="l-vote"><i[^>]*><\/i>\s*([\d,]+)\s*<\/div>/);out.push({id:m[1],name:strip(m[2]),imageUrl:img?new URL(img[1],BASE).href:'',cup:cup?strip(cup[1]).replace(/カップ/g,''):'',votes:vote?Number(vote[1].replace(/,/g,'')):0});}return out;}
function parseProfile(html){const g=re=>{const m=html.match(re);return m?m[1]:null;};const birth=html.match(/(\d{4})年(\d{1,2})月(\d{1,2})日/);const ageM=html.match(/[（(](\d{2})歳[）)]/);let age=ageM?Number(ageM[1]):null;if(!age&&birth){const n=new Date();age=n.getFullYear()-Number(birth[1]);if(n.getMonth()+1<Number(birth[2]))age--;}const bwh=g(/(B:\d+\s*[（(][^）)]+[）)]\s*\/\s*W:\d+\s*\/\s*H:\d+)/);return{totalCount:g(/<th scope="row">出演数<\/th><td>\s*(\d+)本/)?Number(g(/<th scope="row">出演数<\/th><td>\s*(\d+)本/)):null,soloCount:g(/<th scope="row">単体本数<\/th><td>\s*(\d+)本/)?Number(g(/<th scope="row">単体本数<\/th><td>\s*(\d+)本/)):null,cup:(g(/B:\d+\s*[（(]([^）)]+)[）)]/)||'').replace(/カップ/g,'')||null,avatarUrl:g(/<meta property="og:image" content="([^"]+)"/i)||'',birthday:birth?`${birth[1]}-${String(birth[2]).padStart(2,'0')}-${String(birth[3]).padStart(2,'0')}`:null,age,heightCm:g(/(\d{3})\s*cm/i)?Number(g(/(\d{3})\s*cm/i)):null,measurements:bwh?bwh.replace(/\s+/g,' '):null,debutYear:g(/デビュー[^<0-9]{0,20}(\d{4})年/)?Number(g(/デビュー[^<0-9]{0,20}(\d{4})年/)):null};}
async function pool(items,conc,fn){let cur=0,done=0;await Promise.all(Array.from({length:Math.min(conc,items.length)},async()=>{while(cur<items.length){const i=cur++;await fn(items[i]);if(++done%100===0||done===items.length)console.error(`[tags] ${done}/${items.length}`);}}));}
async function main(){
  const dict=JSON.parse(await readFile(path.join(ROOT,'actress_zh_map.json'),'utf8'));
  const profData=JSON.parse(await readFile(path.join(ROOT,'actress_profiles.json'),'utf8'));
  const profiles=profData.profiles;const before=Object.keys(profiles).length;
  const pk=new Set();for(const[k,v]of Object.entries(profiles)){pk.add(norm(k));if(v.native)pk.add(norm(v.native));}
  const missing=dict.entries.filter(e=>!pk.has(norm(e.native)));
  const missingByNorm=new Map();for(const e of missing){missingByNorm.set(norm(e.native),e);for(const a of e.aliases||[])if(!missingByNorm.has(norm(a)))missingByNorm.set(norm(a),e);}
  const tags=[27,32,28,5,34,19,103,21,13,132,40,4];
  const urls=[];for(const c of tags)for(let p=1;p<=35;p++)urls.push(`${BASE}/actress-list/ctag/${c}_all_default_${p}.html`);
  const matched=new Map();let scanned=0;
  await pool(urls,8,async url=>{try{const rows=parseList(await fetchText(url,3));scanned+=rows.length;for(const r of rows){const e=missingByNorm.get(norm(r.name));if(e&&!matched.has(norm(e.native)))matched.set(norm(e.native),{e,row:r});}}catch{}});
  console.error(`[tags] scanned=${scanned} matchedMissing=${matched.size}/${missing.length}`);
  let ok=0,fail=0;
  await pool([...matched.values()],10,async({e,row})=>{try{const p=parseProfile(await fetchText(`${BASE}/actress/${row.id}.html`,4));const prev=profiles[e.native]||{};profiles[e.native]={...prev,zh:e.zh,native:e.native,romaji:e.romaji||prev.romaji||null,avatarUrl:p.avatarUrl||row.imageUrl||'',age:p.age,birthday:p.birthday,heightCm:p.heightCm,measurements:p.measurements,cup:p.cup||row.cup||null,debutYear:p.debutYear,soloCount:p.soloCount,totalCount:p.totalCount,ratingScore:prev.ratingScore??null,votes:row.votes>0?row.votes:(prev.votes??null)};ok++;}catch{fail++;}});
  profData.updatedAt=today;profData.count=Object.keys(profiles).length;profData.profiles=profiles;
  const tmp=path.join(ROOT,'actress_profiles.json.tmp.'+process.pid);await writeFile(tmp,JSON.stringify(profData)+'\n','utf8');await rename(tmp,path.join(ROOT,'actress_profiles.json'));
  console.log(JSON.stringify({before,after:profData.count,ok,fail,stillMissing:missing.length-ok},null,2));
}
main().catch(e=>{console.error(e?.stack||e);process.exit(1);});
