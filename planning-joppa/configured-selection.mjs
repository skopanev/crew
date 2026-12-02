// Select Joppa items with the configured admission checks.
import {nextConfiguredItem} from './queue.mjs';
import {retryFilter} from './retry.mjs';
import {occupiedSlots} from './slots.mjs';
import {contextAdmission} from './context-admission.mjs';
import {api} from '../lane-launcher/joppa-common.mjs';
import {admissionAllowed} from './configured-admission.mjs';
import {batchField} from './flow-batch.mjs';
import {nativeChildFilter, excludesChild} from './child-filter.mjs';
import {selectionPages} from './urgent.mjs';

export async function configuredSelection({config, root, tokenFile, signal, rows, pool, detached, concurrency, attempted, cooldowns}) {
  const active = detached ? pool.runs.filter(run => run.active) : [...pool.active.values()].map(run => ({...run, config:run.config ?? config}));
  const occupied = occupiedSlots(config,active),conflicts=contextAdmission(config);
  const skipRetry=retryFilter(config,rows,attempted,cooldowns),stats={},queue=[],candidates=[];
  const profiles=(config.inputs || [{}]).map((profile,input)=>({input,
    profile:{...config,...profile,inputs:undefined}}));
  const repositories=profiles.map(({profile})=>profile.selection?.data?.repository);
  const scopes=profiles.map(({profile})=>JSON.stringify({selection:{...profile.selection,
    data:{...profile.selection?.data,repository:undefined}},order:profile.order,
    exclude_tags:profile.exclude_tags,wait_for_dependencies:profile.wait_for_dependencies}));
  const slotted=profiles.every(({profile},index)=>profile.slot&&typeof repositories[index]==='string'&&scopes[index]===scopes[0]);
  const snapshots=new Map();
  const service={joppa:{url:config.url,mcpCommand:config.mcp_command}};
  const selectedRead=(tool,args)=>api(service,{tokenFile},tool,{...args,workspace:config.workspace},{signal});
  let count=0,filtered=0,next=null,queueComplete=true;
  if(pool.size>=concurrency)return {count,filtered,next,candidates,queue,occupied,stats,queueComplete:false};
  for(const entry of profiles){
    const {input,profile}=entry;
    if(occupied?.get(profile.slot)>0){queueComplete=false;continue;}
    const read=async(tool,args)=>{
      if(tool!=='joppa_objects'||args.address)throw new Error('Queue discovery uses native lists only');
      if(profile.batch?.wait_for_urgent && (args.kind==='ac'||args.data?.stage==='to_implement')){
        const key=JSON.stringify(args);
        if(!snapshots.has(key))snapshots.set(key,await selectedRead(tool,args));
        return snapshots.get(key);
      }
      const {repository,...data}=args.data ?? {};
      const query={...args,workspace:profile.workspace,...(slotted?{limit:100,data,
        data_any:{...args.data_any,repository:repositories},fields:[...new Set([...(args.fields ?? []),'data.repository'])]}:{})};
      if(!slotted)return selectedRead(tool,query);
      const key=JSON.stringify(query);
      if(!snapshots.has(key)){
        try{snapshots.set(key,await selectedRead(tool,query));}
        catch(error){if(/object list changed, start again without cursor/.test(error.message))snapshots.clear();throw error;}
      }
      const page=snapshots.get(key);
      return {...page,items:page.items.filter(row=>batchField(row,'data.repository')===profile.selection.data.repository)};
    };
    const allow=async row=>{
      if(candidates.some(candidate=>candidate.address===row.address)||skipRetry(row))return true;
      for(const filter of [profile.exclude_children ?? []].flat()){
        const {nativeFilter,exceptTag,fields}=nativeChildFilter(filter);
        for await(const page of selectionPages(selectedRead,{...nativeFilter,parent:row.address,depth:1,fields,limit:25})){
          if(page.items.some(child=>excludesChild(child,row.address,exceptTag)))return true;
        }
      }
      if(await conflicts(row,profile,selectedRead))return true;
      if(profile.admission_module){
        stats.checked=(stats.checked || 0)+1;
        if(!await admissionAllowed(row,profile,selectedRead)){
          stats.skipped=(stats.skipped || 0)+1;return true;
        }
      }
      return false;
    };
    const result=await nextConfiguredItem(profile,tokenFile,signal,allow,stats,
      {freeSlots:profile.slot||profile.related?1:concurrency-pool.size-candidates.length,read});
    count+=result.count;filtered+=result.filtered;queue.push(...result.queue);queueComplete &&= result.exhausted;
    for(const row of result.candidates ?? (result.next?[result.next]:[])){
      if(candidates.length>=concurrency-pool.size)break;
      const candidate={...row,...(config.inputs?{input}:{}),...(profile.slot?{slot:profile.slot}:{})};
      candidates.push(candidate);if(!next)next=candidate;
    }
    if(candidates.length>=concurrency-pool.size||next&&!config.batch?.by&&!profile.slot){queueComplete=false;break;}
  }
  return {count,filtered,next,candidates:config.related?candidates.slice(0,1):candidates,queue,occupied,stats,queueComplete};
}
