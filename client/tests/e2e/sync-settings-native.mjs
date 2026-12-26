import {syncCase,assert,until} from "./sync-native-fixture.mjs";
import { assertSettingsHeaderGeometry, assertSettingsPaneEdges, assertSettingRowAlignment, assertSettingsUiRules, assertSettingsFormRows } from './settings-frame-native.mjs';

// The identity Account forms and Access list have nested grid lanes. Assert
// the approved content-column edges, then measure the actual inner columns.
async function identityPaneEdges(session, page, width) {
  const headerGeometry = await assertSettingsHeaderGeometry(session);
  const account = page === 'account';
  const ready = account ? '#account-confirm-password' : '[data-everybody-row]';
  const geometry = await session.read(['[data-settings-content]', '[data-settings-page]', ready], `(()=>{
    const pane=document.querySelector('[data-settings-content]'),page=pane.querySelector('[data-settings-page]');
    const box=el=>el.getBoundingClientRect().toJSON();
    const content=el=>{const r=box(el),s=getComputedStyle(el);return {left:r.left+el.clientLeft+parseFloat(s.paddingLeft),right:r.left+el.clientLeft+el.clientWidth-parseFloat(s.paddingRight)};};
    const row=id=>document.querySelector(id).closest('.setting-row');
    const bands=${account ? "[...page.querySelectorAll('.setting-row-short'),row('#account-current-password').parentElement,row('#account-new-password').parentElement]" : "[...page.querySelectorAll('.access-row')]"};
    const controlRows=${account ? "['#account-current-password','#account-new-password','#account-confirm-password'].map(id=>({field:box(row(id)),band:box(row(id).parentElement)}))" : "bands.map(band=>({field:box(band.querySelector('.setting-row')),band:content(band),action:box(band.children[1])}))"};
    return {pane:content(pane),page:content(page),bands:bands.map(box),controlRows};
  })()`);
  const near = (a,b) => Math.abs(a-b) <= .5;
  const spans = (inside,outside) => near(inside.left,outside.left) && near(inside.right,outside.right);
  const column = { left: geometry.pane.left, right: Math.min(geometry.pane.right, geometry.pane.left + 672) };
  assert(spans(geometry.page,column) && geometry.bands.length === (account ? 4 : 2) && geometry.bands.every(band=>spans(band,column)), `${page}: identity row bands no longer span the approved settings column: ${JSON.stringify(geometry)}`);
  if (account) {
    const [current,next,confirm] = geometry.controlRows;
    const ends = width === 360
      ? spans(current.field,current.band) && spans(next.field,next.band) && spans(confirm.field,confirm.band) && confirm.field.top >= next.field.bottom
      : near(current.field.left,current.band.left) && near(current.field.width,next.field.width) && near(next.field.left,next.band.left) && near(confirm.field.right,confirm.band.right) && next.field.right < confirm.field.left && near(next.field.top,confirm.field.top) && near(next.field.width,confirm.field.width);
    assert(ends, `Account password fields do not align or reflow in their grid: ${JSON.stringify(geometry)}`);
  } else {
    assert(geometry.controlRows.every(({field,action,band})=>near(field.left,band.left) && near(action.right,band.right) && field.right < action.left), `Access fields escape their content lane or overlap the action lane: ${JSON.stringify(geometry)}`);
  }
  return { ...geometry, rows: geometry.bands, headerGeometry };
}
await syncCase("sync-settings-native",async f=>{
  const s=f.session;
  f.remote.put("Welcome.md","remote welcome\n");f.remote.put("Restore.md","restore base\n");f.remote.put("Delete.md","delete base\n");
  await f.signIn();
  // Hold the app's config acknowledgement: document.complete is earlier than
  // LoadingIndicator mounting the sidebar. Release only once open() reaches
  // its first navigation wait/action, not after an arbitrary delay.
  const held=Promise.withResolvers(),entered=Promise.withResolvers();
  const home=f.url('/'),configUrl=f.url('/_/api/config?vault=globnotes');
  const {frameTree:{frame:outgoing}}=await s.send('Page.getFrameTree');
  const requests=new Map(),configPauses=new Map();
  let incoming;
  function matchHeldConfig() {
    if(!incoming)return;
    for(const [networkId,pause] of configPauses) {
      const request=requests.get(networkId);
      if(pause.frameId===incoming.id&&request?.frameId===incoming.id&&request.loaderId===incoming.loaderId) {
        held.resolve(pause.requestId);
        return;
      }
    }
  }
  const stop=s.page.onEvent(({method,params})=>{
    if(params?.request?.url!==configUrl||params.request.method!=='GET')return;
    // The old document can issue an identical config request after sign-in.
    // Join the response pause to its wire and loader, not its arrival order.
    if(method==='Network.requestWillBeSent')requests.set(params.requestId,params);
    else if(method==='Fetch.requestPaused'&&params.networkId)configPauses.set(params.networkId,params);
    else return;
    matchHeldConfig();
  });
  const poll=s.poll,click=s.click;
  try {
    await s.send('Fetch.enable',{patterns:[{urlPattern:configUrl,requestStage:'Response'}]});
    await s.goto(home);
    const {frameTree:{frame}}=await s.send('Page.getFrameTree');
    assert(frame.id===outgoing.id&&frame.loaderId&&frame.loaderId!==outgoing.loaderId&&frame.url===home,'Config hold did not reach the new home document');
    incoming=frame;
    matchHeldConfig();
    const requestId=await held.promise;
    assert(!await s.evaluate("!!document.querySelector('[title=\"Open sidebar\"], [aria-label=Settings]')"),'Sidebar rendered before held configuration');
    s.poll=expression=>{entered.resolve({kind:'owner-wait',expression});return poll(expression);};
    s.click=selector=>{entered.resolve({kind:'action',selector});return click(selector);};
    // An initial evaluation can fail before poll/click reports entry.
    const opening=f.open();opening.catch(entered.reject);
    const first=await entered.promise;
    const before=await s.evaluate("({sidebar:!!document.querySelector('aside'),settings:!!document.querySelector('[aria-label=Settings]')})");
    assert(!before.sidebar&&!before.settings,'Render boundary was not held through navigation admission');
    const boundary={label:'held-sidebar-render',first,before,settingsOpened:false};f.results.push(boundary);
    await s.send('Fetch.continueRequest',{requestId});await s.send('Fetch.disable');
    await opening;
    boundary.settingsOpened=true;
  } finally {s.poll=poll;s.click=click;stop();await s.send('Fetch.disable');}
  await f.capture("empty");
  // Someone changes access while Sync is on screen: the page reads its
  // settings again in the new session and still offers Add.
  {
    const requests=[],stopReads=s.page.onEvent(({method,params})=>{
      if(method==='Network.requestWillBeSent'&&params.request.method==='GET'){
        const name=new URL(params.request.url).pathname.split('/_/api/')[1];
        if(['config','drivers'].includes(name))requests.push({name,id:params.requestId,finished:false});
      }
      if(method==='Network.loadingFinished')for(const request of requests)if(request.id===params.requestId)request.finished=true;
    });
    const offersAdd="[...document.querySelectorAll('[data-sync-settings] button')].some(button=>button.textContent.trim()==='Add')";
    // Only a finished Sync read behind this change's own config read counts.
    async function changeAccess(everybody,label){
      const {grants,revision,signature}=await f.api("access"),from=requests.length;
      await f.api("access","PUT",{everybody,grants,revision,signature,updateId:crypto.randomUUID()});
      await until(()=>{
        const config=requests.findIndex((request,index)=>index>=from&&request.name==='config');
        return config>=0&&requests.slice(config).some(request=>request.name==='drivers'&&request.finished);
      },label);
      await s.poll(offersAdd);
    }
    try {
      await s.poll(offersAdd);
      const {everybody}=await f.api("access");
      await changeAccess(everybody==='view'?'none':'view',"Sync settings read again after an access change");
      await changeAccess(everybody,"Sync settings read again after access was restored");
      f.results.push({label:'add-after-access-change',requests});
    } finally {stopReads();}
  }
  // This case is selected by CI. Observe both shared lanes at the real pages,
  // including the narrow width that previously wrapped the policy control.
  for(const width of [1280,1600,360]){
    await s.send('Emulation.setDeviceMetricsOverride',{width,height:1400,deviceScaleFactor:1,mobile:false});
    for(const page of ['account','access','editor','plugins','keybindings','branding']){
      await s.click(`[data-settings-nav-id="core:${page}"]`);
      await s.poll(`document.querySelector('[data-settings-content]')?.dataset.settingsCurrentPage==='core:${page}'`);
      if(page==='account')await s.poll("!!document.querySelector('#account-confirm-password')");
      if(page==='access')await s.poll("!!document.querySelector('[data-everybody-row]')");
      if(page==='plugins')await s.poll("!!document.querySelector('.plugin-row-heading')");
      await s.evaluate('document.fonts.ready.then(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))');
      const edges=page==='account'||page==='access'?await identityPaneEdges(s,page,width):await assertSettingsPaneEdges(s);assert(edges.rows.length>0,`${page}: no rows observed`);await assertSettingRowAlignment(s);await assertSettingsUiRules(s);
      const formRows=page==='branding'?await assertSettingsFormRows(s):undefined;
      if(page==='branding')assert(formRows?.length===4&&formRows.every(row=>row.stacked===(width===360)),'Expected all four Branding form rows, paired on desktop and reflowed at 360px');
      f.results.push({page,...edges,formRows});
    }
    await f.open();await s.button('Add','[data-sync-settings]');await s.poll("!!document.querySelector('#sync-label')");
    const edges=await assertSettingsPaneEdges(s);assert(edges.rows.length===2,'Sync add must use shared fields');await assertSettingRowAlignment(s);await assertSettingsUiRules(s);
    const icons=await s.read('[data-settings-select]',"[...document.querySelectorAll('[data-settings-select]')].map(el=>{const c=el.querySelector('select').getBoundingClientRect(),i=el.querySelector('[data-select-icon] svg').getBoundingClientRect();return {top:i.top-c.top,bottom:c.bottom-i.bottom,right:c.right-i.right,fontSize:getComputedStyle(el.querySelector('select')).fontSize};})");
    assert(icons.length===1&&icons.every(i=>Math.max(i.top,i.bottom,i.right)-Math.min(i.top,i.bottom,i.right)<=1&&i.fontSize==='14px'),'Expected the sync-plugin select icon with consistent gaps/font');
    const formRows=await assertSettingsFormRows(s);
    assert(formRows.length===2&&formRows.every(row=>row.stacked===(width===360)),'Expected both sync-add rows, paired on desktop and reflowed at 360px');
    await f.fill('#sync-label','Home');await s.poll("!!document.querySelector('form[aria-label=\"Add sync instance\"] button[type=submit]')");
    const actions=await s.read('[data-sync-settings] form',"[...document.querySelectorAll('[data-sync-settings] form [data-settings-actions-end] button')].map(el=>({label:el.textContent.trim(),box:el.getBoundingClientRect().toJSON()}))");
    assert(actions.length===2&&actions[0].label==='Cancel'&&actions[1].label==='Add instance'&&Math.abs(actions[0].box.top+actions[0].box.bottom-actions[1].box.top-actions[1].box.bottom)<1,'Add and Cancel do not share one action row');await assertSettingsUiRules(s);
    await s.click('#sync-label');await s.key('a',{modifiers:2,code:'KeyA',windowsVirtualKeyCode:65});await s.key('Backspace',{windowsVirtualKeyCode:8});
    f.results.push({page:'sync-add',...edges,icons,formRows,actions});await s.button('Cancel','[data-sync-settings]');
  }
  await s.send('Emulation.setDeviceMetricsOverride',{width:1280,height:1400,deviceScaleFactor:1,mobile:false});
  await f.add("wrong-token");await s.poll("document.querySelector('.driver-instance__state')?.textContent==='Locked'");
  assert(await f.absent("Welcome.md"),"Wrong key imported a file");await f.capture("locked");
  await f.fill("#driver-key-home-token",f.token);await f.capture("key-entry");await s.button("Save key",".driver-instance");await f.active();
  await s.poll("document.querySelector('#driver-key-home-token')?.value===''");
  assert(await Deno.readTextFile(`${f.vault}/Welcome.md`)==="remote welcome\n","Active state preceded import outcome");
   assert(await s.read('.driver-instance', "document.querySelector('.driver-instance').textContent.includes('This storage cannot check versions while writing; a change made there at the same moment can be overwritten.')"),"Static emulation disclosure missing");
  await f.geometry("desktop");await f.capture("active");
  for(const width of [1280,1600,360]){
    await s.send('Emulation.setDeviceMetricsOverride',{width,height:1800,deviceScaleFactor:1,mobile:false});
    const edges=await assertSettingsPaneEdges(s);assert(edges.rows.length>2,'Connection fields were not observed');await assertSettingRowAlignment(s);await assertSettingsUiRules(s);const formRows=await assertSettingsFormRows(s);assert(formRows.length===7&&formRows.every(row=>row.stacked===(width===360)),'Expected the label, five driver fields and one secret row, paired on desktop and reflowed at 360px');f.results.push({page:'sync-connection',...edges,formRows});
  }
  await s.send('Emulation.setDeviceMetricsOverride',{width:1280,height:1400,deviceScaleFactor:1,mobile:false});
  // Native Tab visits every rendered action, including fields/actions below the fold.
  await s.click('[aria-label="Close settings"]');await f.open();
  const expected=await s.evaluate("[...document.querySelectorAll('[role=dialog] button,[role=dialog] input,[role=dialog] select,[role=dialog] textarea')].filter(el=>el.tabIndex>=0&&!el.disabled&&el.getBoundingClientRect().width).map((el,index)=>{el.setAttribute('data-sync-focus',String(index));return String(index);})");
  const visited=new Set();for(let i=0;i<expected.length+2;i++){visited.add(await s.evaluate("document.activeElement?.getAttribute('data-sync-focus')"));await s.key("Tab",{windowsVirtualKeyCode:9});}
  assert(expected.every(id=>visited.has(id)),"Keyboard did not reach every Settings action");
  await s.send("Emulation.setDeviceMetricsOverride",{width:480,height:1600,deviceScaleFactor:1,mobile:false});await f.geometry("narrow");await f.capture("narrow");
  await s.send("Emulation.setDeviceMetricsOverride",{width:1280,height:1400,deviceScaleFactor:1,mobile:false});await s.send("Emulation.setEmulatedMedia",{features:[{name:"prefers-color-scheme",value:"dark"}]});await s.poll("document.body.classList.contains('dark')");await f.geometry("dark");await f.capture("dark");
  // A newer key/draft cannot be discarded by closing Settings or choosing a page.
  await f.fill("#driver-home-prefix","retained-draft");await s.button("Plugins","[role=dialog] nav");await s.button("Keep editing","[data-modal-top=true]");
  assert(await s.evaluate("document.querySelector('#driver-home-prefix')?.value==='retained-draft'"),"Departure cancelled but lost Sync draft");await s.button("Discard edits",".driver-instance");await s.button("Discard edits","[data-modal-top=true]");
  // Unknown metadata response after real effects: review reads, never replays.
  let paused;const release=s.page.onEvent(event=>{if(event.method==="Fetch.requestPaused")paused=event.params.requestId;});
  try{
    await s.send("Fetch.enable",{patterns:[{urlPattern:"*/_/api/drivers/home?vault=globnotes",requestStage:"Response"}]});
    await f.fill("#driver-home-forbiddenCharacters","?");await s.button("Save settings",".driver-instance");await until(()=>!!paused,"settings response after actual commit");
    const before=f.writes.length;await s.send("Fetch.failRequest",{requestId:paused,errorReason:"Failed"});await s.send("Fetch.disable");
     await s.poll("document.querySelector('[data-sync-settings]')?.textContent.includes('outcome is unknown')");await s.button("Review current state","[data-sync-settings]");
    assert(f.writes.length===before,"Read-back replayed an unknown metadata request");
    await s.button("Discard edits",".driver-instance");await s.button("Discard edits","[data-modal-top=true]");
  }finally{release();await s.send("Fetch.disable");}
  await s.click('.driver-instance__header [role="switch"]');await s.poll("document.querySelector('.driver-instance__state')?.textContent==='Off'");
  for(const path of ["Restore","Delete"]){const note=await f.api(`notes/${path}`);await f.api(`notes/${path}?base_version=${note.version}`,"DELETE");f.remote.put(`${path}.md`,`${path} edited remotely\n`);}
  await s.click('.driver-instance__header [role="switch"]');await f.active();await s.poll("document.querySelector('[aria-label=\"Deleted here\"]')?.textContent.includes('2 files deleted here')");await f.capture("attention");
   // Check effects only after the specific choice has returned its receipt.
   await f.driverAction("decisions","Delete on Home",'[aria-label="Deleted here"] li:has([title="Delete.md"])');
   assert(!f.remote.objects.has("Delete.md"),"Delete did not remove the remote file");
   await f.driverAction("decisions","Restore here",'[aria-label="Deleted here"] li:has([title="Restore.md"])');
   assert(await Deno.readTextFile(`${f.vault}/Restore.md`)==="Restore edited remotely\n","Restore did not use remote bytes");
   f.remote.clear();await f.sync();await s.poll("!!document.querySelector('[aria-label=\"Remote looks empty\"]')");
   await f.driverAction("decisions","Upload them again",".driver-instance");
   assert(f.remote.text("Welcome.md")==="remote welcome\n"&&f.remote.text("Restore.md")==="Restore edited remotely\n","Remote-empty upload did not restore both files");
   f.remote.clear();await f.sync();await s.poll("!!document.querySelector('[aria-label=\"Remote looks empty\"]')");
   await f.driverAction("decisions","Delete these 2 files here too",".driver-instance");
   assert(await f.absent("Welcome.md")&&await f.absent("Restore.md"),"Remote-empty deletion left local files");
   await f.api("notes","POST",{path:"Survivor",content:"keep on both sides\n"});
   await f.waitForExport("Survivor.md","keep on both sides\n");
  await s.button("Remove",".driver-instance");await s.poll("document.querySelector('[data-modal-top=true]')?.textContent.includes('Files in this vault and on Home stay as they are.')");await s.button("Remove","[data-modal-top=true]");
   await s.poll("document.querySelector('[data-sync-settings]')?.textContent.includes('No sync set up.')");assert(await Deno.readTextFile(`${f.vault}/Survivor.md`)==="keep on both sides\n"&&f.remote.text("Survivor.md")==="keep on both sides\n","Removal deleted user files");
  assert((await f.api("drivers")).instances.length===0,"Removed instance remains readable");const keyBytes=await Deno.readFile(`${f.state}/driver-secrets.sqlite`);assert(!new TextDecoder().decode(keyBytes).includes(f.token),"Removal left secret bytes in SQLite");
  f.results.push({nativeAdd:true,wrongKeyLocked:true,plainHttpKey:true,keyboardActions:expected.length,departureRetained:true,unknownReadNoReplay:true,heldRestoreDelete:true,remoteEmptyBothChoices:true,removalPreservesFiles:true,keySecurelyRemoved:true});
});
