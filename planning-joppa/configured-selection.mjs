// Select Joppa items with the configured admission checks.
import {nextConfiguredItem} from './queue.mjs';
import {retryFilter} from './retry.mjs';
import {occupiedSlots} from './slots.mjs';
import {contextAdmission} from './context-admission.mjs';
import {api} from '../lane-launcher/joppa-common.mjs';
import {admissionAllowed} from './configured-admission.mjs';
import {batchField} from './flow-batch.mjs';
import {childQuery, missingProfileTags} from './child-query.mjs';
import {selectionQuery, urgentTag} from './urgent.mjs';
import {isDeepStrictEqual} from 'node:util';

export async function configuredSelection({config, root, tokenFile, signal, rows, pool, detached, concurrency, attempted, cooldowns}) {
  const active = detached ? pool.runs.filter(run => run.active) : [...pool.active.values()].map(run => ({...run, config:run.config ?? config}));
  const occupied = occupiedSlots(config,active),conflicts=contextAdmission(config);
  const skipRetry=retryFilter(config,rows,attempted,cooldowns),stats={},queue=[],candidates=[];
  const rejected=new Map();
  stats.rejections=[];
  stats.waiting={};
  const reject=(row,reason,child,threshold)=>{
    if(!rejected.has(row.address)){
      const item={address:row.address,reason,at:new Date().toISOString(),...(child?{child}: {}),...(threshold?{threshold}:{})};
      rejected.set(row.address,item);
    }
    return true;
  };
  const profiles=(config.inputs || [{}]).map((profile,input)=>({input,
    profile:{...config,...profile,inputs:undefined}}));
  // Tag profiles share one native queue. Admission still uses the matching input.
  const grouped=urgentTag(config)!==undefined&&config.inputs?.length&&!config.batch&&!config.slot&&
    config.selection?.data?.tags===undefined&&profiles.some(({profile})=>profile.selection?.data?.tags===undefined)&&
    profiles.every(({profile})=>!profile.slot&&!profile.batch&&
      isDeepStrictEqual({...profile.selection,data:{...profile.selection?.data,tags:undefined}},
        {...config.selection,data:{...config.selection?.data,tags:undefined}})&&
      ['order','exclude_tags','wait_for_dependencies'].every(key=>isDeepStrictEqual(profile[key],config[key]))&&
      (profile.selection.data?.tags===undefined||Array.isArray(profile.selection.data.tags)));
  const repositories=profiles.map(({profile})=>profile.selection?.data?.repository);
  const scopes=profiles.map(({profile})=>JSON.stringify({selection:{...profile.selection,
    data:{...profile.selection?.data,repository:undefined}},order:profile.order,
    exclude_tags:profile.exclude_tags,exclude_children:profile.exclude_children,wait_for_dependencies:profile.wait_for_dependencies}));
  const slotted=profiles.every(({profile},index)=>profile.slot&&typeof repositories[index]==='string'&&scopes[index]===scopes[0]);
  const snapshots=new Map();
  const service={joppa:{url:config.url,mcpCommand:config.mcp_command}};
  const selectedRead=async(tool,args)=>{
    const key=JSON.stringify([tool,args]);
    if(!snapshots.has(key))snapshots.set(key,api(service,{tokenFile},tool,{...args,workspace:config.workspace},{signal}));
    try{return await snapshots.get(key);}
    catch(error){snapshots.clear();throw error;}
  };
  let count=0,filtered=0,next=null,queueComplete=true;
  if(pool.size>=concurrency)return {count,filtered,next,candidates,queue,occupied,stats,queueComplete:false};
  const passes=grouped?[{profile:{...config,inputs:undefined}}]:config.priority_children&&profiles.length>1?[...profiles.map(entry=>({...entry,priority:true})),
    ...profiles.map(entry=>({...entry,priority:false}))]:profiles;
  for(const entry of passes){
    const {input,profile}=entry;
    if(occupied?.get(profile.slot)>0){
      stats.waiting.SLOT_BUSY=(stats.waiting.SLOT_BUSY || 0)+occupied.get(profile.slot);
      queueComplete=false;continue;
    }
    const read=async(tool,args)=>{
      if(tool!=='joppa_objects'||args.address)throw new Error('Queue discovery uses native lists only');
      if(profile.batch?.wait_for_urgent && (args.group_by || args.kind === undefined)){
        const key=JSON.stringify(args);
        if(!snapshots.has(key))snapshots.set(key,await selectedRead(tool,args));
        return snapshots.get(key);
      }
      const {repository,...data}=args.data ?? {};
      const query={...args,workspace:profile.workspace,...(slotted?{limit:100,data,
        data_any:{...args.data_any,repository:repositories},fields:[...new Set([...(args.fields ?? []),'data.repository'])]}:{})};
      if(grouped){
        query.tiers=[true,false].flatMap(urgent=>(config.priority_children?[true,false]:[undefined]).flatMap(priority=>
          profiles.flatMap(({profile},index)=>{
            const scoped=selectionQuery(profile,profile.selection,{fields:args.fields,order:args.order});
            // Parent ranking reads one tier at a time. Keep that boundary across grouped profiles.
            scoped.tiers=scoped.tiers.filter(tier=>Boolean(tier.data_any?.tags?.includes(urgentTag(config)))===urgent &&
              (args.tiers?.length!==1 || isDeepStrictEqual(tier,args.tiers[0])));
            return childQuery(profile,scoped,{priority}).tiers.flatMap(tier=>missingProfileTags(profiles,index).map(tags=>
              ({...tier,data:{...profile.selection.data,...tier.data},...(tags.length?{data_none:{...tier.data_none,
                tags:[...new Set([...(tier.data_none?.tags||[]),...tags])]}}:{})})));
          })));
        if(query.tiers.length>10)throw new Error('Combined selection exceeds the native ten-tier limit');
        return selectedRead(tool,query);
      }
      const page=await selectedRead(tool,childQuery(profile,query,{priority:entry.priority}));
      return slotted?{...page,items:page.items.filter(row=>batchField(row,'data.repository')===profile.selection.data.repository)}:page;
    };
    const allow=async row=>{
      if(candidates.some(candidate=>candidate.address===row.address))return true;
      const retry={};
      if(skipRetry(row,retry))return reject(row,retry.reason);
      const matched=grouped?profiles.find(({profile})=>(profile.selection.data?.tags||[])
        .every(tag=>(batchField(row,'data.tags')||[]).includes(tag))):entry;
      if(!matched)return true;
      const profile=matched.profile;
      if(grouped)row.input=matched.input;
      if(await conflicts(row,profile,selectedRead))return reject(row,'CONTEXT_BUSY');
      if(profile.admission_module){
        stats.checked=(stats.checked || 0)+1;
        const detail={};
        if(!await admissionAllowed(row,profile,selectedRead,detail)){
          stats.skipped=(stats.skipped || 0)+1;return reject(row,detail.reasonCode || 'ADMISSION_REFUSED',undefined,detail.threshold);
        }
      }
      return false;
    };
    const result=await nextConfiguredItem(profile,tokenFile,signal,allow,stats,
      {freeSlots:profile.slot||profile.related?1:concurrency-pool.size-candidates.length,read,readParents:selectedRead});
    count+=result.count;filtered+=result.filtered;queue.push(...result.queue);queueComplete &&= result.exhausted;
    for(const row of result.candidates ?? (result.next?[result.next]:[])){
      if(candidates.length>=concurrency-pool.size)break;
      const candidate={...row,...(config.inputs?{input:row.input??input}:{}),...(profile.slot?{slot:profile.slot}:{})};
      candidates.push(candidate);if(!next)next=candidate;
    }
    if(candidates.length>=concurrency-pool.size){queueComplete=false;break;}
  }
  stats.rejections=[...rejected.values()].filter(row=>!candidates.some(candidate=>candidate.address===row.address));
  return {count,filtered,next,candidates:config.related?candidates.slice(0,1):candidates,queue,occupied,stats,queueComplete};
}
