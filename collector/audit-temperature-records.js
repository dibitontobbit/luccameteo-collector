import {createClient} from "@base44/sdk";
const fmt=new Intl.DateTimeFormat("en-CA",{timeZone:"Europe/Rome",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",hourCycle:"h23"});
const dayKey=t=>Object.fromEntries(fmt.formatToParts(new Date(t)).map(p=>[p.type,p.value]));
const num=v=>v==null||v===""?null:Number.isFinite(Number(v))?Number(v):null;
const b=createClient({appId:process.env.BASE44_APP_ID});
await b.auth.loginViaEmailPassword(process.env.COLLECTOR_EMAIL,process.env.COLLECTOR_PASSWORD);
const e=b.entities.WeatherReading, days=new Map(), seen=new Set();
let skip=0;
while(true){
 const page=await e.list("-timestamp",500,skip);
 if(!page?.length)break;
 let added=0;
 for(const r of page){
  const t=Date.parse(r.timestamp);if(!Number.isFinite(t))continue;
  const key=r.id??r.timestamp;if(seen.has(key))continue;seen.add(key);added++;
  const p=dayKey(t),d=p.year+"-"+p.month+"-"+p.day;
  if(!days.has(d))days.set(d,{date:d,min:null,max:null,samples:new Map(),hours:new Set(),rows:0});
  const a=days.get(d),v=num(r.temperature),lo=num(r.temperature_low)??v,hi=num(r.temperature_high)??v;
  a.rows++;
  if(lo!=null)a.min=a.min==null?lo:Math.min(a.min,lo);
  if(hi!=null)a.max=a.max==null?hi:Math.max(a.max,hi);
  if(v!=null){a.samples.set(t,v);a.hours.add(p.hour);}
 }
 if(!added)throw Error("Pagination repeated; cannot certify archive completeness");
 skip+=page.length;
 if(page.length<500)break;
}
const today=dayKey(Date.now()),todayKey=today.year+"-"+today.month+"-"+today.day;
const daily=[...days.values()].map(a=>{const hourly=new Map();for(const [t,v] of a.samples){const k=Math.floor(t/3600000);if(!hourly.has(k))hourly.set(k,[]);hourly.get(k).push(v);}const av=[...hourly.values()].map(x=>x.reduce((s,v)=>s+v,0)/x.length);return {date:a.date,min:a.min,max:a.max,rows:a.rows,hours:a.hours.size,mean:a.date<todayKey&&a.hours.size>=23?av.reduce((s,v)=>s+v,0)/av.length:null};});
const pick=(arr,key,sign)=>arr.filter(a=>a[key]!=null).sort((a,b)=>sign*(a[key]-b[key])||a.date.localeCompare(b.date))[0]??null;
const summary=arr=>({days:arr.length,meanEligible:arr.filter(a=>a.mean!=null).length,min:pick(arr,"min",1),max:pick(arr,"max",-1),coldest:pick(arr,"mean",1),warmest:pick(arr,"mean",-1)});
console.log("AUDIT_COUNT",seen.size,daily.length);
for(let m=1;m<=12;m++){const mm=String(m).padStart(2,"0");console.log("HISTORICAL",mm,JSON.stringify(summary(daily.filter(a=>a.date.slice(5,7)===mm))));}
console.log("CURRENT_MONTH",JSON.stringify(summary(daily.filter(a=>a.date.startsWith(todayKey.slice(0,7))))));
for(const a of daily.filter(a=>a.date.startsWith(todayKey.slice(0,7))).sort((a,b)=>a.date.localeCompare(b.date)))console.log("DAILY",JSON.stringify(a));
