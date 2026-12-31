// Server-side only. Service keys come from Render env, never browser code.
// Heavy records: one home shard. Directory: small index on all 3.
// New jobs: freest healthy shard; quota/5xx parks it and rotates same call.
'use strict';
const SHARDS=[1,2,3];
function homeShard(userId){let h=2166136261;for(const ch of String(userId)){h^=ch.codePointAt(0);h=Math.imul(h,16777619)}return (Math.abs(h)%3)+1}
class Supabase3{
 constructor(env=process.env,fetchImpl=globalThis.fetch){
  this.fetch=fetchImpl;this.cursor=0;
  this.shards=SHARDS.map(id=>({id,
   url:String(env['PANDY_SUPABASE'+id+'_URL']||({1:'https://hvgemnlpxmwvjnrnkhde.supabase.co',2:'https://ucjfophjxkenxuvsgcct.supabase.co',3:'https://rtzbjwemvfbpxfokzqoh.supabase.co'}[id]||'')).replace(/\/+$/,''),
   key:String(env['PANDY_SUPABASE'+id+'_SERVICE_KEY']||''),
   inflight:0,badUntil:0,ewmaMs:300,calls:0,bytesOut:0,bytesIn:0,month:new Date().toISOString().slice(0,7)})).filter(s=>s.url&&s.key);
 }
 enabled(){return this.shards.length>0}
 status(){return {configured:this.shards.map(s=>s.id),total:3,healthy:this.shards.filter(s=>s.badUntil<=Date.now()).map(s=>s.id)}}
 async req(shard,table,opts={}){
  const t0=Date.now();shard.inflight++;
  try{
   const r=await this.fetch(shard.url+'/rest/v1/'+table+(opts.query?'?'+opts.query:''),
    {method:opts.method||'GET',headers:{apikey:shard.key,Authorization:'Bearer '+shard.key,
     'Content-Type':'application/json',Prefer:opts.prefer||'return=representation'},
     body:opts.body?JSON.stringify(opts.body):undefined});
   const text=await r.text();let data;try{data=text?JSON.parse(text):null}catch{data=text}
   /* web329 quota: real tracked calls/bytes this month (estimate of
      egress, labelled as tracked - provider total not exposed) */
   const mk=new Date().toISOString().slice(0,7);
   if(shard.month!==mk){shard.month=mk;shard.calls=0;shard.bytesOut=0;shard.bytesIn=0}
   shard.calls++;shard.bytesOut+=text.length;
   shard.bytesIn+=opts.body?JSON.stringify(opts.body).length:0;
   if(!r.ok){const e=new Error((data&&data.message)||('Supabase '+r.status));e.status=r.status;throw e}
   shard.ewmaMs=shard.ewmaMs*.8+(Date.now()-t0)*.2;return data;
  }catch(e){
   if([429,500,502,503,504].includes(e.status)||/quota|rate|limit|fetch failed/i.test(e.message||''))
    shard.badUntil=Date.now()+5*60*1000;
   throw e;
  }finally{shard.inflight--}
 }
 freest(exclude=new Set()){
  const healthy=this.shards.filter(s=>s.badUntil<=Date.now()&&!exclude.has(s.id));
  const pool=healthy.length?healthy:this.shards.filter(s=>!exclude.has(s.id));
  this.cursor=(this.cursor+1)%3;
  return pool.sort((a,b)=>(a.inflight-b.inflight)||(a.ewmaMs-b.ewmaMs)||
   (((a.id+this.cursor)%3)-((b.id+this.cursor)%3)))[0];
 }
 async rotate(fn){const tried=new Set();let last;
  for(let i=0;i<this.shards.length;i++){const s=this.freest(tried);if(!s)break;tried.add(s.id);
   try{return await fn(s)}catch(e){last=e}}throw last||new Error('Supabase not configured')}
 shard(id){return this.shards.find(s=>s.id===id)}
 /* web329: real row count via PostgREST exact count (light, 1 row) */
 async count(shard,table){
  const r=await this.fetch(shard.url+'/rest/v1/'+table+'?select=*&limit=1',
   {headers:{apikey:shard.key,Authorization:'Bearer '+shard.key,
    Prefer:'count=exact',Range:'0-0'}});
  const cr=r.headers.get('content-range')||'';
  const m=cr.match(/\/(\d+)$/);await r.text().catch(()=>'');
  return m?Number(m[1]):null;
 }
 // Small index replicated to every configured shard; one failure does not lose it.
 async upsertDirectory(u){const row={user_id:String(u.user_id),username:String(u.username),
   display_name:String(u.display_name||''),avatar_url:u.avatar_url||null,
   home_shard:homeShard(u.user_id),updated_at:new Date().toISOString()};
  const out=await Promise.allSettled(this.shards.map(s=>this.req(s,'pandy_directory',
   {method:'POST',query:'on_conflict=user_id',prefer:'resolution=merge-duplicates,return=representation',body:row})));
  if(!out.some(x=>x.status==='fulfilled'))throw out[0]?.reason||new Error('directory failed');
  return {...row,saved_on:this.shards.filter((s,i)=>out[i].status==='fulfilled').map(s=>s.id)}}
 // Small directory replicated all 3: merge+dedupe so old/new users
 // find each other through the one head, never split worlds.
 async listDirectory(limit=200){const all=await Promise.allSettled(this.shards.map(s=>
   this.req(s,'pandy_directory',{query:'select=*&order=updated_at.desc&limit='+Math.min(500,limit)})));
  const seen={},out=[];for(const x of all){if(x.status==='fulfilled'&&Array.isArray(x.value))
   for(const r of x.value){const k=String(r.username||r.user_id).toLowerCase();if(!seen[k]){seen[k]=1;out.push(r)}}}
  return out}
 async findDirectory(username){return this.rotate(s=>this.req(s,'pandy_directory',
  {query:'username=eq.'+encodeURIComponent(username)+'&select=*&limit=1'}))}
 // Heavy record: home shard only, never copied to all 3.
 async putRecord(userId,kind,payload,mediaUrl){const s=this.shard(homeShard(userId));
  if(!s)throw new Error('home shard not configured');
  return this.req(s,'pandy_records3',{method:'POST',body:{user_id:String(userId),kind,payload,media_url:mediaUrl||null}})}
 async listRecords(userId,kind,limit=50){const s=this.shard(homeShard(userId));
  if(!s)throw new Error('home shard not configured');
  return this.req(s,'pandy_records3',{query:'user_id=eq.'+encodeURIComponent(userId)+
   (kind?'&kind=eq.'+encodeURIComponent(kind):'')+'&select=*&order=created_at.desc&limit='+Math.min(200,limit)})}
 // New job runs on freest shard; caller supplies UUID so retry/rotate is idempotent.
 async submitJob(userId,kind,request,jobId){const home=homeShard(userId);
  /* web340 assignments: 5=Create Image/Ai, 6=Song/Video, 7=Chat/Friend.
     Preferred shard first, rotate fallback same call if busy/quota. */
  const hint=String(kind+' '+JSON.stringify(request||{})).toLowerCase();
  const pref=/chat|friend/.test(hint)?3:/song|video|music|mv/.test(hint)?2:1;
  const order=[pref,1,2,3].filter((v,i,a)=>a.indexOf(v)===i)
    .map(id=>this.shard(id)).filter(Boolean);
  let last;for(const s of order){try{return await this.req(s,'pandy_jobs3',{method:'POST',
   query:'on_conflict=id',prefer:'resolution=ignore-duplicates,return=representation',
   body:{id:jobId,user_id:String(userId),home_shard:home,run_shard:s.id,kind,request}})}
   catch(e){last=e}}throw last||new Error('jobs unavailable')}
 async updateJob(jobId,patch){const out=await Promise.allSettled(this.shards.map(s=>this.req(s,'pandy_jobs3',{method:'PATCH',query:'id=eq.'+jobId,body:{...patch,updated_at:new Date().toISOString()}})));return out.some(x=>x.status==='fulfilled')}
 async pendingJobs(limit=20){const all=await Promise.allSettled(this.shards.map(s=>
   this.req(s,'pandy_jobs3',{query:'status=eq.pending&select=*&order=created_at.asc&limit='+limit})));
  return all.flatMap(x=>x.status==='fulfilled'&&Array.isArray(x.value)?x.value:[])}
}
module.exports={homeShard,Supabase3,SHARDS};
