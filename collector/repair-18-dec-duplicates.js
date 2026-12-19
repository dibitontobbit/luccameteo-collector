import fs from "node:fs";
import {createClient} from "@base44/sdk";
const START="2026-12-17T23:00:00.000Z",END="2026-12-18T23:00:00.000Z";
const EXPECTED_RAIN=41.4, BACKUP="../weather-18-dec-backup.json";
const fields=["timestamp","temperature","temperature_high","temperature_low","humidity","pressure","wind_speed","wind_direction","rainfall","rain_rate","wind_gust","uv_index","solar_radiation"];
const id=r=>r.id??r._id;
const key=r=>new Date(r.timestamp).toISOString();
const round=x=>Math.round(x*100)/100;
const n=x=>x==null||x===""||!Number.isFinite(Number(x))?null:Number(x);
const rain=r=>n(r.rainfall)??0;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function retry(fn){
  for(let i=0;;i++)try{return await fn()}catch(err){
    if(i>=4)throw err;
    const wait=String(err.message??"").match(/Retry after (\d+)s/i);
    await sleep(wait?(+wait[1]+3)*1000:2000*(i+1));
  }
}
async function read(e){
  const rows=[],ids=new Set();
  for(let skip=0;;){
    const p=await retry(()=>e.filter({timestamp:{$gte:START,$lt:END}},"timestamp",500,skip));
    for(const r of p){
      if(!id(r)||ids.has(id(r)))throw Error("Unstable pagination");
      ids.add(id(r));rows.push(r);
    }
    if(p.length<500)return rows;
    skip+=p.length;if(skip>15000)throw Error("Unexpected archive size");
  }
}
function plan(rows){
  const grouped=new Map();
  for(const r of rows){
    if(Date.parse(key(r))<Date.parse(START)||Date.parse(key(r))>=Date.parse(END))throw Error("Out-of-range record");
    if(!grouped.has(key(r)))grouped.set(key(r),[]);
    grouped.get(key(r)).push(r);
  }
  const copies=[], updates=[], keep=[];
  const completeness=r=>fields.filter(f=>r[f]!=null).length;
  for(const group of grouped.values()){
    const sorted=[...group].sort((a,b)=>rain(b)-rain(a)||completeness(b)-completeness(a)||String(id(a)).localeCompare(String(id(b))));
    const primary=sorted[0];keep.push(id(primary));
    if(sorted.length===1)continue;
    const patch={};
    for(const f of fields.filter(f=>f!=="timestamp")){
      const vals=sorted.map(r=>r[f]).filter(v=>v!=null);
      if(!vals.length)continue;
      let value=primary[f]??vals[0];
      if(["rainfall","rain_rate","temperature_high","wind_gust","uv_index","solar_radiation"].includes(f)) {
        const numeric=vals.map(n).filter(v=>v!=null);
        if(numeric.length)value=Math.max(...numeric);
      }else if(f==="temperature_low"){
        const numeric=vals.map(n).filter(v=>v!=null);
        if(numeric.length)value=Math.min(...numeric);
      }
      if(primary[f]!==value)patch[f]=value;
    }
    if(Object.keys(patch).length)updates.push({id:id(primary),patch});
    copies.push(...sorted.slice(1).map(id));
  }
  const expected=round([...grouped.values()].reduce((s,g)=>s+Math.max(...g.map(rain)),0));
  return {copies,updates,keep,expected,unique:grouped.size};
}
function summary(rows){
  const p=plan(rows),t=[...new Set(rows.map(key))].sort();
  const gaps=t.slice(1).map((v,i)=>(Date.parse(v)-Date.parse(t[i]))/60000);
  return {rows:rows.length,unique:p.unique,duplicates:p.copies.length,rainfall:round(rows.reduce((s,r)=>s+rain(r),0)),rainfallAfterDedupe:p.expected,earliest:t[0],latest:t.at(-1),maxGapMin:round(Math.max(0,...gaps)),gapsOver10:gaps.filter(g=>g>10).length};
}
async function main(){
  const mode=process.argv[2];if(!["backup","apply"].includes(mode))throw Error("Explicit mode required");
  const app=createClient({appId:process.env.BASE44_APP_ID});
  await retry(()=>app.auth.loginViaEmailPassword(process.env.COLLECTOR_EMAIL,process.env.COLLECTOR_PASSWORD));
  const e=app.entities.WeatherReading;
  const rows=await read(e), p=plan(rows);
  console.log("BEFORE",JSON.stringify(summary(rows)));
  if(Math.abs(p.expected-EXPECTED_RAIN)>0.011||p.unique<280||p.copies.length>2000)throw Error("Safety check: expected source rain or coverage does not match");
  if(mode==="backup"){
    const backup=rows.map(r=>({id:id(r),...Object.fromEntries(fields.filter(f=>Object.hasOwn(r,f)).map(f=>[f,r[f]]))}));
    fs.writeFileSync(BACKUP,JSON.stringify({date:"2026-12-18",rows:backup,plan:p},null,2));
    console.log("BACKUP",JSON.stringify({rows:backup.length,delete:p.copies.length,merge:p.updates.length,expected:p.expected}));
    return;
  }
  const saved=JSON.parse(fs.readFileSync(BACKUP,"utf8"));
  const oldById=new Map(saved.rows.map(r=>[r.id,r]));
  if(oldById.size!==rows.length||rows.some(r=>!oldById.has(id(r))||fields.some(f=>r[f]!==oldById.get(id(r))[f])))throw Error("Database changed since backup; no writes applied");
  const keep=new Set(p.keep);
  if(p.copies.some(x=>keep.has(x))||new Set(p.copies).size!==p.copies.length)throw Error("Unsafe deletion plan");
  for(const u of p.updates)await retry(()=>e.update(u.id,u.patch));
  let removed=0;
  for(let i=0;i<p.copies.length;i+=40){
    const ids=p.copies.slice(i,i+40);
    const query={id:{$in:ids},timestamp:{$gte:START,$lt:END}};
    const matches=await retry(()=>e.filter(query,"timestamp",500));
    if(matches.length!==ids.length||matches.some(r=>!ids.includes(id(r))||keep.has(id(r))))throw Error("Delete filter not exact; stopped");
    if(typeof e.deleteMany==="function"){
      try{await e.deleteMany(query)}catch(err){console.warn("Bulk delete response:",err.message)}
    }
    const remaining=await retry(()=>e.filter(query,"timestamp",500));
    if(remaining.some(r=>!ids.includes(id(r))))throw Error("Unexpected matches after deletion");
    for(const row of remaining){
      await retry(()=>e.delete(id(row)));
      await sleep(1050);
    }
    const check=await retry(()=>e.filter(query,"timestamp",500));
    if(check.length)throw Error("Delete verification failed");
    removed+=ids.length;console.log("Removed",removed,"/",p.copies.length);
  }
  const after=await read(e), stats=summary(after), actualIds=new Set(after.map(id));
  if(after.length!==p.unique||stats.duplicates||p.keep.some(x=>!actualIds.has(x))||Math.abs(stats.rainfall-EXPECTED_RAIN)>0.011||stats.gapsOver10)throw Error("Final archive verification failed: "+JSON.stringify(stats));
  console.log("AFTER",JSON.stringify({...stats,removed,merged:p.updates.length}));
}
main().catch(e=>{console.error("Repair failed:",e.message);process.exit(1)});
