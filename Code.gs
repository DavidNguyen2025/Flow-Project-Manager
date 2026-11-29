let FLOW_LOAD_PERF_CTX_=null;
function flowPerfNew_(seed){return Object.assign({
 httpKeyMs:0,adminLookupMs:0,lockWaitMs:0,lockHoldMs:0,
 readStateMs:0,dbOpenMs:0,sheetLookupMs:0,sheetMetaMs:0,sheetReadMs:0,parseStateMs:0,
 applyPatchMs:0,authorizeMs:0,validateMs:0,recurrenceMs:0,recordChangesMs:0,notifyMs:0,versioningMs:0,
 writeStateMs:0,deltaWriteMs:0,deltaReplayMs:0,stringifyStateMs:0,sheetWriteMs:0,flushMs:0,propertyWriteMs:0,
 responseBuildMs:0,routeTotalMs:0
},seed||{});}
function flowPerfAdd_(name,ms){if(FLOW_LOAD_PERF_CTX_)FLOW_LOAD_PERF_CTX_[name]=(FLOW_LOAD_PERF_CTX_[name]||0)+Math.max(0,ms||0);}
function flowPerfMeta_(started){const m={...(FLOW_LOAD_PERF_CTX_||{})};m.serverMs=Math.max(0,Date.now()-started);const known=['httpKeyMs','adminLookupMs','lockWaitMs','readStateMs','applyPatchMs','authorizeMs','validateMs','recurrenceMs','recordChangesMs','notifyMs','versioningMs','writeStateMs','deltaWriteMs','deltaReplayMs','responseBuildMs'].reduce((n,k)=>n+(Number(m[k])||0),0);m.otherServerMs=Math.max(0,m.serverMs-known);return m;}

/** OPT-01: hot-state cache.
 * The A/B sheet remains the source of truth. Cache is only a fast read-through layer.
 * Each slot has its own cache generation, so ACTIVE can switch atomically after a write.
 */
function flowStateCache_(){return CacheService.getScriptCache();}
function flowStateCachePrefix_(slot){return 'FLOW_STATE_V1_'+slot+'_';}
function flowStateCacheInvalidate_(slot){try{flowStateCache_().remove(flowStateCachePrefix_(slot)+'META');}catch(e){}}
function flowStateCacheGet_(slot){
 const c=flowStateCache_(),prefix=flowStateCachePrefix_(slot),meta=c.get(prefix+'META');
 if(!meta)return null;
 const n=Number(meta);if(!Number.isInteger(n)||n<1||n>100)return null;
 const keys=Array.from({length:n},(_,i)=>prefix+i),parts=c.getAll(keys);
 if(!parts)return null;
 let json='';
 for(const k of keys){const part=parts[k];if(part===undefined||part===null)return null;json+=part;}
 try{return JSON.parse(json);}catch(e){return null;}
}
function flowStateCachePutJson_(slot,json){
 try{
  const c=flowStateCache_(),prefix=flowStateCachePrefix_(slot),chunk=60000,n=Math.ceil(json.length/chunk);
  if(n<1||n>100)return;
  const values={};
  for(let i=0;i<n;i++)values[prefix+i]=json.slice(i*chunk,(i+1)*chunk);
  c.putAll(values,300);
  // META last = publication barrier for readers.
  c.put(prefix+'META',String(n),300);
 }catch(e){console.warn('State cache put skipped: '+e.message);}
}
function flowLoadAdminCached_(){
 try{
  const c=CacheService.getScriptCache(),raw=c.get('FLOW_LOAD_ADMIN_V1');
  if(raw){const u=JSON.parse(raw);if(u&&u.role==='admin'&&!u.disabled)return u;}
  const u=loadTestAdminUncached_();
  if(u)c.put('FLOW_LOAD_ADMIN_V1',JSON.stringify(u),60);
  return u;
 }catch(e){return loadTestAdminUncached_();}
}


/** OPT08: append-only delta journal for common task edits.
 * The A/B snapshot remains the durable base. Simple task PATCHes append one compact
 * delta row instead of rewriting the full snapshot. Complex writes compact the
 * journal back into the A/B snapshot through writeState_().
 */
