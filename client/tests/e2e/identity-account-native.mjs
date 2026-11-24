// Account-only credential ownership, real TOTP/clipboard and lost-reply sign-in.
import {runIdentityCase,captureIdentityFrame} from './identity-fixture.mjs';
import {assert} from './test-outcomes.mjs';
import {totpEnrolment} from '../../../server/auth/totp_enrolment.ts';
import {prepareClipboardWitness,captureClipboard,readClipboardText,restoreClipboard,closeClipboardWitness} from './native-clipboard.mjs';
import {done,pending,waitUntil} from '../../../tests/helpers/wait.ts';
await runIdentityCase('identity-account-native', Deno.args, async ({fixture:open,frames,outcomes})=>{
const initialKey=(await totpEnrolment('alex')).key,oldSecret=initialKey;
const fixture=(name,totpKey,exercise)=>open(name,{login:'alex',password:'alex-password',everybody:'view',totpKey,totp:name==='enable'},async (f,scope)=>{await f.settings();await exercise(f,scope);});
async function passwordFields(f,next){await f.fill('#account-current-password',f.password);await f.fill('#account-new-password',next);await f.fill('#account-confirm-password',next);}
async function confirmation(f,label='Change password'){await f.session.button(label,'[data-settings-content]');await f.session.poll("document.querySelector('[data-modal-top=true] h2')?.textContent.includes('and log out?')");}
async function finish(f){await f.session.button('Change and log out','[data-modal-top=true]');await f.session.poll("!!document.querySelector('#identity-login-name')");}
  await fixture('password',initialKey,async (f,scope)=>{
  const clipboardPage=f.session;
  await scope.acquire(()=>prepareClipboardWitness(clipboardPage),()=>closeClipboardWitness(clipboardPage));
  const priorClipboard=await captureClipboard(clipboardPage);scope.defer(()=>restoreClipboard(clipboardPage,priorClipboard));await f.session.send('Page.bringToFront');
  frames.push(await captureIdentityFrame(f,'08-your-account'));
  frames.push(await captureIdentityFrame(f,'account-narrow',{width:360,height:640}));
  await f.session.evaluate("localStorage.setItem('globnotes-theme','globnotes-dark');true");await f.session.goto(f.url('/Seed'));await f.session.poll("!!document.querySelector('.toast-viewer')");await f.settings();frames.push(await captureIdentityFrame(f,'account-dark',{mode:'dark'}));
  await f.session.evaluate("localStorage.setItem('globnotes-theme','globnotes-light');true");await f.session.goto(f.url('/Seed'));await f.session.poll("!!document.querySelector('.toast-viewer')");await f.settings();
  await f.session.button('Replace authenticator');await f.session.poll("document.querySelector('.authenticator-qr')?.naturalWidth>0 && !!document.querySelector('#account-new-code')");
  const candidate=await f.session.read('.manual-key',"document.querySelector('.manual-key').textContent");
  await f.session.button('Copy setup key','[data-modal-top=true]');assert(await readClipboardText(clipboardPage)===candidate,'Manual key copy reaches actual system clipboard');await f.session.send('Page.bringToFront');
  frames.push(await captureIdentityFrame(f,'09-replace-authenticator'));await f.session.button('Cancel','[data-modal-top=true]');
  let patches=0;const stop=(await scope.acquire(()=>f.session.page.onEvent(event=>{if(event.method==='Network.requestWillBeSent'&&event.params.request.method==='PATCH'&&event.params.request.url.endsWith('/_/api/account'))patches++;}),release=>release())).value;
  const old=f.token,acl=await Deno.readTextFile(`${f.state}/access.json`);
  // The real native sign-in consumed the preceding step. Use fresh current
  // proof for the first credential write; the cancelled dialogs send no PATCH.
  await f.totpClock.advanceStep();
  const currentCode=await f.totpClock.code(oldSecret);
  await f.edit('Account change retains this dirty note.');await f.settings();await passwordFields(f,'alex-new-password');await f.fill('#account-current-code',currentCode);await f.session.button('Change password','[data-settings-content]');await f.session.poll("document.querySelector('[data-modal-top=true]')?.textContent.includes('Save Changes')");await f.session.button('Cancel','[data-modal-top=true]');
  assert(patches===0&&await f.session.evaluate("location.pathname==='/Seed' && document.querySelector('.cm-content')?.textContent.includes('Account change retains this dirty note.')"),'Credential departure Cancel keeps note, route and old identity');
  await f.session.button('Change password','[data-settings-content]');await f.session.poll("document.querySelector('[data-modal-top=true]')?.textContent.includes('Save Changes')");await f.session.button('Save','[data-modal-top=true]');await f.session.poll("document.querySelector('[data-modal-top=true] h2')?.textContent.includes('and log out?')");
  assert(await Deno.readTextFile(`${f.vault}/Seed.md`)==='Account change retains this dirty note.','Credential confirmation follows actual saved bytes');assert(await f.session.evaluate("document.querySelector('[data-modal-top=true]')?.textContent.includes('Your notes are saved.')"),'Native confirmation consumes the Save settlement');frames.push(await captureIdentityFrame(f,'10-credential-confirmation'));
  await f.session.button('Cancel','[data-modal-top=true]');assert(patches===0&&(await f.api('account')).status===200,'Confirmation cancel sends no mutation');assert(await f.session.evaluate("document.querySelector('#account-new-password').value==='alex-new-password'"),'Cancel retains password form');
  await f.fill('#account-current-code',currentCode);await confirmation(f);await finish(f);stop();
  assert(patches===1&&(await f.api('auth-check','GET',undefined,old)).status===401,'One credential commit immediately revokes old JWT');
  await f.totpClock.loginCode(oldSecret,[currentCode],code=>f.signIn('alex-new-password',code));await f.session.goto(f.url('/Seed'));await f.session.poll("!!document.querySelector('.toast-viewer')");await f.restart();await f.session.goto(f.url('/Seed'));await f.session.poll("document.querySelector('.toast-viewer')?.textContent.includes('Account change retains this dirty note.')");
  assert(await Deno.readTextFile(`${f.state}/access.json`)===acl,'Own password change does not edit vault grants');outcomes.push({name:'native-password-confirmation-cancel-revocation-and-restart',passed:true});
  });

  for(const kind of ['replace','remove','enable']){
    await fixture(kind,kind==='enable'?undefined:initialKey,async item=>{
    const before=item.token;
    await item.session.button(kind==='enable'?'Add authenticator':kind==='replace'?'Replace authenticator':'Remove authenticator');
    await item.session.poll("!!document.querySelector('#account-dialog-current-password')");
    let secret,confirmedCode;
    if(kind!=='remove'){await item.session.poll("document.querySelector('.authenticator-qr')?.naturalWidth>0");secret=await item.session.read('.manual-key',"document.querySelector('.manual-key').textContent");confirmedCode=await item.totpClock.code(secret);await item.fill('#account-new-code',confirmedCode);}
    await item.fill('#account-dialog-current-password',item.password);
    if(kind!=='enable'){await item.totpClock.advanceStep();await item.fill('#account-dialog-current-code',await item.totpClock.code(oldSecret));}
    await item.session.button(kind==='enable'?'Add authenticator':kind==='replace'?'Replace authenticator':'Remove authenticator','[data-modal-top=true]');await item.session.poll("document.querySelector('[data-modal-top=true] h2')?.textContent.includes('and log out?')");await finish(item);
    assert((await item.api('auth-check','GET',undefined,before)).status===401,'Authenticator change revokes the old session');
    if(kind==='remove')await item.signIn();
    else await item.totpClock.loginCode(secret,[confirmedCode],code=>item.signIn(item.password,code));
    const current=await item.api('account');assert(current.status===200&&current.body.totpEnabled===(kind!=='remove'),'Normal sign-in uses the actual new authenticator method');
    outcomes.push({name:`native-authenticator-${kind}`,passed:true});
    });
  }

  for(const stage of ['Request','Response']){
    await fixture(`lost-${stage.toLowerCase()}`,undefined,async (item,scope)=>{
    await passwordFields(item,'changed-password');await confirmation(item);
    let paused,count=0;
    const stop=(await scope.acquire(()=>item.session.page.onEvent(event=>{if(event.method==='Fetch.requestPaused'&&event.params.request.method==='PATCH'){paused=event.params.requestId;count++;}}),release=>release())).value;
    await item.session.send('Fetch.enable',{patterns:[{urlPattern:'*/_/api/account',requestStage:stage}]});
    try {
      await item.session.button('Change and log out','[data-modal-top=true]');
      await waitUntil(()=>paused?done():pending({held:false}),{label:`credential ${stage} held`});
      await item.session.send('Fetch.failRequest',{requestId:paused,errorReason:'Failed'});
    } finally { await item.session.send('Fetch.disable');stop(); }
    await item.session.poll("!!document.querySelector('#identity-login-name')");assert(count===1&&!await item.session.evaluate("document.body.textContent.includes('Review sign-in')"),'Lost response has no automatic credential replay or review screen');
    const actual=stage==='Response'?'changed-password':item.password,wrong=stage==='Response'?item.password:'changed-password';
    assert((await item.api('token','POST',{username:item.login,password:wrong},null)).status===401,'The uncommitted/current password distinction is observed on the real server');
    await item.signIn(actual);await item.session.goto(item.url('/Seed'));await item.session.poll("document.querySelector('.toast-viewer')?.textContent.includes('Native seed')");outcomes.push({name:`native-credential-lost-${stage.toLowerCase()}-ordinary-sign-in`,passed:true});
    });
  }
});
