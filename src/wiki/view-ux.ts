/** Runs in the wiki IIFE and shares its rendering helpers. Keep workspace
 * interactions here rather than mixing them into the Markdown renderer. */
export const notesWikiUxScript = String.raw`
  var ux={drafts:{},files:{},tasks:[],pending:Object.create(null),forgotten:Object.create(null),listRequest:0,sourceRequest:0,taskRequest:0,trashRequest:0,pageOffset:0,sourceOffset:0,answerOffset:0,draftOffset:0,taskOffset:0,trashOffset:0,query:'',kind:'',tag:'',answerQuery:'',nav:0,taskNav:0,sourceOffsetText:0,quote:'',importing:false,cancelImport:false,uploadId:'',urls:[],notice:''};
  function notify(message,action,data,level){ux.notice=message;if(typeof window.agentberth?.notify==='function')window.agentberth.notify(message,level||'info');var host=$('uxNotice'),labels={openSource:'查看素材',openPage:'查看页面',taskDraft:'查看提案',taskAnswer:'查看回答',goTasks:'任务',goTrash:'回收站'};host.innerHTML=action?button(action,labels[action]||'打开结果','ghost',data||''):'';host.hidden=!action}

  function draftKey(host){
    if(host.id==='pageView')return state.newPage?'page:new':state.editing?'page:'+state.page:'';
    if(host.id==='sourceView')return state.newSource?'source:new':'';
    if(host.id==='skillView')return state.newSkill?'skill:new':state.skill?'skill:'+state.skill:'';
    if(host.id==='settingsView')return 'schema';
    if(host.id==='askPanel')return 'question';
    if(host.id==='draftView')return state.draft?'review:'+state.draft:'';
    return host.dataset.draftKey||'';
  }
  function draftFields(host){var value={};host.querySelectorAll('[data-field]').forEach(function(node){if(node.closest('[data-draft-key]')!==host||node.type==='password'||/key|password|token|secret/i.test(node.dataset.field))return;if(node.type==='file'){if(node.files.length){ux.files[host.dataset.draftKey+':'+node.dataset.field]=Array.from(node.files);value.__files=Array.from(node.files).map(function(f){return f.name}).join('、')}return}value[node.dataset.field]=node.type==='checkbox'?String(node.checked):node.value});if(host.id==='pageView'&&state.editing)value.baseline=host.dataset.baseline||state.editToken||'';return value}
  function persistDraft(key,fields){
    var params={key:key,fields:fields||{},discard:fields===null};
    if(parent!==window)parent.postMessage({kind:'agentberth-plugin-save-draft',params:params},'*');
    else call('save_editor_draft',params).catch(err);
  }
  function rememberHost(host){if(!host.dataset.draftKey||host.dataset.dirty!=='true')return;var fields=draftFields(host),key=host.dataset.draftKey;delete ux.forgotten[key];ux.drafts[key]={key:key,fields:fields,at:new Date().toISOString()};persistDraft(key,fields);renderDraftShelf()}
  function rememberForms(){document.querySelectorAll('[data-draft-key]').forEach(rememberHost)}
  function forgetDraft(key){ux.forgotten[key]=true;delete ux.drafts[key];Object.keys(ux.files).forEach(function(name){if(name.indexOf(key+':')===0)delete ux.files[name]});document.querySelectorAll('[data-draft-key]').forEach(function(host){if(host.dataset.draftKey===key){delete host.dataset.draftKey;delete host.dataset.dirty}});persistDraft(key,null);renderDraftShelf()}
  function restoreHost(host){
    var key=draftKey(host);host.dataset.draftKey=key;if(host.id==='pageView')host.dataset.baseline=state.editToken||'';delete host.dataset.dirty;if(!key)return;
    var saved=ux.drafts[key];if(saved&&saved.fields){host.dataset.dirty='true';host.querySelectorAll('[data-field]').forEach(function(node){if(node.closest('[data-draft-key]')!==host)return;var value=saved.fields[node.dataset.field];if(value!==undefined){if(node.type==='checkbox')node.checked=value==='true';else if(node.type!=='file'&&node.type!=='password')node.value=value}var files=ux.files[key+':'+node.dataset.field];if(node.type==='file'&&files){try{var transfer=new DataTransfer();files.forEach(function(file){transfer.items.add(file)});node.files=transfer.files}catch(e){}}});if(host.id==='pageView'&&saved.fields.baseline!==undefined){state.editToken=saved.fields.baseline;host.dataset.baseline=saved.fields.baseline}if(saved.fields.__files&&!Object.keys(ux.files).some(function(name){return name.indexOf(key+':')===0})){var hint=document.createElement('p');hint.className='notice';hint.textContent='文字草稿已恢复，附件请重新选择：'+saved.fields.__files;host.prepend(hint)}}
  }
  var innerHTMLDescriptor=Object.getOwnPropertyDescriptor(Element.prototype,'innerHTML');
  ['pageView','sourceView','skillView','settingsView','draftView'].forEach(function(id){var host=$(id);Object.defineProperty(host,'innerHTML',{get:function(){return innerHTMLDescriptor.get.call(this)},set:function(html){rememberHost(this);innerHTMLDescriptor.set.call(this,html);restoreHost(this)}})});
  document.addEventListener('input',function(event){ux.nav++;if(state.tab==='wiki'&&state.newPage&&event.target.dataset.field==='title'){var slug=field('slug',$('pageView'));if(slug&&!slug.dataset.manual)slug.value=pageSlug(event.target.value)}if(state.tab==='wiki'&&state.newPage&&event.target.dataset.field==='slug')event.target.dataset.manual='true';var host=event.target.closest('[data-draft-key]');if(host&&event.target.type!=='password'){host.dataset.dirty='true';rememberHost(host)}});
  document.addEventListener('change',function(event){ux.nav++;var host=event.target.closest('[data-draft-key]');if(host){host.dataset.dirty='true';rememberHost(host)}});
  addEventListener('message',function(event){if(event.source===parent&&event.data&&event.data.kind==='agentberth-plugin-draft-saved')$('draftSaveState').textContent='草稿已保存至本机'});
  var renderedDraftKeys;
  function renderDraftShelf(){
    var keys=Object.keys(ux.drafts),signature=JSON.stringify(keys);
    // Saving text in an existing draft leaves the shelf controls in place.
    // A refresh between pointer down and up can otherwise swallow a click.
    if(signature===renderedDraftKeys)return;
    var shelf=$('draftShelf'),opened=shelf.querySelector('details')?.open;
    shelf.innerHTML=keys.length?'<details><summary>未保存草稿 · '+keys.length+'</summary>'+keys.map(function(key){return '<div class="row"><span class="grow">'+esc(key==='schema'?'知识库约定':key==='question'?'待提交的问题':key.replace(/^page:/,'页面：').replace(/^source:/,'素材：').replace(/^skill:/,'Skill：').replace(/^review:/,'审阅：'))+'</span>'+button('restoreEditorDraft','继续编辑','',' data-key="'+esc(key)+'"')+button('discardEditorDraft','放弃','ghost',' data-key="'+esc(key)+'"')+'</div>'}).join('')+'</details>':'';
    renderedDraftKeys=signature;if(opened&&shelf.querySelector('details'))shelf.querySelector('details').open=true;
  }
  function resumeDraft(key){var entry=ux.drafts[key];return (entry&&entry.fields?Promise.resolve(entry):call('editor_draft_download',{key:key}).then(readTransferText).then(function(text){return text?JSON.parse(text):null})).then(function(draft){if(!draft)return;ux.drafts[key]=draft;if(key==='question'){setTab('ask');restoreHost($('askPanel'));return}if(key==='schema'){setTab('settings');return}var parts=key.split(':'),type=parts.shift(),value=parts.join(':');if(type==='page'){state.newPage=value==='new';state.editing=!state.newPage;state.page=state.newPage?null:value;setTab('wiki')}else if(type==='source'){state.newSource=true;setTab('sources')}else if(type==='skill'){state.newSkill=value==='new';state.skill=state.newSkill?null:value;setTab('skills')}else if(type==='review'){state.draft=parts[0];state.draftSlug=parts.slice(1).join(':');setTab('review')}renderDraftShelf()})}
  function confirmAction(title,detail,accept){if(ux.dialogOpen)return Promise.resolve(false);ux.dialogOpen=true;return new Promise(function(resolve){var host=$('uxDialog');host.innerHTML='<div class="dialog-backdrop"><section role="dialog" aria-modal="true" aria-label="'+esc(title)+'" class="ux-dialog"><h2>'+esc(title)+'</h2><p>'+esc(detail)+'</p><div class="row">'+button('dialogCancel','取消','ghost')+button('dialogAccept',accept||'确认','primary')+'</div></section></div>';host.hidden=false;var previous=document.activeElement;host.querySelector('[data-action="dialogCancel"]').focus();var settled=false;var finish=function(value){if(settled)return;settled=true;ux.dialogOpen=false;host.hidden=true;host.innerHTML='';host.removeEventListener('click',click);document.removeEventListener('keydown',key,true);if(previous&&previous.isConnected)previous.focus();resolve(value)};var click=function(event){var action=event.target.closest('[data-action]');if(action&&action.dataset.action==='dialogAccept')finish(true);else if(action&&action.dataset.action==='dialogCancel')finish(false)};var key=function(event){if(event.key==='Escape'){event.preventDefault();event.stopPropagation();finish(false)}else if(event.key==='Tab'){var buttons=host.querySelectorAll('button');if(event.shiftKey&&document.activeElement===buttons[0]){event.preventDefault();buttons[buttons.length-1].focus()}else if(!event.shiftKey&&document.activeElement===buttons[buttons.length-1]){event.preventDefault();buttons[0].focus()}}};host.addEventListener('click',click);document.addEventListener('keydown',key,true)})}
  function captureDraft(host,key){return {key:key,host:host,fields:draftFields(host),nav:ux.nav}}
  function acknowledgeDraft(saved,nextKey,baseline){
    rememberForms();var current=ux.drafts[saved.key];
    if(!current||!current.fields||JSON.stringify(current.fields)===JSON.stringify(saved.fields)){forgetDraft(saved.key);return false}
    var fields=Object.assign({},current.fields),host=saved.host;
    if(baseline!==undefined)fields.baseline=baseline;
    nextKey=nextKey||saved.key;
    if(nextKey!==saved.key)forgetDraft(saved.key);
    delete ux.forgotten[nextKey];ux.drafts[nextKey]={key:nextKey,fields:fields,at:new Date().toISOString()};persistDraft(nextKey,fields);
    if(host.isConnected&&(host.dataset.draftKey===saved.key||!host.dataset.draftKey&&nextKey!==saved.key)){host.dataset.draftKey=nextKey;host.dataset.dirty='true';if(baseline!==undefined)host.dataset.baseline=baseline}
    renderDraftShelf();return true;
  }
  async function savePageEditor(){
    var host=$('pageView'),creating=state.newPage,selected=state.page,key=creating?'page:new':'page:'+selected,snapshot=captureDraft(host,key),fields=snapshot.fields;
    var saved=await call('save_page',{slug:creating?fields.slug:selected,title:fields.title,summary:fields.summary,body:fields.body,kind:fields.kind||undefined,createOnly:creating,expected:creating?undefined:fields.baseline});
    var same=state.newPage===creating&&state.page===selected&&(state.editing||state.newPage),changed=acknowledgeDraft(snapshot,same?'page:'+saved.slug:key,saved.hash);
    if(same){state.newPage=false;state.page=saved.slug;state.editing=changed;state.editToken=saved.hash;if(state.tab==='wiki')renderPage()}
    notify(changed?'提交的版本已保存，后续输入仍保留在草稿中。':'页面已保存。','openPage',' data-slug="'+esc(saved.slug)+'"');return refreshLists();
  }
  async function saveSkillEditor(){
    var host=$('skillView'),creating=state.newSkill,selected=state.skill,key=creating?'skill:new':'skill:'+selected,snapshot=captureDraft(host,key),fields=snapshot.fields;
    var saved=await call('save_skill',{name:fields.name,description:fields.description,kind:fields.kind,triggers:fields.triggers.split(/[,，]/).map(function(v){return v.trim()}).filter(Boolean),body:fields.body});
    var same=state.newSkill===creating&&state.skill===selected,changed=acknowledgeDraft(snapshot,same?'skill:'+saved.name:key);
    if(same){state.newSkill=false;state.skill=saved.name}
    notify(changed?'Skill 已保存，后续输入仍保留在草稿中。':'Skill 已保存。');await refreshLists();if(same&&!state.newSkill&&state.skill===saved.name&&state.tab==='skills')renderSkill();
  }
  async function saveSchemaEditor(){var snapshot=captureDraft($('settingsView'),'schema');await call('save_schema',{value:snapshot.fields.schema});var changed=acknowledgeDraft(snapshot);if(!changed)restoreHost($('settingsView'));notify(changed?'约定已保存，后续输入仍保留在草稿中。':'知识库约定已保存。')}
  async function reviewProposal(action){
    var draft=state.draft,snapshot=captureDraft($('draftView'),'review:'+draft);
    if(action==='approve'&&Object.keys(ux.drafts).some(function(key){return key.indexOf('review:'+draft+':')===0})){notify('有未保存的逐页审阅，请先保存对应页面的修改。');return}
    var task=await call('review_draft',{id:draft,action:action,feedback:snapshot.fields.feedback||''});startTask(task,'review',snapshot.nav,{draft:draft,snapshot:snapshot});
  }
  async function askQuestion(){
    var snapshot=captureDraft($('askPanel'),'question'),question=(snapshot.fields.question||'').trim();if(!question)throw new Error('请输入问题');
    var task=await call('ask',{question:question}),changed=acknowledgeDraft(snapshot);
    if(!changed){$('question').value='';restoreHost($('askPanel'))}
    $('askProgress').textContent='已提交…';startTask(task,'ask',snapshot.nav);
  }
  function flushEditorDrafts(){
    rememberForms();
    if(parent===window)return Promise.all(Object.values(ux.drafts).filter(function(draft){return draft.fields}).map(function(draft){return call('save_editor_draft',{key:draft.key,fields:draft.fields})}));
    return new Promise(function(resolve,reject){var id='flush-'+Date.now()+'-'+Math.random(),timer=setTimeout(function(){removeEventListener('message',receive);reject(new Error('等待草稿保存超时，请重试'))},60000);function receive(event){if(event.source!==parent||event.data?.kind!=='agentberth-plugin-drafts-flushed'||event.data.id!==id)return;clearTimeout(timer);removeEventListener('message',receive);event.data.error?reject(new Error(event.data.error)):resolve()}addEventListener('message',receive);parent.postMessage({kind:'agentberth-plugin-flush-drafts',id:id},'*')});
  }
  async function restoreWorkspace(run){
    if(ux.restoring)throw new Error('知识库正在恢复');ux.restoring=true;var dialog=$('uxDialog'),previous=document.activeElement;
    dialog.innerHTML='<div class="dialog-backdrop"><section role="dialog" aria-modal="true" aria-busy="true" tabindex="-1" class="ux-dialog"><h2>正在恢复知识库…</h2><p>正在保存编辑草稿并恢复内容，请稍候。</p></section></div>';dialog.hidden=false;dialog.querySelector('section').focus();
    try{
      await flushEditorDrafts();var result=await run();
      // Detach old editors before repainting: their next click must not save
      // pre-restore drafts back over the newly restored files.
      document.querySelectorAll('[data-draft-key]').forEach(function(host){delete host.dataset.draftKey;delete host.dataset.dirty;delete host.dataset.baseline});
      ux.drafts={};ux.files={};ux.forgotten=Object.create(null);ux.backupId='';ux.nav++;ux.listRequest++;ux.sourceRequest++;
      state.newPage=false;state.editing=false;state.newSource=false;state.newSkill=false;state.page=null;state.source=null;state.draft=null;state.draftSlug='';state.skill=null;state.answer=null;state.answerDetail=null;state.task=null;state.file='';state.lint=null;
      $('question').value='';['pageView','sourceView','skillView','draftView','settingsView','answerView'].forEach(function(id){$(id).innerHTML=''});restoreHost($('askPanel'));
      await Promise.all([refreshStatus(),refreshLists(),loadTasks(),call('editor_drafts').then(function(drafts){drafts.forEach(function(draft){ux.drafts[draft.key]=draft})})]);render();return result;
    }finally{ux.restoring=false;dialog.hidden=true;dialog.innerHTML='';if(previous?.isConnected)previous.focus();else document.querySelector('.tabs [data-tab="'+state.tab+'"]').focus()}
  }
  async function uploadBytes(startCommand,chunkCommand,params,bytes){var start=await call(startCommand,params),result;try{for(var offset=0;offset<Math.max(1,bytes.length);offset+=36*1024){var part=bytes.subarray(offset,offset+36*1024);result=await call(chunkCommand,{id:start.id,base64:btoa(Array.from(part,function(byte){return String.fromCharCode(byte)}).join('')),done:offset+36*1024>=bytes.length})}return result}catch(error){await call('cancel_transfer',{id:start.id}).catch(function(){});throw error}}
  function saveCompleteSource(title,text,staging){return uploadBytes('source_text_start','source_text_chunk',{title:title,staging:staging},new TextEncoder().encode(text))}
  async function readTransferText(info){if(!info)return null;var offset=0,text='',decoder=new TextDecoder('utf-8',{fatal:true});try{for(;;){var part=await call('binary_chunk',{id:info.id,offset:offset}),bytes=Uint8Array.from(atob(part.base64),function(c){return c.charCodeAt(0)});text+=decoder.decode(bytes,{stream:!part.done});offset=part.next;if(part.done)return text}}finally{call('cancel_transfer',{id:info.id}).catch(function(){})}}
  async function captureSessions(force){if(!force&&!ux.sessionError&&ux.sessionsLoadedAt&&Date.now()-ux.sessionsLoadedAt<30000)return state.sessions;var rows=[];for(var offset=0;;offset+=50){var page=await call('list_capture_sessions',{offset:offset,limit:50});rows.push.apply(rows,page);if(page.length<50)break}ux.sessionsLoadedAt=Date.now();ux.sessionError='';return rows}
  function pager(host,kind,offset,count,size){var old=host.parentElement.querySelector('[data-pager="'+kind+'"]');if(old)old.remove();var div=document.createElement('div');div.dataset.pager=kind;div.className='row pager';div.innerHTML=(offset?button('pagePrev','上一页','ghost',' data-kind="'+kind+'"'):'')+'<small>第 '+(Math.floor(offset/size)+1)+' 页</small>'+(count===size?button('pageNext','下一页','ghost',' data-kind="'+kind+'"'):'');host.after(div)}
  renderPageList=function(){var rows=state.pages;$('pageList').innerHTML=rows.length?rows.map(function(p){return '<button class="item'+(state.page===p.slug?' selected':'')+'" data-action="openPage" data-slug="'+esc(p.slug)+'"><strong>'+esc(p.title)+'</strong><span>'+esc(p.summary||'（无摘要）')+' · '+p.backlinks+' 入链</span></button>'}).join(''):empty(ux.query?'没有匹配的页面':'暂无页面');pager($('pageList'),'pages',ux.pageOffset,rows.length,25)};
  var sourceListBase=renderSourceList;renderSourceList=function(){sourceListBase();pager($('sourceList'),'sources',ux.sourceOffset,state.sources.length,25)};
  var draftListBase=renderDraftList;renderDraftList=function(){draftListBase();pager($('draftList'),'drafts',ux.draftOffset,state.drafts.length,10)};
  var answerListBase=renderAnswerList;renderAnswerList=function(){answerListBase();pager($('answerList'),'answers',ux.answerOffset,state.answers.length,25)};
  pickPage=function(){if(state.newPage||state.editing||state.page)return false;state.page=state.pages.length?state.pages[0].slug:null;return !!state.page};
  refreshLists=function(){var request=++ux.listRequest;return Promise.all([call('list_pages',{offset:ux.pageOffset,limit:25,query:ux.query,kind:ux.kind,tag:ux.tag}),call('list_sources',{offset:ux.sourceOffset,limit:25}),call('list_drafts',{offset:ux.draftOffset,limit:10}),call('list_skills'),call('answers',{offset:ux.answerOffset,limit:25,query:ux.answerQuery}),captureSessions(false).catch(function(error){ux.sessionError=String(error);return state.sessions||[]})]).then(function(values){if(request!==ux.listRequest)return;state.pages=values[0];state.sources=values[1];state.drafts=values[2];state.skills=values[3];state.answers=values[4];state.sessions=values[5];if(state.tab==='sources'&&!state.newSource&&!state.source&&field('session',$('sourceView'))){var select=field('session',$('sourceView')),selected=select.value,options=captureOptions($('captureQuery')?.value||'');if(select.dataset.options!==options){select.innerHTML=options;select.dataset.options=options;if(Array.from(select.options).some(function(option){return option.value===selected}))select.value=selected}showCaptureSelection();if(ux.sessionError)$('captureStatus').textContent='读取会话失败：'+ux.sessionError}var picked=pickPage();renderListsOnly();if(picked&&state.tab==='wiki')renderPage()}).catch(err)};
  var renderBase=render;render=function(){if(state.tab==='tasks'){renderTasks();return}if(state.tab==='trash'){renderTrash();return}renderBase();if(state.tab==='settings')renderBackupControls();renderDraftShelf()};
  var statusBase=renderStatus;renderStatus=function(){statusBase();if(state.status){$('setupGuide').hidden=state.status.ready;$('taskCount').textContent=state.status.activeTasks||''}};
  function taskSummary(task){var r=task.result;if(!r)return '';if(task.kind==='capture'){if(r.skipped)return '会话内容未变化，已复用原素材';if(typeof r.events==='number')return '已全量导入 '+r.events+' 条记录';if(typeof r.pages==='number')return '已导入 '+r.pages+' 页';return r.id?'素材已保存':''}if(r.published)return '发布 '+(r.publishedCount===undefined?r.published.length:r.publishedCount)+' 页，跳过 '+(r.skippedCount===undefined?r.skipped.length:r.skippedCount)+' 页'+((r.skippedDetails||[]).length?'：'+r.skippedDetails.map(function(x){return x.slug+'（'+x.reason+'）'}).join('；'):'');return task.kind==='compile'&&typeof r==='string'?'提案已就绪':r.slug?'已归档为 '+r.slug:task.kind==='ask'?'回答已生成':''}
  function resultAction(task){var r=task.result;if(task.status!=='done'||!r)return '';if(task.kind==='capture'&&r.id)return button('openSource','查看素材','',' data-id="'+esc(r.id)+'"');if(task.kind==='compile'&&typeof r==='string')return button('taskDraft','查看提案','',' data-id="'+esc(r)+'"');if(r.slug)return button('openPage','查看页面','',' data-slug="'+esc(r.slug)+'"');if(task.kind==='ask'&&r.at)return button('taskAnswer','查看回答','',' data-at="'+esc(r.at)+'"');return ''}
  function loadTasks(){
    var request=++ux.taskRequest,params={offset:ux.taskOffset,limit:25};
    if($('taskFilter').value)params.status=$('taskFilter').value;
    return call('tasks',params).then(function(tasks){
      if(request!==ux.taskRequest)return;
      if(!tasks.length&&ux.taskOffset){ux.taskOffset-=25;return loadTasks()}
      ux.tasks=tasks;if(state.tab==='tasks')renderTasks();
    }).catch(err);
  }
  function renderTasks(){
    var host=$('taskView'),html=ux.tasks.length?ux.tasks.map(function(task){
      var active=task.status==='queued'||task.status==='running',id=' data-id="'+esc(task.id)+'"',summary=taskSummary(task);
      var stateLabel=task.status==='cancelled'&&!task.removable?'正在取消':({queued:'排队中',running:'处理中',done:'已完成',failed:'失败',cancelled:'已取消'})[task.status]||task.status;
      var content='<p>'+esc(stateLabel)+(task.progress&&task.progress!==stateLabel?' · '+esc(task.progress):'')+' · '+esc(date(task.startedAt))+'</p>'+(task.error?'<p class="error">'+esc(task.error)+'</p>':'')+(summary?'<p>'+esc(summary)+'</p>':'');
      var actions=(active?button('cancelTask','取消任务','danger',id):'')+
        (task.removable&&task.retry&&task.status!=='done'?button('retryTask','重试','primary',id):'')+
        resultAction(task)+(task.removable?button('deleteTask','删除记录','ghost',id):'');
      return card(task.label,content+(actions?'<div class="row">'+actions+'</div>':''));
    }).join(''):empty('暂无任务');
    if(html!==ux.taskHtml){ux.taskHtml=html;host.innerHTML=html}
    var page=ux.taskOffset+':'+ux.tasks.length;if(page!==ux.taskPager){ux.taskPager=page;pager(host,'tasks',ux.taskOffset,ux.tasks.length,25)}
  }
  startTask=function(id,origin,nav,context){ux.taskContext=context||{};state.task=id;state.taskOrigin=origin;ux.taskNav=nav===undefined?ux.nav:nav;ux.taskTab=state.tab;notify('任务已提交，可在任务中心查看进度。','goTasks');pollTask();loadTasks()};
  pollTask=function(){var id=state.task;if(!id)return;return call('task',{id:id}).then(function(task){if(state.task!==id)return;if(!task){state.task=null;$('askProgress').textContent='';return loadTasks()}if(task.status==='queued'||task.status==='running'){if(state.taskOrigin==='ask')$('askProgress').textContent=task.progress+'…';return}var origin=state.taskOrigin,context=ux.taskContext||{};state.task=null;$('askProgress').textContent='';if(task.status==='failed'||task.status==='cancelled'){notify(task.error||'任务已取消','goTasks','',task.status==='failed'?'error':'warning');loadTasks();return}if(origin!=='capture'&&!(origin==='ask'&&task.result&&(ux.taskNav!==ux.nav||state.tab!=='ask')))notify(taskSummary(task)||'任务已完成。','goTasks');if(origin==='capture'&&task.result){notify(taskSummary(task)+'。','openSource',' data-id="'+esc(task.result.id)+'"')}else if(origin==='ask'&&task.result){if(ux.taskNav===ux.nav&&state.tab==='ask'){state.answer=task.result.at;state.answerDetail=task.result;state.answerDetail.full=true;renderAsk()}else notify('新的回答已生成，当前阅读与问题草稿已保留。','taskAnswer',' data-at="'+esc(task.result.at)+'"')}else if(origin==='compile'&&typeof task.result==='string'){if(ux.taskNav===ux.nav&&state.tab===ux.taskTab){state.draft=task.result;state.draftSlug='';setTab('review')}}else if(origin==='review'){if(context.snapshot)acknowledgeDraft(context.snapshot);if(state.tab==='review'&&state.draft===context.draft)renderReview()}else if(origin==='archive'&&task.result&&ux.taskNav===ux.nav){state.page=task.result.slug;setTab('wiki')}return Promise.all([refreshLists(),refreshStatus(),loadTasks()])}).catch(err)};
  function renderTrash(){var request=++ux.trashRequest;call('trash',{offset:ux.trashOffset,limit:25}).then(function(items){if(state.tab!=='trash'||request!==ux.trashRequest)return;if(!items.length&&ux.trashOffset){ux.trashOffset=0;return renderTrash()}$('trashView').innerHTML=(items.length?'<div class="row">'+button('clearTrash','清空回收站','danger')+'</div>':'')+(items.length?items.map(function(item){return card(item.title,'<p>'+esc(item.kind==='page'?'页面':'素材')+' · '+esc(date(item.at))+'</p><div class="row">'+button('restoreTrash','恢复','primary',' data-id="'+esc(item.id)+'"')+button('purgeTrash','永久删除','danger',' data-id="'+esc(item.id)+'"')+'</div>')}).join(''):empty('回收站为空。删除的页面和素材可在这里恢复。'));pager($('trashView'),'trash',ux.trashOffset,items.length,25)}).catch(err)}
  function collectionActive(){return state.tab==='sources'&&!state.newSource&&!state.source}
  function loadCollection(force){
    if(!collectionActive())return Promise.resolve();var request=ux.collectionRequest=(ux.collectionRequest||0)+1;
    var inbox=call('inbox_status').then(function(info){if(!collectionActive()||request!==ux.collectionRequest)return;var host=$('inboxPanel');if(!host)return;var signature=JSON.stringify(info);if(host.dataset.signature===signature)return;host.dataset.signature=signature;host.innerHTML=card('自动采集目录','<p role="status">'+(info.watching?'正在监听':'监听未启动')+' · 待处理 '+(info.pendingCount===undefined?info.pending.length:info.pendingCount)+' · 已归档 '+info.archived+' · 失败 '+(info.failedCount||0)+(info.scanning?' · 正在扫描':'')+'</p><label>采集目录<input id="inboxPath" readonly value="'+esc(info.dir)+'"></label><div class="row">'+button('selectInboxPath','选择目录','ghost')+button('scanInbox','重新扫描','primary')+button('refreshCollection','刷新状态','ghost')+'</div><p class="muted">'+(info.autoCompile?(info.modelReady?'自动编译已启用':'模型未配置'):'自动编译已关闭')+'</p>'+(info.pending.length?'<p>待处理：'+esc(info.pending.join('、'))+'</p>':'')+((info.failed||[]).length?'<label>失败文件目录<input readonly value="'+esc(info.failedDir)+'"></label><p>失败文件：'+esc(info.failed.join('、'))+'</p>':'')+(info.errors||[]).slice(-5).map(function(error){return '<p class="form-error">'+esc(error.name+'：'+error.message)+'</p>'}).join(''))}).catch(function(error){if(collectionActive()&&request===ux.collectionRequest&&$('inboxPanel')){delete $('inboxPanel').dataset.signature;$('inboxPanel').innerHTML='<p role="alert">自动采集状态读取失败：'+esc(error)+'</p>'+button('refreshCollection','重试','ghost')}});
    var sessions=captureSessions(force).then(function(rows){if(!collectionActive()||request!==ux.collectionRequest)return;state.sessions=rows;var select=field('session'),selected=select.value,options=captureOptions($('captureQuery').value);if(select.dataset.options!==options){select.innerHTML=options;select.dataset.options=options;if(Array.from(select.options).some(function(option){return option.value===selected}))select.value=selected}showCaptureSelection();$('captureStatus').textContent=rows.length?''+rows.length+' 个会话':'暂无可导入会话';$('captureStatus').setAttribute('role','status')}).catch(function(error){ux.sessionError=String(error);if(collectionActive()&&request===ux.collectionRequest){$('captureStatus').textContent='读取会话失败：'+String(error);$('captureStatus').setAttribute('role','alert')}});
    return Promise.all([inbox,sessions]);
  }
    function download(info,display){var chunks=[],offset=0;function next(){return call('binary_chunk',{id:info.id,offset:offset}).then(function(part){chunks.push(Uint8Array.from(atob(part.base64),function(c){return c.charCodeAt(0)}));offset=part.next;if(!part.done)return next();var blob=new Blob(chunks,{type:info.mime}),url=URL.createObjectURL(blob);ux.urls.push(url);if(display){(ux.sourceUrls||(ux.sourceUrls=[])).push(url);display(url);return}var link=document.createElement('a');link.href=url;link.download=info.name;document.body.appendChild(link);link.click();link.remove();notify('已开始下载 '+info.name+'，请在系统下载目录查看。');setTimeout(function(){URL.revokeObjectURL(url)},60000)})}return next().finally(function(){call('cancel_transfer',{id:info.id}).catch(function(){})})}
  var renderSourceBase=renderSource;
  renderSource=function(){(ux.sourceUrls||[]).forEach(function(url){URL.revokeObjectURL(url)});ux.sourceUrls=[];if(state.newSource){renderSourceBase();var file=field('sourceFile',$('sourceView'));if(file){file.onchange=function(){var host=$('sourceView');host.dataset.dirty='true';rememberHost(host)};var label=file.closest('label');var options=document.createElement('div');options.className='row';options.innerHTML='<label class="check"><input type="checkbox" data-field="compileImported" '+(state.status&&state.status.automation.autoCompile?'checked':'')+'> 保存后编译为提案</label>';label.after(options);var recovered=ux.drafts['source:new']?.fields;['compileImported'].forEach(function(name){var control=field(name,$('sourceView'));if(control&&recovered&&recovered[name]!==undefined)control.checked=recovered[name]==='true'})}return}renderSourceList();var host=$('sourceView');if(!state.source){host.innerHTML='<div id="inboxPanel"><p>正在读取自动采集状态…</p></div>'+captureCard();showCaptureSelection();loadCollection(false);return}var id=state.source;call('get_source',{id:id}).then(function(source){if(!source||state.source!==id||state.tab!=='sources')return;host.innerHTML=card(source.title,(source.autoCompilePaused?'<p class="notice">自动编译已暂停</p>':'')+'<p>'+esc(source.totalCharacters||source.text.length)+' 字 · '+(source.imageCount||source.images.length)+' 图</p><div class="row">'+button('compileSource',source.staging?'完成保存并编译':'编译为提案','primary',' data-id="'+esc(id)+'"')+button('deleteSource','移入回收站','danger',' data-id="'+esc(id)+'"')+'</div><div id="mixedParts" class="stack"></div><div id="sourceAssets" class="stack"></div><div class="row" id="sourcePages"></div><div id="sourceText" class="source-fulltext"></div><div id="sourceTextPager" class="row"></div>');var assets=$('sourceAssets');if(source.hasDirectory)return loadOriginalDirectory(id,'',0);if(source.partCount)loadSourceParts(id,0);if(source.document){assets.innerHTML='<p>PDF · '+source.document.pages+' 页 '+button('sourceAsset','下载原 PDF','',' data-id="'+esc(id)+'" data-name="'+esc(source.document.asset)+'"')+'</p>';var pages=source.document.ranges||[];$('sourcePages').innerHTML=pages.map(function(page){return button('sourcePage','第 '+page.page+' 页','ghost',' data-offset="'+page.start+'"')}).join('')+'<label>跳转 PDF 页码<input id="pdfPageNumber" type="number" min="1" max="'+source.document.pages+'" value="1"></label>'+button('sourcePageNumber','查看该页文本','ghost')}source.images.forEach(function(name){var box=document.createElement('div');box.className='source-image';box.innerHTML=button('sourceAsset','下载图片','',' data-id="'+esc(id)+'" data-name="'+esc(name)+'"');assets.appendChild(box);call('download_source_asset',{id:id,name:name}).then(function(info){return download(info,function(url){if(box.isConnected){var image=document.createElement('img');image.src=url;image.alt=source.imageLabels?.[name]||'原始素材图片';box.prepend(image)}})}).catch(err)});if(source.imageCount>source.images.length)assets.insertAdjacentHTML('beforeend',button('moreSourceAssets','加载后续图片','ghost',' data-id="'+esc(id)+'" data-offset="'+source.images.length+'"'));readSource(ux.sourceOffsetText,ux.quote);ux.quote=''}).catch(err)};
  function readSource(offset,quote,page){var id=state.source,request=++ux.sourceRequest;call('source_text',{id:id,offset:quote?undefined:offset||0,quote:quote||'',page:page||undefined}).then(function(result){if(request!==ux.sourceRequest||state.source!==id||!$('sourceText'))return;ux.sourceOffsetText=result.offset===undefined?offset||0:result.offset;var host=$('sourceText');host.textContent=result.text;if(quote&&result.text.includes(quote)){var index=result.text.indexOf(quote),mark=document.createElement('mark');host.textContent='';host.append(document.createTextNode(result.text.slice(0,index)));mark.textContent=quote;host.append(mark,document.createTextNode(result.text.slice(index+quote.length)));mark.scrollIntoView({block:'center'})}$('sourceTextPager').innerHTML=(ux.sourceOffsetText?button('sourceTextPrev','上一段','ghost'):'')+'<small>显示 '+(ux.sourceOffsetText+1)+'–'+result.next+' / '+result.total+' 字</small>'+(result.next<result.total?button('sourceTextNext','下一段','ghost',' data-offset="'+result.next+'"'):'')}).catch(err)}
  loadDraftPage=function(id,slug,offset){return call('draft_page',{id:id,slug:slug,offset:offset||0}).then(function(page){if(!page||state.draft!==id||state.draftSlug!==slug)return;var box=$('draftDiff');if(!box)return;if(!offset)box.innerHTML=card(page.title+' · 变更预览','<div class="diff"></div><div class="diff-more"></div><div id="reviewEditor"></div>');box.querySelector('.diff').insertAdjacentHTML('beforeend',page.diff.map(function(row){return '<div class="'+row.type+'">'+(row.type==='add'?'+ ':row.type==='del'?'- ':'  ')+esc(row.text)+'</div>'}).join(''));box.querySelector('.diff-more').innerHTML=page.hasMore?button('moreDraftDiff','加载后续变更','',' data-offset="'+page.nextOffset+'"'):'';if(!offset)return call('draft_page_text',{id:id,slug:slug}).then(function(value){if(!value||state.draft!==id||state.draftSlug!==slug||!$('reviewEditor'))return;var edit=$('reviewEditor');edit.dataset.draftKey='review:'+id+':'+slug;edit.innerHTML='<label class="check"><input type="checkbox" data-field="include" '+(value.selected?'checked':'')+'> 选中此页并允许发布</label>'+mdEditor('审阅正文，可修改后发布','draftBody',14,value.body,30000)+'<label class="check"><input type="checkbox" data-field="merge" '+(value.merge?'checked':'')+'> 本次允许合并人工编辑页（仍校验版本冲突）</label>'+button('saveDraftPage','保存本页审阅','primary');if(!value.editable)edit.querySelectorAll('input,textarea,button').forEach(function(n){n.disabled=true});restoreHost(edit)})}).catch(err)};
  function selectedMaterials(){return Array.from(field('sourceFile',$('sourceView'))?.files||[])}
  function partId(){return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g,function(c){var r=Math.floor(Math.random()*16);return (c==='x'?r:(r&3|8)).toString(16)})}
  function importProgress(){var box=$('importProgress'),group=ux.importGroup;if(box&&group)box.textContent=group.title+'：'+(group.fileState||group.state)}
  async function uploadMaterial(group){
    var file=group.file,name=file.name;
    if(!/\.(zip|pdf|md|markdown|txt|png|jpe?g|webp|gif)$/i.test(name))throw new Error('文件类型不受支持：'+name);
    var start=await call('source_file_start',{sourceId:group.sourceId,name:name});
    ux.uploadId=start.id;
    try{
      for(var offset=0;offset<Math.max(file.size,1);offset+=36*1024){
        if(ux.cancelImport)throw new Error('已取消');
        var bytes=new Uint8Array(await file.slice(offset,offset+36*1024).arrayBuffer()),done=offset+36*1024>=file.size;
        var base64=btoa(Array.from(bytes,function(byte){return String.fromCharCode(byte)}).join(''));
        group.fileState=done?'正在读取…':'上传 '+Math.round((offset+36*1024)*100/file.size)+'%';importProgress();
        var result=await call('source_file_chunk',{id:start.id,base64:base64,done:done});
        if(done){ux.importTask=result;ux.uploadId=''}
      }
      for(;;){
        if(ux.cancelImport)throw new Error('已取消');
        var task=await call('task',{id:ux.importTask});group.fileState=task.progress;importProgress();
        if(task.status==='done')break;
        if(task.status==='failed'||task.status==='cancelled')throw new Error(task.error||'导入已取消');
        await new Promise(function(resolve){setTimeout(resolve,250)});
      }
      ux.importTask='';group.uploaded=true;group.fileState='';
    }finally{
      if(ux.importTask){await call('cancel_task',{id:ux.importTask}).catch(function(){});ux.importTask=''}
      if(ux.uploadId){await call('cancel_transfer',{id:ux.uploadId}).catch(function(){});ux.uploadId=''}
    }
  }
  async function runImport(){
    if(ux.importing)throw new Error('已有素材正在导入，请先完成或取消');
    var group=ux.importGroup,submit=$('sourceView')?.querySelector('[data-action="startImport"]'),cancel=$('sourceView')?.querySelector('[data-action="cancelImport"]');
    ux.importing=true;ux.cancelImport=false;group.fileState='';
    if(submit)submit.disabled=true;if(cancel)cancel.hidden=false;
    try{
      if(!group.sourceId){
        group.state='正在保存素材…';importProgress();
        group.sourceId=(await saveCompleteSource(group.title,group.body,true)).id;
      }
      if(ux.cancelImport)throw new Error('已取消');
      if(group.file&&!group.uploaded)await uploadMaterial(group);
      if(ux.cancelImport)throw new Error('已取消');
      if(!group.saved){await call('finalize_source',{id:group.sourceId,autoCompile:group.compile});group.saved=true}
      var task=group.compile&&state.status?.ready?await call('compile',{sourceId:group.sourceId,reuse:true}):null;
      var changed=acknowledgeDraft(ux.importSnapshot);
      if(!changed&&ux.nav===ux.importSnapshot.nav&&state.tab==='sources'){state.newSource=false;state.source=group.sourceId;renderSource()}
      notify(task?'已保存素材，已提交编译任务。':'已保存素材。',task?'goTasks':'openSource',task?'':' data-id="'+esc(group.sourceId)+'"');
      if(task)startTask(task,'compile',ux.importSnapshot.nav);
      $('retryImportGroup')?.remove();
    }catch(error){
      if(group.sourceId&&!group.saved&&await call('discard_empty_source',{id:group.sourceId}).catch(function(){return false}))group.sourceId='';
      group.fileState='';group.state=String(error.message||error);importProgress();
      var box=$('importProgress');$('retryImportGroup')?.remove();if(box)box.insertAdjacentHTML('afterend',button('retryImports','继续 / 重试导入','primary',' id="retryImportGroup"'));
      if(!ux.cancelImport)notify(group.state,null,'','error');
    }finally{
      ux.importing=false;if(submit?.isConnected)submit.disabled=false;if(cancel?.isConnected)cancel.hidden=true;
      await Promise.all([refreshLists(),loadTasks()])
    }
  }
  function importFiles(files){
    if(ux.importing)throw new Error('已有素材正在导入，请先完成或取消');
    var host=$('sourceView'),body=val('text'),title=val('title').trim(),compile=!!field('compileImported',host)?.checked;
    if(files.length>1)throw new Error('请选择一个文件，多份素材请打包成 ZIP');
    if(!files.length&&!body.trim())throw new Error('请填写正文或选择一个文件');
    ux.importSnapshot=captureDraft(host,'source:new');
    ux.importGroup={file:files[0],body:body,title:title||(files[0]?.name.replace(/\.[^.]+$/,'')||'正文素材'),compile:compile,state:'待导入'};
    return runImport();
  }
  async function loadOriginalDirectory(id,directory,offset){
    var box=$('mixedParts'),request=++ux.sourceRequest,result=await call('source_directory',{id:id,directory:directory,offset:offset});
    if(request!==ux.sourceRequest||state.source!==id||state.tab!=='sources'||!box?.isConnected)return;
    var attrs=function(name){return ' data-id="'+esc(id)+'" data-path="'+esc(name)+'"'};
    var crumbs=button('openDirectory','原始文件','ghost',attrs(''));
    if(directory){var levels=directory.split('/');crumbs+=levels.map(function(name,index){return ' / '+button('openDirectory',name,'ghost',attrs(levels.slice(0,index+1).join('/')))}).join('')}
    if(!offset)box.innerHTML='<nav class="source-breadcrumbs" aria-label="素材目录">'+crumbs+'</nav><div class="stack source-directory-items"></div>';
    var items=box.querySelector('.source-directory-items');
    items.querySelector('[data-offset]')?.remove();
    items.insertAdjacentHTML('beforeend',result.items.map(function(item){
      var name=item.name.split('/').pop(),folder=item.kind==='directory';
      return '<div class="row source-entry">'+button(folder?'openDirectory':'openOriginal',name,folder?'source-folder':'source-file',attrs(item.name))+
        (folder?' <small>目录</small>':' <small>'+esc(item.pages?item.pages+' 页':item.size+' B')+'</small>')+'</div>';
    }).join('')+(result.hasMore?button('openDirectory','加载后续文件','ghost',attrs(directory)+' data-offset="'+result.next+'"'):''));
    if(!result.total)items.innerHTML=empty('空目录');
  }
  function originalInfo(id,path){return call('download_original',{id:id,path:path})}
  function loadOriginalImage(image){
    if(image.dataset.loading)return;
    image.dataset.loading='true';
    originalInfo(image.dataset.id,image.dataset.path).then(function(info){return download(info,function(url){
      if(image.isConnected){image.src=url;image.dataset.objectUrl=url}else URL.revokeObjectURL(url)
    })}).catch(function(){if(image.isConnected)image.replaceWith(document.createTextNode(image.alt||'图片不可用'))});
  }
  function observeOriginalImages(){
    var observe=function(node,action){
      if(!node.querySelectorAll)return;
      if(node.matches?.('img[data-source-image]'))action(node);
      node.querySelectorAll('img[data-source-image]').forEach(action)
    };
    new MutationObserver(function(records){
      for(var record of records){
        record.addedNodes.forEach(function(node){observe(node,loadOriginalImage)});
        record.removedNodes.forEach(function(node){observe(node,function(image){if(image.dataset.objectUrl&&!image.isConnected)URL.revokeObjectURL(image.dataset.objectUrl)})});
      }
    }).observe(document.body,{childList:true,subtree:true});
  }
  function previewOriginal(id,path,opener,offset,quote){
    if($('originalPreview'))return;
    var dialog=document.createElement('dialog'),image=/\.(png|jpe?g|webp|gif)$/i.test(path),md=/\.(md|markdown)$/i.test(path);
    dialog.id='originalPreview';dialog.className='original-preview';dialog.setAttribute('aria-label','原始文件预览');
    dialog.innerHTML='<div class="row"><h2 class="grow">'+esc(path)+'</h2><button data-close>关闭</button></div><div class="row"><button data-download>下载原文件</button><button data-reference>引用 Markdown</button></div><textarea rows="2" readonly hidden aria-label="Markdown 引用"></textarea><div class="original-content"></div><div class="row original-pager"></div>';
    var content=dialog.querySelector('.original-content'),pager=dialog.querySelector('.original-pager'),current=0;
    document.body.appendChild(dialog);
    dialog.addEventListener('close',function(){dialog.remove();if(opener.isConnected)opener.focus()},{once:true});
    dialog.querySelector('[data-close]').onclick=function(){dialog.close()};
    var ref='wiki-source:'+id+'/'+path.split('/').map(function(part){return encodeURIComponent(part).replace(/[!'()*]/g,function(char){return '%'+char.charCodeAt(0).toString(16).toUpperCase()})}).join('/');
    dialog.querySelector('[data-reference]').onclick=function(){
      var box=dialog.querySelector('textarea');box.hidden=false;box.value=(image?'!':'')+'[原始素材]('+ref+')';box.select();
    };
    dialog.querySelector('[data-download]').onclick=function(){originalInfo(id,path).then(download).catch(err)};
    dialog.showModal();
    if(image){
      var node=document.createElement('img');node.alt=path;node.dataset.sourceImage='';node.dataset.id=id;node.dataset.path=path;content.append(node);return;
    }
    var request=0;
    function read(offset,page){
      var version=++request;
      call('source_original_text',{id:id,path:path,offset:offset,page:page}).then(function(result){
        if(version!==request||!dialog.isConnected)return;
        current=result.offset;
        if(quote&&result.text.includes(quote)){
          var at=result.text.indexOf(quote),pre=document.createElement('pre'),mark=document.createElement('mark');
          mark.textContent=quote;pre.append(result.text.slice(0,at),mark,result.text.slice(at+quote.length));content.replaceChildren(pre);mark.scrollIntoView({block:'center'});
        }
        else if(md)content.innerHTML='<div class="markdown">'+markdown(result.text,{id:id,path:path})+'</div>';
        else{var pre=document.createElement('pre');pre.textContent=result.text||'（没有可显示的文本）';content.replaceChildren(pre)}
        pager.innerHTML=(current?'<button data-prev>上一段</button>':'')+'<small>'+current+'–'+result.next+' / '+result.total+'</small>'+
          (result.hasMore?'<button data-next>下一段</button>':'')+(result.pages?'<label>PDF 页码<input type="number" min="1" max="'+result.pages+'" value="'+(page||1)+'"></label><button data-page>跳转</button>':'');
        if(current)pager.querySelector('[data-prev]').onclick=function(){read(Math.max(0,current-12000))};
        if(result.hasMore)pager.querySelector('[data-next]').onclick=function(){read(result.next)};
        if(result.pages)pager.querySelector('[data-page]').onclick=function(){read(0,Number(pager.querySelector('input').value))};
      }).catch(err)
    }
    read(offset||0)
  }
  function loadSourceParts(id,offset){return call('source_parts',{id:id,offset:offset||0,limit:25}).then(function(result){if(state.source!==id||!$('mixedParts'))return;var box=$('mixedParts');if(!offset)box.innerHTML='<h3>同组文件 · '+result.total+'</h3>';box.querySelector('[data-action="moreSourceParts"]')?.remove();box.insertAdjacentHTML('beforeend',result.parts.map(function(part){return '<div class="row"><span class="grow">'+esc(part.name)+(part.pages?' · '+part.pages+' 页':'')+'</span>'+(part.kind==='image'?'':button('sourcePage','定位原文','ghost',' data-offset="'+part.start+'"'))+(part.asset?button('sourceAsset','下载原文件','ghost',' data-id="'+esc(id)+'" data-name="'+esc(part.asset)+'"'):'')+'</div>'}).join('')+((offset||0)+result.parts.length<result.total?button('moreSourceParts','加载后续文件','ghost',' data-id="'+esc(id)+'" data-offset="'+((offset||0)+result.parts.length)+'"'):''))}).catch(err)}

  function renderBackupControls(){var host=$('settingsView');if(host.querySelector('#backupControls'))return;var box=document.createElement('div');box.id='backupControls';box.className='card';box.innerHTML='<h2>备份与迁移</h2>'+button('exportBackup','导出完整知识库','primary')+'<label>选择知识库备份（ZIP，最多 64 MiB）<input id="backupFile" type="file" accept=".zip"></label>'+button('previewBackup','上传并预览')+'<div id="backupPreview"></div><details><summary>恢复前的自动备份</summary><div id="rollbackList"></div></details>';host.appendChild(box);call('rollback_snapshots').then(function(items){var list=$('rollbackList');if(list)list.innerHTML=items.length?items.map(function(item){return '<p>'+button('restoreBackup','恢复 '+new Date(item.at).toLocaleString('zh-CN')+' · '+item.name.slice(0,8),'ghost',' data-name="'+esc(item.name)+'"')+' <small>'+Math.max(1,Math.ceil(item.size/1024))+' KiB</small></p>'}).join(''):'暂无自动快照。'}).catch(err)}
  async function previewBackup(){var file=($('backupFile').files||[])[0];if(!file)throw new Error('请选择备份文件');if(file.size>64*1024*1024)throw new Error('备份超过 64 MiB');if(ux.backupId)await call('cancel_transfer',{id:ux.backupId});var start=await call('backup_upload_start'),result;ux.backupId=start.id;try{for(var offset=0;offset<Math.max(file.size,1);offset+=36*1024){var bytes=new Uint8Array(await file.slice(offset,offset+36*1024).arrayBuffer());result=await call('backup_upload_chunk',{id:start.id,base64:btoa(Array.from(bytes,function(b){return String.fromCharCode(b)}).join('')),done:offset+36*1024>=file.size})}var box=$('backupPreview');box.innerHTML='<p>共 '+result.files+' 个文件；新增 '+result.added+'，相同 '+result.identical+'，冲突 '+result.conflictCount+'。</p><pre>'+esc(result.conflicts.slice(0,30).join('\n'))+'</pre>'+button('applyBackupMerge','仅导入不存在的内容','primary')+button('applyBackupOverwrite','覆盖同名内容','danger')}catch(error){await call('cancel_transfer',{id:start.id});ux.backupId='';throw error}}
  document.addEventListener('click',function(event){
    if(ux.restoring){event.preventDefault();event.stopImmediatePropagation();return}var target=event.target.closest('[data-action]'),tab=event.target.closest('[data-tab]');rememberForms();if(tab||target&&['openPage','openSource','openDraft','draftPage','openAnswer','newPage','newSource','newSkill','editPage','openSkill','restoreEditorDraft','taskDraft','taskAnswer','goTasks','goTrash'].includes(target.dataset.action))ux.nav++;
    if(!target)return;var action=target.dataset.action,id=target.dataset.id,key=target.dataset.key;
    if(action==='openSource'){ux.sourceOffsetText=0;ux.quote=target.dataset.quote||''}
    if(['cancelPage','cancelEdit','cancelSource','cancelSkill'].includes(action)){event.preventDefault();event.stopImmediatePropagation();var host=target.closest('[data-draft-key]'),draft=host&&host.dataset.draftKey;(host&&host.dataset.dirty==='true'||ux.importing?confirmAction(ux.importing?'取消导入并离开？':'结束编辑？','已保存的素材会保留；文字草稿稍后可从草稿栏恢复。','保留草稿并离开'):Promise.resolve(true)).then(function(ok){if(ok){if(action==='cancelPage')state.newPage=false;if(action==='cancelEdit')state.editing=false;if(action==='cancelSource'){if(ux.importing){ux.cancelImport=true;if(ux.uploadId)call('cancel_transfer',{id:ux.uploadId}).catch(err)}state.newSource=false;}if(action==='cancelSkill'){state.newSkill=false;state.skill=null}if(host){delete host.dataset.draftKey;delete host.dataset.dirty}render()}});return}
    var handlers={compileSource:async function(){var nav=ux.nav;if(ux.importing&&ux.importGroup?.sourceId===id)throw new Error('此组素材仍在上传，请等待或取消导入后再编译');var source=await call('get_source',{id:id});if(source?.staging&&!await confirmAction('仅编译已经上传的内容？','此组尚未完成导入。建议回到原导入页面继续或重试；若继续，此提案只会包含已经保存的正文与附件。','仅编译已上传内容'))return;await call('finalize_source',{id:id,autoCompile:true});startTask(await call('compile',{sourceId:id}),'compile',nav)},captureSession:async function(){var id=val('session'),nav=ux.nav;if(!id)throw new Error('请选择会话');var task=await call('capture_session_start',{sessionId:id});startTask(task,'capture',nav)},refreshSessions:function(){return loadCollection(true)},showCapture:function(){ux.sessionsLoadedAt=0;state.source=null;state.newSource=false;setTab('sources')},refreshCollection:function(){return loadCollection(true)},selectInboxPath:function(){var input=$('inboxPath');input.focus();input.select()},scanInbox:async function(){await call('scan_inbox');notify('已安排重新扫描，文件停止写入后会自动处理。');return loadCollection(false)},savePage:savePageEditor,saveSkill:saveSkillEditor,saveSchema:saveSchemaEditor,ask:askQuestion,
      restoreEditorDraft:function(){return resumeDraft(key)},discardEditorDraft:async function(){if(await confirmAction('放弃这份草稿？','已保存的页面不会改变，未保存的修改将移除。','放弃草稿')){forgetDraft(key);render()}},
      goTasks:function(){setTab('tasks');loadTasks()},taskDraft:function(){state.draft=id;state.draftSlug='';setTab('review')},taskAnswer:async function(){var at=target.dataset.at,nav=ux.nav,answer=await call('get_answer',{at:at});if(answer&&nav===ux.nav){answer.full=true;state.answer=at;state.answerDetail=answer;setTab('ask')}},
      cancelTask:function(){return call('cancel_task',{id:id}).then(loadTasks)},retryTask:function(){return call('retry_task',{id:id}).then(function(task){startTask(task,'retry')})},
      deleteTask:async function(){
        if(!await confirmAction('删除这条任务记录？','任务记录及其重试入口将移除，已保存的素材、提案和页面会保留。','删除记录'))return;
        var count=await call('delete_task',{id:id});notify(count?'任务记录已删除。':'任务记录已移除。');await loadTasks();
        if(state.tab==='tasks'&&document.activeElement===document.body)$('taskFilter').focus();
      },
      clearTaskHistory:async function(){
        if(!await confirmAction('清空已结束的任务记录？','完成、失败和取消后已清理的记录会移除，进行中的任务和已保存的内容会保留。','清空记录'))return;
        var count=await call('clear_task_history');ux.taskOffset=0;notify(count?'已清除 '+count+' 条任务记录。':'没有可清除的任务记录。');return loadTasks();
      },
      restoreTrash:async function(){var restored;try{restored=await call('restore_trash',{id:id})}catch(error){if(!String(error).includes('同名')||!await confirmAction('恢复为副本？','已有页面会保留，已删除的内容将使用新的页面标识恢复。','恢复为副本'))throw error;restored=await call('restore_trash',{id:id,asCopy:true})}notify('已恢复。',restored.slug?'openPage':'openSource',restored.slug?' data-slug="'+esc(restored.slug)+'"':' data-id="'+esc(restored.sourceId)+'"');refreshLists();renderTrash()},
      deletePage:async function(){var slug=state.page,impact=await call('delete_impact',{kind:'page',id:slug});if(await confirmAction('将页面移入回收站？',impact.pages.length?'以下页面仍有链接指向它：'+impact.pages.join('、'):'可随时在回收站恢复。','移入回收站')){await call('delete_page',{slug:slug});forgetDraft('page:'+slug);if(state.page===slug){state.page=null;state.editing=false;}notify('页面已移入回收站，可在回收站恢复。','goTrash');await refreshLists();if(state.tab==='wiki'&&!state.editing&&!state.newPage)renderPage()}},
      deleteSource:async function(){var impact=await call('delete_impact',{kind:'source',id:id});if(await confirmAction('将素材移入回收站？',impact.pages.length?'将影响以下页面的原始出处：'+impact.pages.join('、'):'原文件与附件会保留，可从回收站恢复。','移入回收站')){await call('delete_source',{id:id});if(state.source===id)state.source=null;notify('素材已移入回收站。','goTrash');await refreshLists();if(state.tab==='sources'&&!state.newSource)renderSource()}},
      goTrash:function(){setTab('trash')},
      purgeTrash:async function(){if(!await confirmAction('永久删除这条回收记录？','此操作不可从回收站撤销；未被其他内容引用的附件会清理，已有备份不受影响。','永久删除'))return;var result=await call('purge_trash',{id:id});notify('已永久删除 '+result.deleted+' 条记录，清理 '+result.assetsRemoved+' 个附件。'+(result.retainedAssets?'仍被引用的 '+result.retainedAssets+' 个附件已保留。':'')+(result.failedAssetCount?'有 '+result.failedAssetCount+' 个附件清理失败，请检查文件权限或占用。':''));return renderTrash()},
      clearTrash:async function(){if(!await confirmAction('清空整个回收站？','将永久删除所有回收记录，不能从回收站恢复；仍被其他内容引用的附件和已有备份会保留。','清空回收站'))return;var result=await call('clear_trash');ux.trashOffset=0;notify('已清空 '+result.deleted+' 条回收记录。'+(result.failedAssetCount?'有 '+result.failedAssetCount+' 个附件清理失败，请检查文件权限或占用。':''));return renderTrash()},
      deleteDraft:async function(){var selected=id;if(!await confirmAction('删除这条审阅记录？','已发布页面和原始素材会保留，未保存的审阅编辑会移除；不会因删除而自动重新编译素材。','删除记录'))return;await call('delete_draft',{id:selected});Object.keys(ux.drafts).filter(function(key){return key==='review:'+selected||key.indexOf('review:'+selected+':')===0}).forEach(forgetDraft);if(state.draft===selected){state.draft=null;state.draftSlug='';ux.nav++;renderReview()}ux.draftOffset=0;notify('审阅记录已删除，页面与素材保留。');return refreshLists()},
      approveDraft:function(){return reviewProposal('approve')},rejectDraft:function(){return reviewProposal('reject')},moreDraftDiff:function(){return loadDraftPage(state.draft,state.draftSlug,Number(target.dataset.offset))},compileSource:async function(){var nav=ux.nav;await call('finalize_source',{id:id});var task=await call('compile',{sourceId:id});startTask(task,'compile',nav)},saveAnswer:async function(){if(!state.answer)return;var nav=ux.nav,task=await call('archive_answer',{at:state.answer});startTask(task,'archive',nav)},
      saveDraftPage:async function(){var host=$('reviewEditor'),draft=state.draft,slug=state.draftSlug,snapshot=captureDraft(host,'review:'+draft+':'+slug),fields=snapshot.fields,merge=fields.merge==='true';if(merge&&!await confirmAction('允许本次合并人工编辑页？','发布前仍会校验页面版本；修改后的正文会保留人工编辑保护。','允许合并'))return;await call('edit_draft_page',{id:draft,slug:slug,selected:fields.include==='true',body:fields.draftBody,merge:merge});var changed=acknowledgeDraft(snapshot);notify(changed?'本页审阅已保存，后续输入仍保留在草稿中。':'本页审阅已保存，批准提案后才会发布。');if(state.draft===draft&&state.draftSlug===slug&&state.tab==='review'&&!changed)renderReview()},
      startImport:function(){return importFiles(selectedMaterials())},moreSourceParts:function(){return loadSourceParts(id,Number(target.dataset.offset))},openDirectory:function(){return loadOriginalDirectory(id,target.dataset.path,Number(target.dataset.offset||0))},openOriginal:function(){return previewOriginal(id,target.dataset.path,target,Number(target.dataset.offset||0),target.dataset.quote||'')},
      cancelImport:async function(){ux.cancelImport=true;if(ux.importTask)await call('cancel_task',{id:ux.importTask});if(ux.uploadId)await call('cancel_transfer',{id:ux.uploadId});notify('已取消剩余导入。已成功保存的素材会保留。')},retryImports:runImport,
      moreSourceAssets:async function(){var offset=Number(target.dataset.offset),result=await call('source_assets',{id:id,offset:offset,limit:6});for(var name of result.names){var info=await call('download_source_asset',{id:id,name:name}),box=document.createElement('div');box.className='source-image';box.innerHTML=button('sourceAsset','下载原图','',' data-id="'+esc(id)+'" data-name="'+esc(name)+'"');$('sourceAssets').insertBefore(box,target);await download(info,function(url){var image=document.createElement('img');image.src=url;image.className='img-preview';box.prepend(image)})}if(offset+result.names.length>=result.total)target.remove();else target.dataset.offset=offset+result.names.length},sourceAsset:function(){return call('download_source_asset',{id:id,name:target.dataset.name}).then(function(info){return download(info)})},sourceTextPrev:function(){readSource(Math.max(0,ux.sourceOffsetText-12000))},sourceTextNext:function(){readSource(Number(target.dataset.offset))},sourcePage:function(){readSource(Number(target.dataset.offset))},sourcePageNumber:function(){readSource(0,'',Number($('pdfPageNumber').value))},
      pageNext:function(){var kind=target.dataset.kind;if(kind==='pages')ux.pageOffset+=25;if(kind==='sources')ux.sourceOffset+=25;if(kind==='answers')ux.answerOffset+=25;if(kind==='drafts')ux.draftOffset+=10;if(kind==='tasks'){ux.taskOffset+=25;return loadTasks()}if(kind==='trash'){ux.trashOffset+=25;return renderTrash()}return refreshLists()},pagePrev:function(){var kind=target.dataset.kind;if(kind==='pages')ux.pageOffset=Math.max(0,ux.pageOffset-25);if(kind==='sources')ux.sourceOffset=Math.max(0,ux.sourceOffset-25);if(kind==='answers')ux.answerOffset=Math.max(0,ux.answerOffset-25);if(kind==='drafts')ux.draftOffset=Math.max(0,ux.draftOffset-10);if(kind==='tasks'){ux.taskOffset=Math.max(0,ux.taskOffset-25);return loadTasks()}if(kind==='trash'){ux.trashOffset=Math.max(0,ux.trashOffset-25);return renderTrash()}return refreshLists()},
      exportBackup:async function(){await flushEditorDrafts();return call('export_backup').then(function(info){return download(info)})},previewBackup:previewBackup,
      applyBackupMerge:async function(){var backupId=ux.backupId,result=await restoreWorkspace(function(){return call('apply_backup',{id:backupId,overwrite:false})});notify('备份导入完成：写入 '+result.imported+'，保留现有 '+result.skipped+'。')},
      applyBackupOverwrite:async function(){if(await confirmAction('覆盖备份中的同名内容？','恢复前会保留自动快照；模型密钥不会改变。','覆盖并导入')){var backupId=ux.backupId,result=await restoreWorkspace(function(){return call('apply_backup',{id:backupId,overwrite:true})});notify('备份恢复完成，写入 '+result.imported+' 个文件。')}},
      restoreBackup:async function(){var name=target.dataset.name,preview=await call('preview_rollback',{name:name});if(await confirmAction('完整恢复自动快照？','将移除快照后新增的 '+preview.removedCount+' 个知识文件，并覆盖 '+preview.conflictCount+' 个冲突文件；当前内容会先生成新的自动快照，可撤销此次恢复。','恢复快照')){await restoreWorkspace(function(){return call('restore_backup',{name:name})});notify('完整快照已恢复。')}}
    };
    if(handlers[action]){event.preventDefault();event.stopImmediatePropagation();var pendingKey=action+':'+(key||id||target.dataset.slug||target.dataset.name||(action==='saveSkill'?(state.newSkill?'new':state.skill):state.page)||'')+':'+(target.dataset.offset||target.dataset.kind||target.dataset.at||''),wasDisabled=target.disabled;if(ux.pending[pendingKey])return;ux.pending[pendingKey]=true;target.disabled=true;target.setAttribute('aria-busy','true');Promise.resolve().then(handlers[action]).catch(err).finally(function(){delete ux.pending[pendingKey];if(target.isConnected){target.disabled=wasDisabled;target.removeAttribute('aria-busy')}})}
  },true);
  document.addEventListener('input',function(event){if(event.target.id==='captureQuery'){var select=field('session');if(select){select.innerHTML=captureOptions(event.target.value);showCaptureSelection()}}});document.addEventListener('change',function(event){if(event.target.dataset.field==='session')showCaptureSelection()});
  var searchTimer;function searchChanged(){ux.listRequest++;clearTimeout(searchTimer);searchTimer=setTimeout(function(){ux.query=$('pageSearch').value;ux.kind=$('pageKind').value;ux.tag=$('pageTag').value;ux.pageOffset=0;refreshLists()},200)}
  $('pageSearch').addEventListener('input',searchChanged);$('pageKind').addEventListener('change',searchChanged);$('pageTag').addEventListener('input',searchChanged);
  $('taskFilter').addEventListener('change',function(){ux.taskOffset=0;loadTasks()});
  $('answerSearch').addEventListener('input',function(){clearTimeout(searchTimer);searchTimer=setTimeout(function(){ux.answerQuery=$('answerSearch').value;ux.answerOffset=0;refreshLists()},200)});
  setInterval(function(){loadTasks();if(state.tab==='trash')renderTrash();if(collectionActive())loadCollection(false)},4000);
  document.addEventListener('keydown',function(event){if(ux.restoring){event.preventDefault();event.stopImmediatePropagation()}},true);
  addEventListener('beforeunload',function(){if(!ux.restoring)rememberForms();ux.urls.forEach(function(url){URL.revokeObjectURL(url)})});
  function initializeUx(){observeOriginalImages();restoreHost($('askPanel'));call('editor_drafts').then(function(drafts){drafts.forEach(function(draft){if(!ux.drafts[draft.key]&&!ux.forgotten[draft.key])ux.drafts[draft.key]=draft});renderDraftShelf()}).catch(err);loadTasks();setTab('wiki');refreshStatus().then(refreshLists)}
`;