function flowDeltaSheet_(create){
 const ss=db_();let sh=ss.getSheetByName('DeltaLog');
 if(!sh&&create){
  sh=ss.insertSheet('DeltaLog');
  sh.getRange(1,1,1,3).setValues([['Revision','At','Payload']]);
 }
 return sh;
}
function flowDeltaReadAll_(){
 const sh=flowDeltaSheet_(false);
 if(!sh)return [];
 const last=sh.getLastRow();if(last<2)return [];
 const started=Date.now(),rows=sh.getRange(2,1,last-1,3).getValues(),out=[];
 for(const r of rows){
  if(!r[0]||!r[2])continue;
  try{out.push({revision:Number(r[0]),at:String(r[1]||''),payload:JSON.parse(String(r[2]))});}catch(e){}
 }
 flowPerfAdd_('deltaReplayMs',Date.now()-started);
 return out;
}
function flowDeltaApply_(state){
 const rows=flowDeltaReadAll_();
 if(!rows.length)return state;
 const taskMap=new Map((state.data.tasks||[]).map(t=>[t.id,t]));
 const historyAdds=[],notificationAdds=[],versionAdds=[];
 let latest=state.revision;
 for(const row of rows){
  if(!Number.isSafeInteger(row.revision)||row.revision<=latest)continue;
  const p=row.payload||{};
  for(const t of p.tasks||[])taskMap.set(t.id,t);
  if(Array.isArray(p.history))historyAdds.push(...p.history);
  if(Array.isArray(p.notifications))notificationAdds.push(...p.notifications);
  if(Array.isArray(p.versions))versionAdds.push(...p.versions);
  latest=row.revision;
 }
 state.data.tasks=[...taskMap.values()];
 if(historyAdds.length)state.data.history=[...(state.data.history||[]),...historyAdds].slice(-200);
 if(notificationAdds.length)state.data.notifications=[...(state.data.notifications||[]),...notificationAdds].slice(-2000);
 if(versionAdds.length)state.versions=[...(state.versions||[]),...versionAdds].slice(-2000);
 state.revision=latest;
 return state;
}
function flowDeltaAppend_(revision,payload){
 const started=Date.now(),p=PropertiesService.getScriptProperties(),sh=flowDeltaSheet_(true);
 let row=Number(p.getProperty('DELTA_NEXT_ROW')||0);
 if(!Number.isSafeInteger(row)||row<2)row=Math.max(2,sh.getLastRow()+1);
 // Reserve first: failure can leave a blank row, but can never overwrite a committed delta.
 p.setProperty('DELTA_NEXT_ROW',String(row+1));
 sh.getRange(row,1,1,3).setValues([[revision,new Date().toISOString(),JSON.stringify(payload)]]);
 SpreadsheetApp.flush();
 flowPerfAdd_('deltaWriteMs',Date.now()-started);
}
function flowDeltaClear_(){
 const sh=flowDeltaSheet_(false);
 if(sh){
  const last=sh.getLastRow();
  if(last>1)sh.getRange(2,1,last-1,3).clearContent();
 }
 PropertiesService.getScriptProperties().setProperty('DELTA_NEXT_ROW','2');
}
function flowDeltaCount_(){
 const sh=flowDeltaSheet_(false);
 return sh?Math.max(0,sh.getLastRow()-1):0;
}

/** LOADTEST-PRO: temporary HTTP gateway for true concurrent load generation. */
function loadTestHash_(value){return Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256,String(value),Utilities.Charset.UTF_8));}
function loadTestAdminUncached_(){const owner=String(PropertiesService.getScriptProperties().getProperty('OWNER')||'').toLowerCase();const list=users_();return list.find(u=>u.id===owner&&u.role==='admin'&&!u.disabled)||list.find(u=>u.role==='admin'&&!u.disabled)||null;}
function loadTestAdmin_(){return flowLoadAdminCached_();}
function loadTestCreateKey_(){const p=PropertiesService.getScriptProperties(),key=(Utilities.getUuid()+Utilities.getUuid()+Utilities.getUuid()).replace(/-/g,''),expires=Date.now()+2*60*60*1000;p.setProperties({LOAD_TEST_KEY_HASH:loadTestHash_(key),LOAD_TEST_KEY_EXPIRES:String(expires)});return {key,expires,url:ScriptApp.getService().getUrl()};}
function loadTestKeyStatus_(){const p=PropertiesService.getScriptProperties(),expires=Number(p.getProperty('LOAD_TEST_KEY_EXPIRES')||0);return {enabled:!!p.getProperty('LOAD_TEST_KEY_HASH')&&expires>Date.now(),expires,url:ScriptApp.getService().getUrl()};}
function loadTestDisableKey_(){const p=PropertiesService.getScriptProperties();p.deleteProperty('LOAD_TEST_KEY_HASH');p.deleteProperty('LOAD_TEST_KEY_EXPIRES');return {ok:true};}
function loadTestCheckKey_(key){const p=PropertiesService.getScriptProperties(),hash=p.getProperty('LOAD_TEST_KEY_HASH'),expires=Number(p.getProperty('LOAD_TEST_KEY_EXPIRES')||0);if(!hash||expires<Date.now()||hash!==loadTestHash_(key||''))throw authError('Load-test key không hợp lệ hoặc đã hết hạn.',401);}
function loadTestRpc_(request,u,seed){
 const started=Number(seed?.startedAt)||Date.now();FLOW_LOAD_PERF_CTX_=flowPerfNew_(seed?.meta||{});const lock=LockService.getScriptLock();let held=false,lockAcquiredAt=0;
 try{
  if(!request||typeof request.path!=='string'||JSON.stringify(request).length>16000000)throw authError('Yêu cầu không hợp lệ.');const path=String(request.path).split('?')[0];if(!['/state','/load-test/setup','/load-test/cleanup'].includes(path))throw authError('HTTP load test chỉ được phép dùng state/setup/cleanup.',403);
  if(flowRpcNeedsLock_(request)){const lockStarted=Date.now();if(!lock.tryLock(20000))throw authError('Có người đang lưu, vui lòng thử lại.',409);held=true;lockAcquiredAt=Date.now();FLOW_LOAD_PERF_CTX_.lockWaitMs=lockAcquiredAt-lockStarted;}
  const routeStarted=Date.now(),result=route_(request,u);FLOW_LOAD_PERF_CTX_.routeTotalMs=Date.now()-routeStarted;
  if(held)FLOW_LOAD_PERF_CTX_.lockHoldMs=Date.now()-lockAcquiredAt;
  return {status:200,data:result,meta:flowPerfMeta_(started)};
 }catch(e){console.error('LOADTEST '+e.message);if(held)FLOW_LOAD_PERF_CTX_.lockHoldMs=Date.now()-lockAcquiredAt;return {status:e.status||500,data:{error:e.status?e.message:'Lỗi lưu trữ Google: '+e.message},meta:flowPerfMeta_(started)};
 }finally{if(held)lock.releaseLock();FLOW_LOAD_PERF_CTX_=null;}
}
function doPost(e){
 const started=Date.now();try{
  const body=JSON.parse(e?.postData?.contents||'{}');if(body.kind!=='flow-load-test')return ContentService.createTextOutput(JSON.stringify({status:404,data:{error:'Endpoint không hỗ trợ.'}})).setMimeType(ContentService.MimeType.JSON);
  let t=Date.now();loadTestCheckKey_(body.key);const httpKeyMs=Date.now()-t;
  t=Date.now();const u=loadTestAdmin_();const adminLookupMs=Date.now()-t;if(!u)throw authError('Không tìm thấy Super Admin hoạt động.',403);
  const response=loadTestRpc_({path:String(body.path||''),method:String(body.method||'GET').toUpperCase(),body:body.body||{},perfTest:true},u,{startedAt:started,meta:{httpKeyMs,adminLookupMs}});
  return ContentService.createTextOutput(JSON.stringify(response)).setMimeType(ContentService.MimeType.JSON);
 }catch(e){return ContentService.createTextOutput(JSON.stringify({status:e.status||500,data:{error:e.message||String(e)}})).setMimeType(ContentService.MimeType.JSON);}
}

