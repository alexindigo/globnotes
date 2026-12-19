// Real Admin creation, recipient password choice, level consequences and server pin.
import {runIdentityCase,captureIdentityFrame} from './identity-fixture.mjs';
import {assert} from './test-outcomes.mjs';
import {done,pending,waitUntil} from '../../../tests/helpers/wait.ts';
import {signInNative} from './settings-access-native.mjs';
await runIdentityCase('identity-access-native', Deno.args, async ({frames,outcomes,fixture})=>{
const peers=[{login:'sam',password:'sam-password',level:'edit'},{login:'lee',password:'lee-password',level:'none'}];
const frame=async(f,label,settings)=>frames.push(await captureIdentityFrame(f,label,settings));
async function ready(f){await f.settings('core:access');await f.session.poll("!!document.querySelector('.access-list [data-everybody-row]')");}
async function signInAs(f,login,password,options){await signInNative(f.session,{baseUrl:f.url('')},{login,password},options);}
  await fixture('ordinary',{login:'alex',password:'alex-password',everybody:'view',peers},async f=>{
  await ready(f);await frame(f,'11-access-list');
  await f.session.button('Add existing account');await f.session.poll("!!document.querySelector('#access-login')");await f.fill('#access-login','morgan');await f.select('#access-add-level','edit');await frame(f,'12-add-existing');await f.session.button('Cancel','[data-modal-top=true]');
  await f.session.button('Create and add account');await f.session.poll("!!document.querySelector('#access-temporary-password')");await f.fill('#access-login','jordan');await f.fill('#access-temporary-password','temporary-password');await f.select('#access-add-level','edit');await frame(f,'13-create-and-add');
  await f.session.button('Create and add','[data-modal-top=true]');await f.session.poll("!document.querySelector('#access-login') && document.querySelector('.access-list')?.textContent.includes('jordan') && document.body.textContent.includes('Account created and added')");await frame(f,'14-created-account');
  const view=(await f.api('access')).body,jordan=view.named.find(row=>row.login==='jordan'),alex=view.named.find(row=>row.login==='alex');
  assert(jordan?.level==='edit'&&alex?.level==='admin','Creation publishes account and grant');
  // Logout leaves this document owned by Alex; reload as a guest before
  // submitting the recipient's temporary password in a fresh document.
  await f.settings();await f.session.button('Log out','[data-settings-content]');await f.session.poll("!!document.querySelector('#identity-login-name')");
  const signedOutDocument=await f.session.evaluate('performance.timeOrigin');
  await f.session.send('Page.reload');
  await f.session.poll(`performance.timeOrigin!==${signedOutDocument} && !!document.querySelector('#identity-login-name')`);
  await signInAs(f,'jordan','temporary-password');await f.session.poll("!!document.querySelector('#required-new-password')");const restricted=await f.readToken('jordan');
  assert((await f.api('notes/Seed','GET',undefined,restricted)).status===403,'Recipient cannot read before choosing a password');
  await frame(f,'17-temporary-password');await f.fill('#required-new-password','jordan-private');await f.fill('#required-confirm-password','jordan-private');await f.session.button('Change password','main');await f.session.poll("!!document.querySelector('#identity-login-name')");
  assert((await f.api('auth-check','GET',undefined,restricted)).status===401,'Completion revokes restricted JWT');
  await f.fill('#identity-login-name','jordan');await f.fill('#identity-login-password','jordan-private');await f.session.button('Continue');await f.session.poll("!document.querySelector('#identity-login-name')");await f.readToken('jordan');await f.session.goto(f.url('/Seed'));await f.session.poll("!!document.querySelector('.toast-viewer')");
  await f.edit('# Seed\n\nRecipient saved over native input.');await f.session.button('Save','.content-column');
  await waitUntil(async()=>{const bytes=await Deno.readTextFile(`${f.vault}/Seed.md`);return bytes==='# Seed\n\nRecipient saved over native input.'?done():pending({saved:false});},{label:'recipient native disk consumer'});await f.session.poll("!document.querySelector('.content-column .animate-spin')");
  outcomes.push({name:'native-create-recipient-password-and-note-bytes',passed:true});
    await signInAs(f,'alex','alex-password',{expectReload:true});
   assert(await f.session.evaluate("document.querySelector('[data-app-shell]')?.inert && performance.getEntriesByType('navigation')[0]?.type !== 'reload'"),'Replacement account did not retire the old document before Reload');
   await f.session.button('Reload','[data-sticky-toast]');
   await f.session.poll("performance.getEntriesByType('navigation')[0]?.type === 'reload' && !document.querySelector('[data-sticky-toast]')");
   await f.readToken('alex');await f.session.goto(f.url('/Seed'));await f.session.poll("!!document.querySelector('.toast-viewer')");await f.edit('Admin retained dirty note.');await ready(f);
   await f.select(`#access-${alex.id}`,'view');await f.session.button('Save access');await f.session.poll("document.querySelector('[data-modal-top=true]')?.textContent.includes('Save Changes')");await f.session.button('Cancel','[data-modal-top=true]');
   assert(await f.session.evaluate("location.pathname==='/Seed' && document.querySelector('.cm-content')?.textContent.includes('Admin retained dirty note.')")&&(await f.api('access')).body.grants[alex.id]==='admin','Self-demotion departure Cancel retains original note, route and Admin');
   await f.session.button('Save access');await f.session.poll("document.querySelector('[data-modal-top=true]')?.textContent.includes('Save Changes')");await f.session.button('Save','[data-modal-top=true]');await f.session.poll("document.querySelector('[data-modal-top=true] h2')?.textContent==='Remove your Admin access?'");
   assert(await Deno.readTextFile(`${f.vault}/Seed.md`)==='Admin retained dirty note.','Self-demotion Save settles actual note bytes before confirmation');
  await frame(f,'15-self-demotion');await f.session.button('Cancel','[data-modal-top=true]');assert((await f.api('access')).body.grants[alex.id]==='admin','Cancel leaves Admin unchanged');
    await f.select(`#access-${alex.id}`,'admin');await f.edit('Explicitly discard this later Admin edit.');await ready(f);await f.select(`#access-${alex.id}`,'view');await f.session.button('Save access');await f.session.poll("document.querySelector('[data-modal-top=true]')?.textContent.includes('Save Changes')");await f.session.button('Discard','[data-modal-top=true]');await f.session.poll("document.querySelector('[data-modal-top=true] h2')?.textContent==='Remove your Admin access?'");await f.commitAccess(()=>f.session.button('Change my access to View','[data-modal-top=true]'));
   assert(await Deno.readTextFile(`${f.vault}/Seed.md`)==='Admin retained dirty note.','Explicit self-demotion Discard keeps last saved bytes');
  await f.session.poll("!document.querySelector('[data-settings-nav-id=\"core:access\"]')");const before=await Deno.readTextFile(`${f.vault}/Seed.md`);
  assert((await f.api('notes/Seed')).status===200&&(await f.api('access')).status===403,'Self-demoted View reads but cannot administer');
  assert((await f.api('notes/Seed','PATCH',{baseContent:before,newContent:'forbidden'})).status===403&&await Deno.readTextFile(`${f.vault}/Seed.md`)===before,'View direct write leaves bytes unchanged');outcomes.push({name:'native-self-demotion-cancel-and-accepted-view',passed:true});

  });
  await fixture('server-set',{login:'alex',password:'alex-password',everybody:'view',peers:[...peers,{login:'morgan',password:'morgan-password',level:'none'}],env:{GLOBNOTES_GLOBNOTES_ADMIN:'alex'}},async pinned=>{
   const initial=(await pinned.api('access')).body,morgan=initial.named.find(row=>row.login==='morgan'),lee=initial.named.find(row=>row.login==='lee'),grants={...initial.grants};delete grants[morgan.id];delete grants[lee.id];
   assert((await pinned.api('access','PUT',{everybody:'view',grants,revision:initial.revision,signature:initial.signature,updateId:crypto.randomUUID()})).status===200,'Prepare existing unlisted account without changing credentials');
  await ready(pinned);await pinned.session.poll("document.querySelector('.access-list')?.textContent.includes('Set by server')");await frame(pinned,'16-server-set-admin');
  const applied=await pinned.session.evaluate("(()=>{const row=[...document.querySelectorAll('[data-account-row]')].find(row=>row.textContent.includes('alex'));return {value:row.textContent,editable:!!row.querySelector('select,button')};})()");assert(applied.value.includes('Admin, Set by server')&&!applied.editable,'Server-applied Admin is static, not a fake control');
  await pinned.session.button('Add existing account');await pinned.session.poll("!!document.querySelector('#access-login')");await pinned.fill('#access-login','morgan');await pinned.select('#access-add-level','edit');await pinned.session.button('Add account','[data-modal-top=true]');await pinned.session.poll("!document.querySelector('#access-login') && document.querySelector('.access-list')?.textContent.includes('morgan')");
  assert((await pinned.api('access')).body.grants[morgan.id]==='edit','Native add-existing applies selected grant');const existing=await pinned.api('token','POST',{username:'morgan',password:'morgan-password'},null);assert(existing.status===200,'Adding existing leaves its password unchanged');
   const latest=(await pinned.api('access')).body;assert((await pinned.api('access','PUT',{everybody:'edit',grants:{...latest.grants,[lee.id]:'none'},revision:latest.revision,signature:latest.signature,updateId:crypto.randomUUID()})).status===200,'Set guest Edit for explicit-None precedence proof');
   const denied=await pinned.api('token','POST',{username:'lee',password:'lee-password'},null);assert(denied.status===200&&(await pinned.api('notes/Seed','GET',undefined,denied.body.access_token)).status===404&&(await pinned.api('account','GET',undefined,denied.body.access_token)).status===200,'Explicit None overrides guest Edit while Account stays reachable');
  await pinned.session.poll(`document.querySelector('#access-everybody')?.value === JSON.stringify('edit') && document.querySelector('#access-${lee.id}')?.value === JSON.stringify('none') && !document.querySelector('#access-everybody').disabled`);
  await frame(pinned,'access-narrow',{width:360,height:640});
  await pinned.session.evaluate("localStorage.setItem('globnotes-theme','globnotes-dark');true");await pinned.session.goto(pinned.url('/Seed'));await pinned.session.poll("!!document.querySelector('.toast-viewer')");await ready(pinned);await frame(pinned,'access-dark',{mode:'dark'});
  outcomes.push({name:'native-server-pin-add-existing-and-explicit-none',passed:true});
  });
});
