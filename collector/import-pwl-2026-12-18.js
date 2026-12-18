import { createClient } from "@base44/sdk";
import fs from "node:fs";

const source=JSON.parse(fs.readFileSync("../imports/history/pwl-2026-12-18.json","utf8"));
const START=source[0].timestamp, END=source.at(-1).timestamp;
const endRange=new Date(Date.parse(END)+149999).toISOString();
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const iso=t=>new Date(t).toISOString();
const stamp=r=>Date.parse(r.timestamp);
const app=createClient({appId:process.env.BASE44_APP_ID});
const round=x=>Math.round(x*100)/100;
async function retry(fn){
  for(let i=0;;i++){
    try{return await fn()}catch(e){
      if(i>=3)throw e;
      const wait=String(e.message??"").match(/Retry after (\d+)s/i);
      await sleep(wait?(Number(wait[1])+3)*1000:2000*(i+1));
    }
  }
}
async function read(entity){
  const result=[];
  for(let skip=0;;){
    const page=await retry(()=>entity.filter({timestamp:{$gte:START,$lte:endRange}},"timestamp",500,skip));
    result.push(...page);
    if(page.length<500)return result;
    skip+=page.length;
  }
}
function nearest(rows,t){
  return rows.filter(r=>Math.abs(stamp(r)-t)<=150000).sort((a,b)=>Math.abs(stamp(a)-t)-Math.abs(stamp(b)-t))[0];
}
function mapPayload(r){
  const {daily_rain,...p}=r;
  return {...p,temperature_high:p.temperature,temperature_low:p.temperature,rainfall:0,solar_radiation:null};
}
async function main(){
  if(!process.env.BASE44_APP_ID||!process.env.COLLECTOR_EMAIL||!process.env.COLLECTOR_PASSWORD)throw Error("Missing credentials");
  if(source.length!==254||source.some(r=>r.temperature==null)||new Set(source.map(r=>r.timestamp)).size!==source.length)throw Error("Invalid source");
  await retry(()=>app.auth.loginViaEmailPassword(process.env.COLLECTOR_EMAIL,process.env.COLLECTOR_PASSWORD));
  const e=app.entities.WeatherReading;
  let existing=await read(e);
  console.log("Existing readings in covered range:",existing.length);
  let created=0;
  for(const p of source){
    if(nearest(existing,stamp(p)))continue;
    try{
      const row=await e.create(mapPayload(p));
      existing.push({...p,...row,timestamp:p.timestamp});
      created++;
    }catch(error){
      existing=await read(e);
      if(!nearest(existing,stamp(p)))throw error;
    }
  }
  existing=await read(e);
  // One representative per five-minute station slot; keep existing WU measurements intact.
  // Assign PWL cumulative deltas exactly once, never add daily cumulative totals repeatedly.
  let previous=0;
  const desired=new Map(existing.map(r=>[r.id??r._id,0]));
  for(const p of source){
    const row=nearest(existing,stamp(p));
    if(!row)throw Error("Missing five-minute slot "+p.timestamp);
    if(!row.id&&!row._id)throw Error("Missing row id");
    const id=row.id??row._id;
    const total=p.daily_rain;
    if(total!=null&&total>previous){
      desired.set(id,round((desired.get(id)??0)+total-previous));
      previous=total;
    }
  }
  let updated=0;
  for(const r of existing){
    const id=r.id??r._id;
    if(!id)throw Error("Missing row id");
    const rainfall=desired.get(id);
    if(Math.abs(Number(r.rainfall??0)-rainfall)>0.001){
      await retry(()=>e.update(id,{rainfall}));
      updated++;
      await sleep(1000);
    }
  }
  const check=await read(e);
  const sum=round(check.reduce((a,r)=>a+Number(r.rainfall??0),0));
  const missing=source.filter(p=>!nearest(check,stamp(p))).length;
  console.log(JSON.stringify({created,covered:source.length-missing,totalStored:check.length,rainfallUpdates:updated,rainfall:sum,expectedRainfall:previous,missing,latest:check.at(-1)?.timestamp}));
  if(missing||Math.abs(sum-previous)>0.01)throw Error("Verification failed");
}
main().catch(e=>{console.error("Import failed:",e.message);process.exit(1)});
