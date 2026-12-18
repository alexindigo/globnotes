// Ordinary HTTP first install, sign-in and retained session-transition consumers.
import {runIdentityCase,captureIdentityFrame} from './identity-fixture.mjs';
import {assert} from './test-outcomes.mjs';
import {totpEnrolment} from '../../../server/auth/totp_enrolment.ts';
import {createNoteResponseGate} from './native-response-gate.mjs';
import {done,pending,waitUntil} from '../../../tests/helpers/wait.ts';
import {assertEquals} from '@std/assert';
import {showSidebar} from './sidebar-navigation-native.mjs';
await runIdentityCase('identity-session-native', Deno.args, async ({frames,outcomes,fixture})=>{
const frame=async(f,name,settings)=>frames.push(await captureIdentityFrame(f,name,settings));
async function password(f){await f.fill('#identity-login-name',f.login);await f.fill('#identity-login-password',f.password);await f.session.button('Continue');}
async function logout(f){await f.settings();await f.session.button('Log out','[data-settings-content]');}
const dirtyText=f=>f.session.evaluate("[...document.querySelectorAll('.cm-content .cm-line')].map(line=>line.textContent).join('\\n')");
  await fixture('ordinary',{login:'alex',password:'alex-password',everybody:'none',authenticated:false},async (ordinary,scope)=>{
  const {session}=ordinary, requests=[];
  const release=(await scope.acquire(()=>session.page.onEvent(({method,params})=>{
    if(method!=='Network.requestWillBeSent')return;
    const path=new URL(params.request.url).pathname;
    if(path.startsWith('/_/api/'))requests.push(`${params.request.method} ${path}`);
  }),stop=>stop())).value;
  await session.goto(ordinary.url('/Seed'));
  await session.poll("!!document.querySelector('#identity-login-name')");
  await frame(ordinary,'01-password-sign-in');await frame(ordinary,'sign-in-narrow',{width:360,height:640});
  await showSidebar(session);
  assertEquals(await session.read('aside',`[...document.querySelectorAll('aside a,aside [title="Filter"],aside [title="Recent notes"],aside [title="Collapse all"],.toast-viewer')].map(el=>el.textContent.trim())`),[]);
  await ordinary.settings('core:appearance');
  assertEquals(await session.read('[data-appearance-settings]',`[...document.querySelectorAll('[data-settings-nav-id]')].map(el=>el.dataset.settingsNavId)`),['core:appearance','core:editor','core:keybindings','core:diagnostics']);
  await session.click('[data-theme-id="globnotes-dark"]');
  await session.poll("document.body.classList.contains('dark') && document.querySelector('[data-theme-id=globnotes-dark]')?.getAttribute('aria-checked')==='true'");
  await session.click('[aria-label="Close settings"]');
  await session.click('[title="Close sidebar"]');
  await session.goto(ordinary.url('/Seed'));
  await session.poll("!!document.querySelector('#identity-login-name') && document.body.classList.contains('dark')");
  await frame(ordinary,'sign-in-dark',{mode:'dark'});
  await ordinary.settings('core:appearance');
  await session.click('[data-theme-id="globnotes-light"]');
  await session.poll("!document.body.classList.contains('dark') && document.querySelector('[data-theme-id=globnotes-light]')?.getAttribute('aria-checked')==='true'");
  await session.click('[aria-label="Close settings"]');
  await session.click('[title="Close sidebar"]');
  assertEquals([...new Set(requests)].sort(),['GET /_/api/auth-check','GET /_/api/vaults']);release();
  outcomes.push({name:'native-private-sign-in-sidebar-personal-preferences-no-vault-requests',passed:true});
  await password(ordinary);await ordinary.session.poll("document.querySelector('.toast-viewer')?.textContent.includes('Native seed')");await ordinary.readToken();
  outcomes.push({name:'native-ordinary-password-sign-in',passed:true});
  });
  const key=(await totpEnrolment('alex')).key;
  await fixture('authenticator',{login:'alex',password:'alex-password',everybody:'none',authenticated:false,totpKey:key},async totp=>{
  await password(totp);await totp.session.poll("!!document.querySelector('#identity-login-code')");await frame(totp,'02-authenticator-sign-in');
  await totp.totpClock.loginCode(key,[],async code=>{await totp.fill('#identity-login-code',code);await totp.session.button('Sign in');await totp.session.poll("document.querySelector('.toast-viewer')?.textContent.includes('Native seed')");await totp.readToken();});
  outcomes.push({name:'native-two-step-sign-in',passed:true});
  });
  await fixture('public-dialog',{login:'alex',password:'alex-password',everybody:'view',authenticated:false},async publicNote=>{
  await publicNote.session.button('Sign in','nav');await publicNote.session.poll("!!document.querySelector('[data-modal-top=true] #identity-login-name')");await frame(publicNote,'03-public-note-sign-in');await password(publicNote);await publicNote.session.poll("!document.querySelector('#identity-login-name') && document.querySelector('.toast-viewer')?.textContent.includes('Native seed')");await publicNote.readToken();
  assert(await publicNote.session.evaluate("location.pathname==='/Seed'"),'Dialog sign-in preserves public-note route');
  await publicNote.edit('# Seed\n\nPublic-note sign-in is editable.');await publicNote.session.button('Save','.content-column');await waitUntil(async()=>await Deno.readTextFile(`${publicNote.vault}/Seed.md`)==='# Seed\n\nPublic-note sign-in is editable.'?done():pending({disk:false}),{label:'public dialog same-note editable disk consumer'});
  outcomes.push({name:'native-public-dialog-same-note-editable-and-saved',passed:true});
  });

  for(const level of ['view','none','edit']){
    await fixture(`setup-${level}`,{fresh:true,initialPath:'/Welcome',login:'alex',password:'alex-password',prepare:async({vault})=>{await Deno.remove(`${vault}/Seed.md`);await Deno.writeTextFile(`${vault}/Welcome.md`,'# Welcome\n\nWelcome to globnotes.\n');}},async setup=>{
    await setup.fill('#setup-login',setup.login);await setup.fill('#setup-password',setup.password);
    await setup.session.click(`input[name=identity-everybody][value=${level}]`);
    if(level==='view'){
      await frame(setup,'04-setup-authenticator-off');await setup.session.click('button[role=switch]');await setup.session.poll("document.querySelector('.authenticator-qr')?.naturalWidth>0");await frame(setup,'05-setup-authenticator-on');await setup.session.click('button[role=switch]');
    }
    await setup.session.button('Finish setup');await setup.session.poll("!document.querySelector('#setup-login') && location.pathname==='/Welcome' && document.querySelector('.toast-viewer')?.textContent.includes('Welcome to globnotes')");await setup.readToken();
    assert((await setup.api('access')).body.everybody===level,'Setup chosen guest level persists');
    const guest=await setup.api('notes/Welcome','GET',undefined,null);assert(guest.status===(level==='none'?404:200),'Guest read observes chosen visibility: '+JSON.stringify({level,status:guest.status}));
    if(level==='view')await frame(setup,'06-setup-landing');
    await setup.restart();await setup.session.goto(setup.url('/Welcome'));await setup.session.poll("document.querySelector('.toast-viewer')?.textContent.includes('Welcome to globnotes')");assert((await setup.api('access')).body.everybody===level,'Restart retains ACL and credential session');
    outcomes.push({name:`native-web-setup-${level}-restart-and-note-consumer`,passed:true});
    });
  }
  await fixture('configured',{fresh:true,configured:true,login:'alex',password:'alex-password',env:{GLOBNOTES__ACCOUNTS_FIRST_LOGIN:'alex',GLOBNOTES__ACCOUNTS_FIRST_PASSWORD:'alex-password',GLOBNOTES_GLOBNOTES_ADMIN:'alex'}},async configured=>{
  await frame(configured,'07-configured-first-install');await password(configured);await configured.session.poll("!document.querySelector('#identity-login-name') && location.pathname==='/'");await configured.readToken();
  const declared=(await configured.api('access')).body.declaredAdmin;
  assert(declared.login==='alex'&&declared.accountId&&declared.pinned&&!declared.pending,'Configured account independently receives declared Admin');
  await configured.session.goto(configured.url('/Seed'));await configured.session.poll("document.querySelector('.toast-viewer')?.textContent.includes('Native seed')");await configured.edit('Configured owner wrote these bytes.');await configured.session.button('Save','.content-column');
  await waitUntil(async()=>await Deno.readTextFile(`${configured.vault}/Seed.md`)==='Configured owner wrote these bytes.'?done():pending({saved:false}),{label:'configured Admin real write consumer'});
  outcomes.push({name:'native-configured-first-install',passed:true});
  await configured.settings('core:branding');await configured.session.poll("!!document.querySelector('#brand-name')");await configured.fill('#brand-name','Identity acceptance notes');await configured.session.button('Save branding','[data-settings-content]');
  await waitUntil(async()=>{try{return (await Deno.readTextFile(`${configured.state}/config.toml`)).includes('Identity acceptance notes')?done():pending({saved:false});}catch(error){if(error instanceof Deno.errors.NotFound)return pending({created:false});throw error;}},{label:'brand name saved configuration bytes'});
  await configured.session.poll("!document.querySelector('[data-settings-content] button[data-variant=cta]') && !document.querySelector('[data-settings-content] [aria-busy=true]')");
  await configured.restart();await configured.session.goto(configured.url('/Seed'));await configured.session.poll("document.querySelector('nav')?.textContent.includes('Identity acceptance notes') && document.querySelector('.toast-viewer')?.textContent.includes('Configured owner wrote these bytes.')");
  assert((await configured.api('config?vault=globnotes')).body.brand.name==='Identity acceptance notes','Reload consumes persisted branding');outcomes.push({name:'native-branding-note-and-credential-restart-consumers',passed:true});
  });

  await fixture('dirty',{login:'alex',password:'alex-password',everybody:'edit'},async (dirty,scope)=>{
  const draft='Native dirty session text.';
  await dirty.edit(draft);await dirty.session.evaluate('window.identityEditor=document.querySelector(".cm-content");true');await logout(dirty);await dirty.session.poll("document.querySelector('[data-modal-top=true]')?.textContent.includes('Save Changes')");await dirty.session.button('Cancel','[data-modal-top=true]');
  assert(await dirtyText(dirty)===draft&&await dirty.session.evaluate("window.identityEditor===document.querySelector('.cm-content')")&&(await dirty.api('account')).status===200,'Cancel logout retains editor and credentials');
  await dirty.session.button('Log out','[data-settings-content]');await dirty.session.poll("document.querySelector('[data-modal-top=true]')?.textContent.includes('Save Changes')");await dirty.session.button('Save','[data-modal-top=true]');await dirty.session.poll("!!document.querySelector('#identity-login-name')");assert(await Deno.readTextFile(`${dirty.vault}/Seed.md`)===draft,'Save logout reaches actual bytes before leaving');
  await dirty.signIn();await dirty.session.goto(dirty.url('/Seed'));await dirty.session.poll("!!document.querySelector('.toast-viewer')");await dirty.edit('Discard this later edit.');await logout(dirty);await dirty.session.poll("document.querySelector('[data-modal-top=true]')?.textContent.includes('Save Changes')");await dirty.session.button('Discard','[data-modal-top=true]');await dirty.session.poll("!!document.querySelector('#identity-login-name')");assert(await Deno.readTextFile(`${dirty.vault}/Seed.md`)===draft,'Explicit discard keeps last saved bytes');
  await dirty.signIn();await dirty.session.goto(dirty.url('/Seed'));await dirty.session.poll("!!document.querySelector('.toast-viewer')");await dirty.edit('Uncertain save session text.');const gate=(await scope.acquire(()=>createNoteResponseGate(dirty.session),gate=>gate.close())).value;await dirty.session.button('Save','.content-column');await waitUntil(()=>gate.responses.length?done():pending({held:true}),{label:'session held real note acknowledgement'});
  assert(gate.responses[0].backendStatus===200&&await Deno.readTextFile(`${dirty.vault}/Seed.md`)==='Uncertain save session text.','Uncertain wire already committed real bytes');await logout(dirty);assert(!await dirty.session.evaluate("!!document.querySelector('#identity-login-name')"),'Pending wire blocks credential departure');await gate.responses[0].release();await gate.close();await dirty.session.poll("!!document.querySelector('#identity-login-name')");
  outcomes.push({name:'native-dirty-save-discard-cancel-and-held-save-logout',passed:true});
  });

  await fixture('prefix',{prefix:'/notes',login:'alex',password:'alex-password',everybody:'none',prepare:({vault})=>Deno.writeTextFile(`${vault}/attachment.txt`,'Native attachment bytes.\n')},async prefixed=>{
  const cookie=await prefixed.session.evaluate("fetch('/notes/attachment.txt').then(async r=>({status:r.status,text:await r.text()}))");assert(cookie.status===200&&cookie.text==='Native attachment bytes.\n','Cookie-authorized direct file under prefix returns exact bytes: '+JSON.stringify(cookie));
  const outside=await fetch(prefixed.url('/attachment.txt'));assert(outside.status===404,'Unauthenticated direct file denied');await outside.body.cancel();assert(await Deno.readTextFile(`${prefixed.vault}/attachment.txt`)==='Native attachment bytes.\n','Denied attachment request leaves bytes unchanged');await prefixed.restart();await prefixed.session.goto(prefixed.url('/Seed'));await prefixed.session.poll("document.querySelector('.toast-viewer')?.textContent.includes('Native seed')");outcomes.push({name:'native-prefix-cookie-direct-file-and-restart',passed:true});
  });
});