/** Run once from the Apps Script editor. Never expose the database spreadsheet to members. */
function setupFlow(){
 const p=PropertiesService.getScriptProperties(),email=Session.getEffectiveUser().getEmail().toLowerCase();
 if(!email||Session.getActiveUser().getEmail().toLowerCase()!==email)throw Error('Chỉ chủ sở hữu đăng nhập được cài đặt.');
 if(p.getProperty('OWNER')&&p.getProperty('OWNER')!==email)throw Error('Chỉ chủ sở hữu được cài đặt.');
 if(!p.getProperty('DB_ID')){const ss=SpreadsheetApp.create('Flow — Database');p.setProperties({DB_ID:ss.getId(),OWNER:email,ACTIVE:'A'});}
 if(!p.getProperty('FILES_ID'))p.setProperty('FILES_ID',DriveApp.createFolder('Flow — Files (private)').getId());
 const ss=db_();for(const name of ['State_A','State_B','Users','DeltaLog'])if(!ss.getSheetByName(name))ss.insertSheet(name);
 const users=ss.getSheetByName('Users');if(!users.getLastRow())users.getRange(1,1,2,4).setValues([['Email','Name','Role','Disabled'],[email,'Super Admin','admin',false]]);
 if(!ss.getSheetByName('State_A').getLastRow()&&!ss.getSheetByName('State_B').getLastRow())writeState_({revision:0,data:{tasks:[],projects:[],members:[]},files:[],versions:[],drafts:{},backups:[]});
 const result={spreadsheet:ss.getUrl(),files:DriveApp.getFolderById(p.getProperty('FILES_ID')).getUrl()};console.log(JSON.stringify(result));return result;
}
function db_(){const id=PropertiesService.getScriptProperties().getProperty('DB_ID');if(!id)throw authError('Chạy setupFlow trong trình soạn thảo Apps Script trước.',503);return SpreadsheetApp.openById(id);}
function users_(){return db_().getSheetByName('Users').getDataRange().getValues().slice(1).filter(r=>r[0]).map(r=>({id:String(r[0]).trim().toLowerCase(),username:String(r[0]).trim().toLowerCase(),name:String(r[1]),role:r[2]==='admin'?'admin':'member',disabled:r[3]===true||String(r[3]).toLowerCase()==='true',mustChangePassword:false}));}
function user_(){const email=Session.getActiveUser().getEmail().toLowerCase();if(!email)throw authError('Google chưa cung cấp email đăng nhập. Không dùng chế độ công khai/ẩn danh. Với nhóm, cần cấu hình Google Workspace cùng miền hoặc bổ sung OAuth đã xác minh.',401);const u=users_().find(u=>u.id===email&&!u.disabled);if(!u)throw authError('Email chưa được cấp quyền Flow. Liên hệ chủ sở hữu.',403);return u;}
function readState_(){
 const started=Date.now(),p=PropertiesService.getScriptProperties(),slot=p.getProperty('ACTIVE')||'A';
 const cached=flowStateCacheGet_(slot);
 if(cached){flowPerfAdd_('readStateMs',Date.now()-started);return cached;}
 const tDb=Date.now(),ss=db_();flowPerfAdd_('dbOpenMs',Date.now()-tDb);
 const tSheet=Date.now(),sheet=ss.getSheetByName('State_'+slot);flowPerfAdd_('sheetLookupMs',Date.now()-tSheet);
 const tMeta=Date.now(),last=sheet.getLastRow();flowPerfAdd_('sheetMetaMs',Date.now()-tMeta);if(!last)throw authError('Database chưa khởi tạo.',503);
 const tRead=Date.now(),vals=sheet.getRange(1,1,last,1).getValues();flowPerfAdd_('sheetReadMs',Date.now()-tRead);
 const tParse=Date.now(),json=vals.map(r=>JSON.parse(r[0])).join(''),value=JSON.parse(json);flowPerfAdd_('parseStateMs',Date.now()-tParse);
 flowDeltaApply_(value);
 flowStateCachePutJson_(slot,JSON.stringify(value));
 flowPerfAdd_('readStateMs',Date.now()-started);return value;
}
function writeState_(state){
 const started=Date.now(),p=PropertiesService.getScriptProperties(),slot=p.getProperty('ACTIVE')==='A'?'B':'A';
 const tJson=Date.now(),json=JSON.stringify(state),rows=[];for(let i=0;i<json.length;i+=35000)rows.push([JSON.stringify(json.slice(i,i+35000))]);flowPerfAdd_('stringifyStateMs',Date.now()-tJson);
 const tDb=Date.now(),ss=db_();flowPerfAdd_('dbOpenMs',Date.now()-tDb);
 const tSheet=Date.now(),sheet=ss.getSheetByName('State_'+slot);flowPerfAdd_('sheetLookupMs',Date.now()-tSheet);
 const tMeta=Date.now(),oldRows=sheet.getLastRow();flowPerfAdd_('sheetMetaMs',Date.now()-tMeta);
 const tWrite=Date.now(),range=sheet.getRange(1,1,rows.length,1);range.setNumberFormat('@').setValues(rows);if(oldRows>rows.length)sheet.getRange(rows.length+1,1,oldRows-rows.length,1).clearContent();flowPerfAdd_('sheetWriteMs',Date.now()-tWrite);
 const tFlush=Date.now();SpreadsheetApp.flush();flowPerfAdd_('flushMs',Date.now()-tFlush);
 flowStateCachePutJson_(slot,json);
 const tProp=Date.now();p.setProperty('ACTIVE',slot);flowPerfAdd_('propertyWriteMs',Date.now()-tProp);
 // Snapshot now contains every delta visible in state; journal can be cleared safely.
 flowDeltaClear_();
 flowPerfAdd_('writeStateMs',Date.now()-started);
}
function doGet(){return HtmlService.createHtmlOutputFromFile('Index').setTitle('Flow · Google Sheets').addMetaTag('viewport','width=device-width, initial-scale=1');}
function flowRpcNeedsLock_(request){
 const method=String(request?.method||'GET').toUpperCase(),path=String(request?.path||'').split('?')[0];
 // PATCH /state has its own short critical section in statePatchAtomic_().
 if(path==='/state'&&method==='PATCH')return false;
 return method!=='GET'||['/email-code','/verify-code','/logout','/notifications/read'].includes(path);
}
function flowRpc(request){
 const started=Date.now(),perf=!!request?.perfTest;FLOW_LOAD_PERF_CTX_=perf?flowPerfNew_():null;const lock=LockService.getScriptLock();let held=false,lockAcquiredAt=0;
 try{if(!request||typeof request.path!=='string'||JSON.stringify(request).length>16000000)throw authError('Yêu cầu không hợp lệ.');if(flowRpcNeedsLock_(request)){const lockStarted=Date.now();if(!lock.tryLock(20000))throw authError('Có người đang lưu, vui lòng thử lại.',409);held=true;lockAcquiredAt=Date.now();if(FLOW_LOAD_PERF_CTX_)FLOW_LOAD_PERF_CTX_.lockWaitMs=lockAcquiredAt-lockStarted;}if(['/email-code','/verify-code'].includes(request.path))return {status:200,data:googleLogin_(request)};let u=sessionUser_(request.token);if(!u){try{u=user_();}catch(e){if(request.path==='/session')return {status:200,data:{user:null,setupRequired:false}};throw e;}}if(request.path==='/logout'){if(request.token)PropertiesService.getScriptProperties().deleteProperty('SESSION_'+otpHash_(request.token));return {status:200,data:{ok:true}};}const routeStarted=Date.now(),result=route_(request,u);if(FLOW_LOAD_PERF_CTX_)FLOW_LOAD_PERF_CTX_.routeTotalMs=Date.now()-routeStarted;if(held&&FLOW_LOAD_PERF_CTX_)FLOW_LOAD_PERF_CTX_.lockHoldMs=Date.now()-lockAcquiredAt;const response={status:200,data:result};if(perf)response.meta=flowPerfMeta_(started);return response;}catch(e){console.error(e.message);if(held&&FLOW_LOAD_PERF_CTX_)FLOW_LOAD_PERF_CTX_.lockHoldMs=Date.now()-lockAcquiredAt;const response={status:e.status||500,data:{error:e.status?e.message:'Lỗi lưu trữ Google: '+e.message}};if(perf)response.meta=flowPerfMeta_(started);return response;}finally{if(held)lock.releaseLock();FLOW_LOAD_PERF_CTX_=null;}
}
function admin_(u){if(u.role!=='admin')throw authError('Chỉ quản trị viên được thực hiện.',403);}
function task_(s,u,id,edit=false){const t=s.data.tasks.find(t=>t.id===id);if(!t||!canRead(s.data,u,t.projectId))throw authError('Không tìm thấy công việc.',404);if(edit&&!canEdit(s.data,u,t.projectId))throw authError('Chỉ có quyền xem.',403);return t;}

