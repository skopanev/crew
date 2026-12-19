import {isDeepStrictEqual} from 'node:util';
import {batchField} from './flow-batch.mjs';
import {childQuery, missingProfileTags} from './child-query.mjs';
import {selectionQuery, urgentTag} from './urgent.mjs';

export function groupInputs(config, profiles) {
  // Compatible stages and tags share one query. Each row keeps its matching input.
  const urgentTagName=urgentTag(config);
  const selection=config.selection ?? profiles.find(({profile})=>profile.selection?.data?.tags===undefined)?.profile.selection;
  const grouped=config.inputs?.length&&selection&&!config.batch&&!config.slot&&
    selection.data?.tags===undefined&&
    (profiles.every(({profile})=>typeof profile.selection?.data?.stage==='string') ||
      profiles.every(({profile})=>isDeepStrictEqual(profile.selection?.data?.stage,selection.data?.stage)))&&profiles.some(({profile})=>profile.selection?.data?.tags===undefined)&&
    profiles.every(({profile})=>!profile.slot&&!profile.batch&&
      isDeepStrictEqual({...profile.selection,data:{...profile.selection?.data,tags:undefined,stage:undefined}},
        {...selection,data:{...selection.data,tags:undefined,stage:undefined}})&&
      ['order','exclude_tags','wait_for_dependencies'].every(key=>isDeepStrictEqual(profile[key],config[key]))&&
      (profile.selection.data?.tags===undefined||Array.isArray(profile.selection.data.tags)));
  if (!grouped) return null;
  const match = row => profiles.find(({profile})=>
        (profile.selection.data?.stage===undefined || [profile.selection.data.stage].flat().includes(batchField(row,'data.stage'))) &&
        (profile.selection.data?.tags||[]).every(tag=>(batchField(row,'data.tags')||[]).includes(tag)));
  const prepare = args => {
    const query = {...args};
    const stages=profiles.map(({profile})=>profile.selection.data?.stage);
    if(stages.every(stage=>typeof stage==='string')){
      query.data={...query.data}; delete query.data.stage;
      query.data_any={stage:[...new Set(stages)],...query.data_any};
    }
    query.tiers=(urgentTagName?[true,false]:[false]).flatMap(urgent=>(config.priority_children?[true,false]:[undefined]).flatMap(priority=>
      profiles.flatMap(({profile},index)=>{
        const scoped=selectionQuery(profile,profile.selection,{fields:query.fields,order:query.order});
        scoped.tiers=(scoped.tiers ?? [{}]).filter(tier=>Boolean(tier.data_any?.tags?.includes(urgentTagName))===urgent);
        return childQuery(profile,scoped,{priority}).tiers.flatMap(tier=>missingProfileTags(profiles,index).map(tags=>
          ({...tier,data:{...profile.selection.data,...tier.data},...(tags.length?{data_none:{...tier.data_none,
            tags:[...new Set([...(tier.data_none?.tags||[]),...tags])]}}:{})})));
      })));
    if(query.tiers.length>10)throw new Error('Combined selection exceeds the native ten-tier limit');
    return query;
  };
  return {selection, match, prepare};
}
