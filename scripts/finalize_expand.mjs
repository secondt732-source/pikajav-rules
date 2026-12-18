#!/usr/bin/env node
/** 收尾：补空 romaji（拉丁 zh / 假名转写）、校验、manifest v9 全量 sha。 */
import { createHash } from 'node:crypto';
import { readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const today=new Date().toISOString().slice(0,10);
const norm=s=>String(s??'').normalize('NFKC').toLowerCase().replace(/[\s・･·\-_()（）]/g,'');
const ROMA={'あ':'a','い':'i','う':'u','え':'e','お':'o','か':'ka','き':'ki','く':'ku','け':'ke','こ':'ko','さ':'sa','し':'shi','す':'su','せ':'se','そ':'so','た':'ta','ち':'chi','つ':'tsu','て':'te','と':'to','な':'na','に':'ni','ぬ':'nu','ね':'ne','の':'no','は':'ha','ひ':'hi','ふ':'fu','へ':'he','ほ':'ho','ま':'ma','み':'mi','む':'mu','め':'me','も':'mo','や':'ya','ゆ':'yu','よ':'yo','ら':'ra','り':'ri','る':'ru','れ':'re','ろ':'ro','わ':'wa','を':'o','ん':'n','が':'ga','ぎ':'gi','ぐ':'gu','げ':'ge','ご':'go','ざ':'za','じ':'ji','ず':'zu','ぜ':'ze','ぞ':'zo','だ':'da','ぢ':'ji','づ':'zu','で':'de','ど':'do','ば':'ba','び':'bi','ぶ':'bu','べ':'be','ぼ':'bo','ぱ':'pa','ぴ':'pi','ぷ':'pu','ぺ':'pe','ぽ':'po','きゃ':'kya','きゅ':'kyu','きょ':'kyo','しゃ':'sha','しゅ':'shu','しょ':'sho','じゃ':'ja','じゅ':'ju','じょ':'jo','ちゃ':'cha','ちゅ':'chu','ちょ':'cho','にゃ':'nya','にゅ':'nyu','にょ':'nyo','ひゃ':'hya','ひゅ':'hyu','ひょ':'hyo','みゃ':'mya','みゅ':'myu','みょ':'myo','りゃ':'rya','りゅ':'ryu','りょ':'ryo','ぎゃ':'gya','ぎゅ':'gyu','ぎょ':'gyo','びゃ':'bya','びゅ':'byu','びょ':'byo','ぴゃ':'pya','ぴゅ':'pyu','ぴょ':'pyo','ぁ':'a','ぃ':'i','ぅ':'u','ぇ':'e','ぉ':'o','ゃ':'ya','ゅ':'yu','ょ':'yo','ゎ':'wa'};
function kataToHira(s){return s.replace(/[\u30a1-\u30f6]/g,c=>String.fromCharCode(c.charCodeAt(0)-0x60));}
function kanaRomaji(name){
  // 仅对纯假名/含假名部分转写，汉字部分跳过（无读音数据时留空由调用方判断）
  let s=kataToHira(name); let out=''; let i=0; let prevVowel='';
  while(i<s.length){
    const two=s.slice(i,i+2);
    if(ROMA[two]){out+=ROMA[two];i+=2;continue;}
    const c=s[i];
    if(c==='っ'){const nxt=ROMA[s.slice(i+1,i+3)]||ROMA[s[i+1]]||'';out+=nxt?nxt[0]:'';i++;continue;}
    if(c==='ー'){const m=out.match(/[aiueo]$/);if(m)out+=m[0];i++;continue;}
    if(ROMA[c]){out+=ROMA[c];i++;continue;}
    if(c==='・'||c===' '){out+=' ';i++;continue;}
    i++; // 汉字等跳过
  }
  out=out.replace(/\s+/g,' ').trim();
  return out?out.split(' ').map(w=>w[0].toUpperCase()+w.slice(1)).join(' '):'';
}
async function writeAtomic(file,text){const tmp=file+'.tmp.'+process.pid;await writeFile(tmp,text,'utf8');await rename(tmp,file);}
async function main(){
  const dict=JSON.parse(await readFile(path.join(ROOT,'actress_zh_map.json'),'utf8'));
  const prof=JSON.parse(await readFile(path.join(ROOT,'actress_profiles.json'),'utf8'));
  const rank=JSON.parse(await readFile(path.join(ROOT,'rankings.json'),'utf8'));
  let filled=0;
  for(const e of dict.entries){
    if(!e.romaji){
      if(/^[A-Za-z][A-Za-z .'-]*$/.test(e.zh||''))e.romaji=e.zh;
      else if(/^[A-Za-z][A-Za-z .'-]*$/.test(e.native||''))e.romaji=e.native;
      else e.romaji=kanaRomaji(e.native);
      if(e.romaji){filled++; if(!(e.aliases||[]).some(a=>norm(a)===norm(e.romaji))){e.aliases=e.aliases||[];e.aliases.push(e.romaji);}}
    }
  }
  // profiles 同步 zh/romaji
  const byNorm=new Map();for(const e of dict.entries){byNorm.set(norm(e.native),e);for(const a of e.aliases||[])if(!byNorm.has(norm(a)))byNorm.set(norm(a),e);}
  for(const[k,p]of Object.entries(prof.profiles)){const e=byNorm.get(norm(p.native||k));if(e){if(!p.romaji&&e.romaji)p.romaji=e.romaji;if((!p.zh||p.zh===p.native)&&e.zh)p.zh=e.zh;}}
  dict.updatedAt=today;prof.updatedAt=today;prof.count=Object.keys(prof.profiles).length;
  await writeAtomic(path.join(ROOT,'actress_zh_map.json'),JSON.stringify(dict,null,2)+'\n');
  await writeAtomic(path.join(ROOT,'actress_profiles.json'),JSON.stringify(prof)+'\n');
  // manifest v9
  const manifest=JSON.parse(await readFile(path.join(ROOT,'manifest.json'),'utf8'));
  const sha=async f=>createHash('sha256').update(await readFile(path.join(ROOT,f))).digest('hex');
  manifest.version=10;manifest.updatedAt=today;
  manifest.keywords.sha256=await sha('keywords_zh_map.json');
  manifest.actresses.sha256=await sha('actress_zh_map.json');
  manifest.rankings.sha256=await sha('rankings.json');
  manifest.profiles.sha256=await sha('actress_profiles.json');
  await writeAtomic(path.join(ROOT,'manifest.json'),JSON.stringify(manifest,null,2)+'\n');
  // 校验
  const seen=new Map();let dup=0;
  for(const e of dict.entries){const k=norm(e.native);if(seen.has(k))dup++;seen.set(k,e);}
  const vals=Object.values(prof.profiles);
  const pct=f=>Math.round(vals.filter(f).length/vals.length*100)+'%';
  let items=[];for(const b of rank.boards||[]){if(b.items)items.push(...b.items);if(b.subBoards)for(const s of b.subBoards)items.push(...s.items);}
  console.log(JSON.stringify({dict:dict.entries.length,dictDupNative:dup,romajiFilled:filled,romajiEmpty:dict.entries.filter(e=>!e.romaji).length,zhKanaLeft:dict.entries.filter(e=>/[ぁ-んァ-ヶ]/.test(e.zh)).length,profiles:prof.count,coverage:{avatar:pct(p=>!!p.avatarUrl),age:pct(p=>p.age!=null),cup:pct(p=>!!p.cup),romaji:pct(p=>!!p.romaji),fanza:pct(p=>p.reviewCountTotal!=null),tags:pct(p=>p.tags?.length)},rankItems:items.length,rankUnmatched:items.filter(i=>i.matchedDict===false).length,manifestVersion:manifest.version},null,2));
}
main().catch(e=>{console.error(e?.stack||e);process.exit(1);});
