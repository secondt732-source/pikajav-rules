#!/usr/bin/env node
/** 词典缺档档案补全：AV League 站内搜索精确匹配 -> 资料页建档；保留已有字段。 */
import { spawnSync } from 'node:child_process';
import { readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const SCRIPT_FILE=fileURLToPath(import.meta.url); const ROOT=path.resolve(path.dirname(SCRIPT_FILE),'..');
if((process.env.HTTPS_PROXY||process.env.https_proxy)&&process.env.NODE_USE_ENV_PROXY!=='1'){const c=spawnSync(process.execPath,[SCRIPT_FILE,...process.argv.slice(2)],{stdio:'inherit',env:{...process.env,NODE_USE_ENV_PROXY:'1'}});process.exit(c.status??1);}
const UA='Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const BASE='https://www.av-league.com'; const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const norm=s=>String(s??'').normalize('NFKC').toLowerCase().replace(/[\s・･·\-_()（）]/g,'');
const today=new Date().toISOString().slice(0,10);
async function fetchText(url,retries=4){let e;for(let a=1;a<=retries;a++){try{const r=await fetch(url,{headers:{'user-agent':UA},signal:AbortSignal.timeout(20000)});if(!r.ok)throw new Error(r.status);return await r.text();}catch(err){e=err;if(a<retries)await sleep(400*a);}}throw e;}
function strip(s){return String(s??'').replace(/&amp;/g,'&').replace(/<[^>]+>/g,' ').replace(/\s+/g,' ').trim();}
function parseSearch(html){const out=[];for(const chunk of html.split('<article class="l-box">').slice(1)){const m=chunk.match(/<div class="l-name"><a href="\/actress\/(\d+)\.html">([\s\S]*?)<\/a>/);if(!m)continue;const img=chunk.match(/<img src="([^"]+)"/);const alias=chunk.match(/search-alias">([\s\S]*?)<\/p>/);out.push({id:m[1],name:strip(m[2]),imageUrl:img?new URL(img[1],BASE).href:'',aliasText:alias?strip(alias[1]):''});}return out;}
function parseProfile(html){const g=re=>{const m=html.match(re);return m?m[1]:null;};const birth=html.match(/(\d{4})年(\d{1,2})月(\d{1,2})日/);const ageM=html.match(/[（(](\d{2})歳[）)]/);let age=ageM?Number(ageM[1]):null;if(!age&&birth){const n=new Date();age=n.getFullYear()-Number(birth[1]);if(n.getMonth()+1<Number(birth[2]))age--;}const bwh=g(/(B:\d+\s*[（(][^）)]+[）)]\s*\/\s*W:\d+\s*\/\s*H:\d+)/);return{totalCount:g(/<th scope="row">出演数<\/th><td>\s*(\d+)本/)?Number(g(/<th scope="row">出演数<\/th><td>\s*(\d+)本/)):null,soloCount:g(/<th scope="row">単体本数<\/th><td>\s*(\d+)本/)?Number(g(/<th scope="row">単体本数<\/th><td>\s*(\d+)本/)):null,cup:(g(/B:\d+\s*[（(]([^）)]+)[）)]/)||'').replace(/カップ/g,'')||null,avatarUrl:g(/<meta property="og:image" content="([^"]+)"/i)||'',birthday:birth?`${birth[1]}-${String(birth[2]).padStart(2,'0')}-${String(birth[3]).padStart(2,'0')}`:null,age,heightCm:g(/(\d{3})\s*cm/i)?Number(g(/(\d{3})\s*cm/i)):null,measurements:bwh?bwh.replace(/\s+/g,' '):null,debutYear:g(/デビュー[^<0-9]{0,20}(\d{4})年/)?Number(g(/デビュー[^<0-9]{0,20}(\d{4})年/)):null};}
async function pool(items,conc,fn){let cur=0,done=0;await Promise.all(Array.from({length:Math.min(conc,items.length)},async()=>{while(cur<items.length){const i=cur++;await fn(items[i]);if(++done%50===0||done===items.length)console.error(`[fill] ${done}/${items.length}`);}}));}
async function main(){
  const dict=JSON.parse(await readFile(path.join(ROOT,'actress_zh_map.json'),'utf8'));
  const profData=JSON.parse(await readFile(path.join(ROOT,'actress_profiles.json'),'utf8'));
  const profiles=profData.profiles; const before=Object.keys(profiles).length;
  const pk=new Set();for(const[k,v]of Object.entries(profiles)){pk.add(norm(k));if(v.native)pk.add(norm(v.native));}
  const missing=dict.entries.filter(e=>!pk.has(norm(e.native)));
  console.error(`[fill] profiles=${before} dictMissing=${missing.length}`);
  let ok=0,noMatch=0,fail=0; const noMatchNames=[];
  await pool(missing,6,async(e)=>{
    const names=[e.native,...(e.aliases||[]).filter(a=>/[぀-ヿ一-鿿]/.test(a))];
    let row=null;
    for(const name of [...new Set(names)]){
      try{
        const html=await fetchText(`${BASE}/search/search.php?k=${encodeURIComponent(name)}`);
        const rows=parseSearch(html);
        row=rows.find(r=>norm(r.name)===norm(name))||rows.find(r=>names.some(n=>norm(r.name)===norm(n)))||rows.find(r=>r.aliasText&&names.some(n=>r.aliasText.includes(n)));
        if(row)break;
      }catch{fail++;}
    }
    if(!row){noMatch++;noMatchNames.push(e.native);return;}
    try{
      const html=await fetchText(`${BASE}/actress/${row.id}.html`);
      const p=parseProfile(html); const prev=profiles[e.native]||{};
      profiles[e.native]={...prev,zh:e.zh||prev.zh||row.name,native:e.native,romaji:e.romaji||prev.romaji||null,avatarUrl:p.avatarUrl||row.imageUrl||prev.avatarUrl||'',age:p.age??prev.age??null,birthday:p.birthday??prev.birthday??null,heightCm:p.heightCm??prev.heightCm??null,measurements:p.measurements??prev.measurements??null,cup:p.cup||prev.cup||null,debutYear:p.debutYear??prev.debutYear??null,soloCount:p.soloCount??prev.soloCount??null,totalCount:p.totalCount??prev.totalCount??null,ratingScore:prev.ratingScore??null,votes:prev.votes??null};
      ok++;
    }catch{fail++;}
  });
  profData.updatedAt=today;profData.count=Object.keys(profiles).length;profData.profiles=profiles;
  const text=JSON.stringify(profData)+'\n';const tmp=path.join(ROOT,'actress_profiles.json.tmp.'+process.pid);await writeFile(tmp,text,'utf8');await rename(tmp,path.join(ROOT,'actress_profiles.json'));
  console.log(JSON.stringify({before,after:profData.count,ok,noMatch,fail,noMatchSample:noMatchNames.slice(0,40)},null,2));
}
main().catch(e=>{console.error(e?.stack||e);process.exit(1);});