/** OPT-04: short-lock PATCH path.
 * Common task-cell edits are validated/authorized using only changed records,
 * then only the actual state write is serialized. Complex/structural patches
 * transparently fall back to the original full commit path.
 */
function flowPatchChangedKeys_(a,b){
 const keys=new Set([...Object.keys(a||{}),...Object.keys(b||{})]),out=[];
 for(const k of keys)if(!same(a?.[k],b?.[k]))out.push(k);
 return out;
}
function flowSimpleTaskPatch_(changes){
 if(!Array.isArray(changes)||!changes.length)return false;
 const safe=new Set(['title','description','ownerId','status','priority','progress','estimatedHours']);
 for(const c of changes){
  if(c.collection!=='tasks'||!c.before||!c.after||c.before.id!==c.id||c.after.id!==c.id)return false;
  if(c.before.projectId!==c.after.projectId)return false;
  const keys=flowPatchChangedKeys_(c.before,c.after);
  if(keys.some(k=>!safe.has(k)))return false;
  // Completing a recurring task may create a new task, so use the full path.
  if(c.before.status!=='done'&&c.after.status==='done'&&c.after.repeat)return false;
 }
 return true;
}
function flowStaticValidateSimplePatch_(changes){
 for(const c of changes||[]){
  if(c.collection!=='tasks'||!c.after)continue;
  const t=c.after;
  text(t.title,300,true);text(t.description||'',10000);text(t.ownerId||'',100);
  if(!['todo','doing','review','done'].includes(t.status)||!['urgent','high','normal','low'].includes(t.priority))throw authError('Trạng thái hoặc ưu tiên không hợp lệ.');
  if(t.progress!==undefined&&(!Number.isInteger(t.progress)||t.progress<0||t.progress>100))throw authError('Tiến độ phải là số nguyên từ 0 đến 100.');
  if(t.estimatedHours!==undefined&&(!Number.isFinite(t.estimatedHours)||t.estimatedHours<0||t.estimatedHours>100000))throw authError('Giờ công dự kiến không hợp lệ.');
 }
}
function flowValidateSimpleTasks_(data,changes){
 const projectIds=new Set(data.projects.map(p=>p.id)),memberIds=new Set(data.members.map(m=>m.id));
 for(const c of changes){
  const t=c.after;
  text(t.title,300,true);text(t.description||'',10000);text(t.ownerId||'',100);
  if(t.projectId&&!projectIds.has(t.projectId)||t.ownerId&&!memberIds.has(t.ownerId))throw authError('Dự án hoặc người phụ trách không tồn tại.');
  if(!['todo','doing','review','done'].includes(t.status)||!['urgent','high','normal','low'].includes(t.priority))throw authError('Trạng thái hoặc ưu tiên không hợp lệ.');
  if(t.progress!==undefined&&(!Number.isInteger(t.progress)||t.progress<0||t.progress>100))throw authError('Tiến độ phải là số nguyên từ 0 đến 100.');
  if(t.estimatedHours!==undefined&&(!Number.isFinite(t.estimatedHours)||t.estimatedHours<0||t.estimatedHours>100000))throw authError('Giờ công dự kiến không hợp lệ.');
 }
}
function flowAuthorizeSimpleTasks_(current,next,user,changes){
 for(const c of changes){
  const a=current.tasks.find(t=>t.id===c.id),b=next.tasks.find(t=>t.id===c.id);
  if(!a||!b)throw authError('Công việc không tồn tại.',404);
  if(!canEdit(current,user,a.projectId)||!canEdit(next,user,b.projectId))throw authError('Bạn chỉ có quyền xem công việc trong dự án này.',403);
 }
}
function flowRecordSimplePatch_(before,after,user,changes){
 const historyChanges=[];
 for(const c of changes){
  const fields=flowPatchChangedKeys_(c.before,c.after);
  if(fields.length)historyChanges.push({collection:'tasks',id:c.id,title:c.after.title,action:'edit',fields});
 }
 after.trash=before.trash||[];
 after.history=[...(before.history||[])];
 let item=null;
 if(historyChanges.length){
  item={id:Utilities.getUuid(),at:new Date().toISOString(),actor:user.name,changes:historyChanges};
  after.history.push(item);
 }
 after.history=after.history.slice(-200);
 return item;
}
function flowPatchNeedsNotify_(changes){
 return changes.some(c=>c.collection==='tasks'&&c.before&&c.after&&c.before.ownerId!==c.after.ownerId);
}
function flowNotifyUsersCached_(){
 try{
  const cache=CacheService.getScriptCache(),raw=cache.get('FLOW_NOTIFY_USERS_V1');
  if(raw)return JSON.parse(raw);
  const list=users_();cache.put('FLOW_NOTIFY_USERS_V1',JSON.stringify(list),30);return list;
 }catch(e){return users_();}
}
function flowVersionSimplePatch_(s,next,u,changes){
 const added=[];
 for(const c of changes){
  if(!same(c.before,c.after)){
   const item={id:Utilities.getUuid(),task_id:c.id,at:new Date().toISOString(),actor:u.name,payload:{before:c.before,after:c.after}};
   s.versions.push(item);added.push(item);
  }
 }
 s.versions=s.versions.slice(-2000);
 return added;
}
function statePatchAtomic_(body,u){
 if(!Number.isSafeInteger(body.revision))throw authError('Thiếu revision.');
 if(!Array.isArray(body.changes)||body.changes.length>3500)throw authError('Danh sách thay đổi không hợp lệ.');
 if(body.changes.length===0)return publicState_(readState_(),u);

 const simple=flowSimpleTaskPatch_(body.changes);
 if(simple)flowStaticValidateSimplePatch_(body.changes);
 const notifyUsers=flowPatchNeedsNotify_(body.changes)?flowNotifyUsersCached_():null;

 const lock=LockService.getScriptLock(),lockStarted=Date.now();let acquiredAt=0;
 let s=null,result=null;
 if(!lock.tryLock(20000))throw authError('Có người đang lưu, vui lòng thử lại.',409);
 acquiredAt=Date.now();flowPerfAdd_('lockWaitMs',acquiredAt-lockStarted);
 try{
  s=readState_();
  const next=applyPatch(s.data,body,u);

  if(simple){
   let t=Date.now();flowAuthorizeSimpleTasks_(s.data,next,u,body.changes);flowPerfAdd_('authorizeMs',Date.now()-t);
   t=Date.now();flowValidateSimpleTasks_(next,body.changes);flowPerfAdd_('validateMs',Date.now()-t);

   t=Date.now();const historyItem=flowRecordSimplePatch_(s.data,next,u,body.changes);flowPerfAdd_('recordChangesMs',Date.now()-t);

   let notificationAdds=[];
   if(notifyUsers){
    const beforeIds=new Set((s.data.notifications||[]).map(n=>n.id).filter(Boolean));
    t=Date.now();notifyChanges(s.data,next,notifyUsers,new Set(body.changes.map(c=>c.id)));flowPerfAdd_('notifyMs',Date.now()-t);
    notificationAdds=(next.notifications||[]).filter(n=>!n.id||!beforeIds.has(n.id));
   }

   t=Date.now();const versionAdds=flowVersionSimplePatch_(s,next,u,body.changes);flowPerfAdd_('versioningMs',Date.now()-t);

   const newRevision=s.revision+1;
   const deltaPayload={
    tasks:body.changes.map(c=>c.after),
    history:historyItem?[historyItem]:[],
    notifications:notificationAdds,
    versions:versionAdds
   };

   // Durable journal write first.
   flowDeltaAppend_(newRevision,deltaPayload);
   s.data=next;s.revision=newRevision;

   // Publish the matching cache while still holding the write lock.
   // This removes OPT08's post-unlock stale-cache race.
   const slot=PropertiesService.getScriptProperties().getProperty('ACTIVE')||'A';
   flowStateCacheInvalidate_(slot);
   flowStateCachePutJson_(slot,JSON.stringify(s));
  }else{
   result=commit_(s,next,u,body.changes,notifyUsers);
  }
 }finally{
  flowPerfAdd_('lockHoldMs',Date.now()-acquiredAt);
  lock.releaseLock();
 }

 if(result!==null)return result;
 return publicState_(s,u);
}
function publicState_(s,u){const t=Date.now(),v=visibleState({data:s.data,revision:s.revision},u);flowPerfAdd_('responseBuildMs',Date.now()-t);return v;}
function commit_(s,next,u,patchChanges,prefetchedNotifyUsers){
 const changedTaskIds=Array.isArray(patchChanges)?new Set(patchChanges.filter(c=>c.collection==='tasks').map(c=>c.id)):null;
 let t=Date.now();authorizeState(s.data,next,u);flowPerfAdd_('authorizeMs',Date.now()-t);
 t=Date.now();validate(next);flowPerfAdd_('validateMs',Date.now()-t);

 const projectMap=new Map(next.projects.map(p=>[p.id,p]));
 for(const task of next.tasks){const p=projectMap.get(task.projectId);if(p?.calendar)task.workCalendar=p.calendar;else delete task.workCalendar;}

 t=Date.now();
 const beforeCount=next.tasks.length;createRecurrences(s.data,next);const recurrenceCreated=next.tasks.length!==beforeCount;
 flowPerfAdd_('recurrenceMs',Date.now()-t);
 if(recurrenceCreated){t=Date.now();validate(next);flowPerfAdd_('validateMs',Date.now()-t);}

 t=Date.now();recordChanges(s.data,next,u);flowPerfAdd_('recordChangesMs',Date.now()-t);

 const needsNotify=!Array.isArray(patchChanges)||flowPatchNeedsNotify_(patchChanges);
 if(needsNotify){
  const notifyUsers=prefetchedNotifyUsers||flowNotifyUsersCached_();
  t=Date.now();notifyChanges(s.data,next,notifyUsers,changedTaskIds);flowPerfAdd_('notifyMs',Date.now()-t);
 }

 const created=[];try{
  t=Date.now();
  for(const task of next.tasks){if(!task.copyFilesFrom)continue;task_(s,u,task.copyFilesFrom);if(s.data.tasks.some(x=>x.id===task.id))throw authError('Task sao chép phải có ID mới.');for(const f of s.files.filter(f=>f.active&&f.taskId===task.copyFilesFrom)){const copy=DriveApp.getFileById(f.driveId).makeCopy(f.name,folder_());created.push(copy);const id=Utilities.getUuid();s.files.push({...f,id,taskId:task.id,driveId:copy.getId(),uploaded:new Date().toISOString()});task.description=task.description.split('/api/tasks/'+encodeURIComponent(task.copyFilesFrom)+'/attachments/'+f.id).join('/api/tasks/'+encodeURIComponent(task.id)+'/attachments/'+id);}delete task.copyFilesFrom;}

  if(changedTaskIds){
   const oldMap=new Map(s.data.tasks.map(x=>[x.id,x])),newMap=new Map(next.tasks.map(x=>[x.id,x]));
   for(const id of changedTaskIds){const old=oldMap.get(id),task=newMap.get(id);if(JSON.stringify(old)!==JSON.stringify(task))s.versions.push({id:Utilities.getUuid(),task_id:id,at:new Date().toISOString(),actor:u.name,payload:{before:old||null,after:task||null}});}
   // Recurrences are generated records and still need a version entry.
   if(recurrenceCreated)for(const task of next.tasks)if(!oldMap.has(task.id))s.versions.push({id:Utilities.getUuid(),task_id:task.id,at:new Date().toISOString(),actor:u.name,payload:{before:null,after:task}});
  }else{
   for(const task of next.tasks){const old=s.data.tasks.find(x=>x.id===task.id);if(JSON.stringify(old)!==JSON.stringify(task))s.versions.push({id:Utilities.getUuid(),task_id:task.id,at:new Date().toISOString(),actor:u.name,payload:{before:old||null,after:task}});}
  }
  s.versions=s.versions.slice(-2000);flowPerfAdd_('versioningMs',Date.now()-t);
  s.data=next;s.revision++;writeState_(s);return publicState_(s,u);
 }catch(e){for(const f of created)f.setTrashed(true);throw e;}
}
function folder_(){return DriveApp.getFolderById(PropertiesService.getScriptProperties().getProperty('FILES_ID'));}
function route_(r,u){const path=r.path.split('?')[0],method=r.method||'GET',b=r.body||{};
 if(path==='/load-test/http-key'){admin_(u);if(method==='POST')return loadTestCreateKey_();if(method==='GET')return loadTestKeyStatus_();if(method==='DELETE')return loadTestDisableKey_();throw authError('Lệnh load-test key không hỗ trợ.',405);}
 if(path==='/state'&&method==='PATCH')return statePatchAtomic_(b,u);
 const s=readState_();
 if(path==='/load-test/setup'&&method==='POST'){admin_(u);const count=Math.max(1,Math.min(200,Number(b.count)||1)),pid='__FLOW_LOAD_TEST__';s.data.projects=s.data.projects.filter(p=>p.id!==pid);s.data.tasks=s.data.tasks.filter(t=>t.projectId!==pid);s.data.projects.push({id:pid,name:'[LOAD TEST] Flow',description:'Dữ liệu tạm cho kiểm thử tải tự động. Có thể xóa sau test.',due:'',color:'#6366f1'});const now=new Date().toISOString();for(let i=0;i<count;i++){const id='__FLOW_LT_VU_'+String(i+1).padStart(4,'0');s.data.tasks.push({id,title:'Load test VU '+String(i+1).padStart(4,'0'),description:'',projectId:pid,ownerId:'',status:'todo',priority:'normal',start:'',due:'',progress:0,createdAt:now,subtasks:[],parentId:'',predecessors:[],links:{},milestone:false});}validate(s.data);s.revision++;writeState_(s);return {projectId:pid,revision:s.revision,tasks:s.data.tasks.filter(t=>t.projectId===pid)};}
 if(path==='/load-test/cleanup'&&method==='POST'){admin_(u);const pid='__FLOW_LOAD_TEST__',ids=new Set(s.data.tasks.filter(t=>t.projectId===pid).map(t=>t.id));s.data.tasks=s.data.tasks.filter(t=>t.projectId!==pid);s.data.projects=s.data.projects.filter(p=>p.id!==pid);s.data.comments=(s.data.comments||[]).filter(c=>!ids.has(c.taskId));s.data.notifications=(s.data.notifications||[]).filter(n=>!ids.has(n.taskId));s.versions=(s.versions||[]).filter(v=>!ids.has(v.task_id));s.data.history=(s.data.history||[]).filter(h=>!(h.changes||[]).some(c=>c.collection==='tasks'&&ids.has(c.id)));s.revision++;writeState_(s);return {ok:true,revision:s.revision};}
 if(path==='/session')return {user:u,setupRequired:false};
 if(path==='/state'&&method==='GET')return publicState_(s,u);
 if(path==='/sync'){const since=Number((r.path.match(/[?&]since=(\d+)/)||[])[1]||-1);if(since===s.revision)return {unchanged:true,revision:s.revision};return {full:publicState_(s,u)};}
 if(path==='/state'&&method==='PUT'){if(!Number.isSafeInteger(b.revision))throw authError('Thiếu revision.');if(b.revision!==s.revision)throw authError('Dữ liệu đã thay đổi, vui lòng tải lại.',409);const next=mergeVisible(s.data,b.data,u);return commit_(s,next,u,null,null);}
 if(path==='/directory')return {users:users_().filter(x=>!x.disabled)};
 if(path==='/users'){admin_(u);if(method==='GET')return {users:users_()};throw authError('Quản lý email trong tab Users của bảng tính, không dùng mật khẩu Flow.');}
 if(['/password','/login','/logout'].includes(path))throw authError('Bản Google dùng tài khoản Google. Đổi tài khoản trong trình duyệt.');
 if(path==='/drafts'){if(method==='GET')return {value:s.drafts[u.id]||null};if(method==='DELETE')delete s.drafts[u.id];else{if(JSON.stringify(b).length>500000)throw authError('Bản nháp quá lớn.');s.drafts[u.id]=b;}writeState_(s);return {ok:true};}
 if(path==='/notifications/read'){for(const n of s.data.notifications||[])if(n.userId===u.id)n.read=true;s.revision++;writeState_(s);return publicState_(s,u);}
 if(path==='/comment'){const t=task_(s,u,b.taskId,true);text(b.text,3000,true);const item={id:Utilities.getUuid(),taskId:t.id,text:b.text.trim(),authorId:u.id,author:u.name,at:new Date().toISOString()};s.data.comments=s.data.comments||[];if(s.data.comments.filter(c=>c.taskId===t.id).length>=500)throw authError('Tối đa 500 bình luận/task.');s.data.comments.push(item);s.revision++;writeState_(s);return publicState_(s,u);}
 if(path==='/attachment-counts'){const counts={};for(const f of s.files.filter(x=>x.active)){const t=s.data.tasks.find(t=>t.id===f.taskId);if(t&&canRead(s.data,u,t.projectId))counts[f.taskId]=(counts[f.taskId]||0)+1;}return {counts};}
 const match=path.match(/^\/tasks\/([^/]+)\/attachments(?:\/([^/]+))?$/);if(match){const id=decodeURIComponent(match[1]),fid=match[2];task_(s,u,id,method!=='GET');const files=s.files.filter(f=>f.taskId===id&&f.active);if(method==='GET'&&!fid)return {files:files.map(({driveId,...f})=>f)};if(fid){const f=files.find(f=>f.id===fid);if(!f)throw authError('Không tìm thấy file.',404);if(method==='DELETE'){f.active=false;writeState_(s);return {ok:true};}if(method==='GET'){const blob=DriveApp.getFileById(f.driveId).getBlob();return {name:f.name,mime:blob.getContentType(),base64:Utilities.base64Encode(blob.getBytes())};}}
 if(method==='POST'){const bytes=Utilities.base64Decode(b.base64||'');if(bytes.length>10*1024*1024)throw authError('File tối đa 10 MB.');const name=String(b.name||'file').slice(0,200),file=folder_().createFile(Utilities.newBlob(bytes,b.mime||'application/octet-stream',name)),f={id:Utilities.getUuid(),taskId:id,driveId:file.getId(),name,size:bytes.length,uploaded:new Date().toISOString(),active:true};try{s.files.push(f);writeState_(s);}catch(e){file.setTrashed(true);throw e;}return {id:f.id};}throw authError('Lệnh file không hỗ trợ.',405);}
 if(path==='/task-history'){const id=decodeURIComponent((r.path.match(/[?&]taskId=([^&]+)/)||[])[1]||'');task_(s,u,id);return {items:s.versions.filter(v=>v.task_id===id&&[v.payload.before,v.payload.after].every(t=>!t||canRead(s.data,u,t.projectId))).slice(-100).reverse().map(v=>({...v,payload:{...v.payload,filesBefore:[],filesAfter:[]}}))};}
 if(path==='/task-history/restore'){if(s.revision!==b.revision)throw authError('Dữ liệu đã thay đổi.',409);const v=s.versions.find(v=>v.id===b.id);if(!v||!['before','after'].includes(b.side)||!v.payload[b.side])throw authError('Phiên bản không hợp lệ.');task_(s,u,v.task_id,true);const next=structuredClone(s.data),at=next.tasks.findIndex(t=>t.id===v.task_id);next.tasks[at]=structuredClone(v.payload[b.side]);return commit_(s,next,u);}
 if(path==='/backups'){admin_(u);if(method==='GET')return {items:s.backups};if(method==='POST'){const copies=[],snapshot=structuredClone(s);try{for(const f of snapshot.files.filter(f=>f.active)){const copy=DriveApp.getFileById(f.driveId).makeCopy('backup-'+f.name,folder_());copies.push(copy);f.driveId=copy.getId();}const file=folder_().createFile('Flow-backup-'+Date.now()+'.json',JSON.stringify(snapshot),'application/json');copies.push(file);const item={id:file.getId(),at:new Date().toISOString(),kind:'manual',file_count:snapshot.files.filter(f=>f.active).length};s.backups.push(item);writeState_(s);return item;}catch(e){for(const f of copies)f.setTrashed(true);throw e;}}}
 if(path==='/backups/restore'){admin_(u);if(b.revision!==s.revision)throw authError('Dữ liệu đã thay đổi.',409);if(!s.backups.some(x=>x.id===b.id))throw authError('Không tìm thấy backup.',404);const saved=JSON.parse(DriveApp.getFileById(b.id).getBlob().getDataAsString());validate(saved.data);for(const f of saved.files.filter(f=>f.active))DriveApp.getFileById(f.driveId).getName();saved.revision=s.revision+1;saved.backups=s.backups;writeState_(saved);return publicState_(saved,u);}
 throw authError('Chức năng chưa hỗ trợ trong bản Apps Script: '+path,404);
}