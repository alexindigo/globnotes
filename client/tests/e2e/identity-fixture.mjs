// SPDX-License-Identifier: LGPL-3.0-only
import { resolve } from "node:path";
import { bootServer } from "../../../tests/helpers/boot.ts";
import { repositoryBuild } from "../../../tests/helpers/completed_build.ts";
import { accountScenario } from "../../../tests/helpers/fixture_scenarios.ts";
import { assert, assertEquals } from "@std/assert";
import { metadataBase } from "./config-fixture.mjs";
import { fixtureScope } from "./fixture-ownership.mjs";
import { applicationServer } from "./http-origin.mjs";
import { parseArguments } from "./harness-arguments.mjs";
import { nativeSession } from "./native-cdp-session.mjs";
import { finalizeNativeCase, runWithNativeDiagnostics } from "./native-case-finalization.mjs";
import { createNativeTotpClock } from "./native-totp-fixture.mjs";
import { createSettingsRestartFixture } from "./settings-restart-fixture.mjs";
import { assertToggleGeometry } from "./settings-frame-native.mjs";
import { commitNativeAccess, fillNativeInput, openNativeSettings, selectAccessLevel, signInNative, tokenExpression } from "./settings-access-native.mjs";

export async function runIdentityCase(name, args, run) {
  const options = parseArguments(args);
  if (options.help) {
    console.log(`Usage: ${name}.mjs [--artifacts <directory>]`);
    return;
  }
  let directory, primaryError, failure = null;
  const outcomes = [], frames = [], diagnosticFailures = [];
  try {
    const destination = resolve(options.artifacts ?? await Deno.makeTempDir({ prefix: `${name}-` }));
    await Deno.mkdir(destination, { recursive: true });
    directory = destination;
    await fixtureScope(async scope => {
      const build = (await scope.admit(() => repositoryBuild(scope, { required: true }))).value;
      await run({ frames, outcomes,
        fixture: (label, options, exercise) => fixtureScope(async child => {
          const fixture = await nativeAccountFixture(child, build, `${directory}/${label}`, options);
          await runWithNativeDiagnostics(async () => {
            await exercise(fixture, child);
            assertEquals(fixture.session.errors, []);
          }, {
            screenshot: () => fixture.capture("failure"),
            state: async () => {
              const state = await fixture.session.evaluate("({ path: location.pathname, top: document.querySelector('[data-modal-top=true]')?.innerText, text: document.body.innerText })");
              await Deno.writeTextFile(`${fixture.directory}/failure.json`, JSON.stringify(state));
            },
          }, (error, failures) => {
            failure ??= error?.message ?? String(error);
            for (const diagnostic of failures) diagnosticFailures.push({ label, ...diagnostic });
          });
        }) });
    });
  } catch (error) {
    primaryError = error;
    failure ??= error?.message ?? String(error);
    throw error;
  } finally {
    // Live diagnostics run inside each child; the result waits for the whole scope to settle.
    await finalizeNativeCase({ error: primaryError, report: () => directory && Deno.writeTextFile(`${directory}/result.json`, JSON.stringify({ outcomes, frames, failure, diagnosticFailures }, null, 2), { createNew: true }) });
  }
  console.log(JSON.stringify({ artifacts: directory, outcomes: outcomes.length, frames: frames.length }));
}

// Match every approved desktop frame's viewport, and record narrow/dark probes
// independently. DOM facts are evidence alongside (not instead of) the PNG.
export async function captureIdentityFrame({ session, capture }, name, { width = 1280, height = 900, mode = "light" } = {}) {
  await session.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  await session.evaluate("document.fonts.ready.then(() => new Promise(requestAnimationFrame))");
  const facts = await session.evaluate(`(() => {
    const visible = el => el.getBoundingClientRect().width > 0 && !el.closest('[inert]');
    const read = (selector, project) => [...document.querySelectorAll(selector)].filter(visible).map(project);
    const rect = el => el.getBoundingClientRect();
    return { origin: location.origin, secure: isSecureContext, path: location.pathname,
      viewport: [innerWidth, innerHeight, devicePixelRatio], dark: document.body.classList.contains('dark'),
      brand: getComputedStyle(document.documentElement).getPropertyValue('--theme-brand').trim(),
      overflow: document.documentElement.scrollWidth - innerWidth,
      regions: read('nav,aside,main,[data-settings-content],[role=dialog],.identity-login,.identity-setup,.toast-viewer,.p-toast', el => ({ tag: el.tagName, rect: rect(el).toJSON(), client: [el.clientWidth, el.clientHeight], scroll: [el.scrollWidth, el.scrollHeight] })),
      disabled: read('button:disabled,input:disabled,select:disabled', el => el.outerHTML),
      icons: read('.password-eye svg,[data-select-icon] svg', svg => {
        const a = rect(svg), b = rect(svg.closest('.password-field,[data-settings-select]'));
        return [a.top-b.top,b.bottom-a.bottom,b.right-a.right];
      }),
      centers: read('.access-row', row => {
        const select = row.querySelector('select'), remove = row.querySelector('button[aria-label^="Remove "]');
        return select && remove ? Math.abs(rect(select).top + rect(select).height / 2 - rect(remove).top - rect(remove).height / 2) : 0;
      }),
      labels: read('label[for]', el => [el.textContent.trim(),rect(el).height,parseFloat(getComputedStyle(el).lineHeight)]),
      ctas: read('[data-variant=cta]', el => [el.textContent.trim(), getComputedStyle(el).color, getComputedStyle(el).webkitTextStrokeWidth]),
    };
  })()`);
  const path = await capture(name);
  assertEquals([facts.secure, facts.viewport, facts.dark, facts.brand], [false, [width, height, 1], mode === "dark", "56 189 248"]);
  assert(facts.origin.startsWith("http://"));
  assertEquals(facts.disabled, []);
  assert(facts.overflow <= 1, JSON.stringify(facts));
  for (const gaps of facts.icons) assert(Math.max(...gaps) - Math.min(...gaps) <= 1, JSON.stringify(gaps));
  for (const delta of facts.centers) assert(delta <= .5, `Access control centerline differs by ${delta}px`);
  for (const [label, height, line] of facts.labels) assert(height <= line + 1, `${label} wraps`);
  for (const [, color, stroke] of facts.ctas) assertEquals([color, stroke], ["rgb(255, 255, 255)", "1.5px"]);
  return { name, mode, ...facts, path, toggles: await assertToggleGeometry(session) };
}

async function nativeAccountFixture(scope, build, directory, {
  prefix = "", fresh = false, configured = false, initialPath, authenticated = !fresh, everybody = "edit",
  login = "alex", password = "alex-password", totpKey, totp = false, env = {}, prepare, peers = [],
} = {}) {
  const vault = `${directory}/vault`, state = `${directory}/state/globnotes`;
  await scope.admit(async () => {
    await Deno.mkdir(vault, { recursive: true });
    await Deno.mkdir(state, { recursive: true });
    await Deno.writeTextFile(`${vault}/Seed.md`, "Native seed.\n", { createNew: true });
    await prepare?.({ vault, state });
  });
  const totpClock = totpKey || totp
    ? (await scope.acquire(() => createNativeTotpClock(directory), clock => clock.close())).value
    : null;
  const inputs = { GLOBNOTES_GLOBNOTES_PATH: vault, GLOBNOTES__METADATA_PATH: metadataBase(vault, state),
    GLOBNOTES__SERVER_PATHPREFIX: prefix, ...env };
  const scenario = fresh ? undefined : accountScenario({ vaultId: crypto.randomUUID(), everybody,
    people: [{ login, password, ...(totpKey ? { totpKey, totpKeyEncoding: "base32" } : {}) }, ...peers.map(({ level, ...person }) => person)],
    grants: { [login]: "admin", ...Object.fromEntries(peers.filter(person => person.level !== undefined).map(person => [person.login, person.level])) } });
  const serverOptions = { ...applicationServer(), build, denoArgs: totpClock?.denoArgs };
  const launch = fixtureScenario => scope.acquire(() => bootServer({ ...inputs, fixtureScenario }, serverOptions),
    async backend => { await backend.close(); });
  const initial = (await launch(scenario)).value;
  const server = (await scope.acquire(() => createSettingsRestartFixture({ initialServer: initial, directory,
    launch: async () => (await launch()).value }), server => server.close())).value;
  const session = (await scope.acquire(() => nativeSession({ port: Number(Deno.env.get("CDP_PORT") ?? 9335) }), page => page.close())).value;
  const url = path => `${server.baseUrl}${prefix}${path}`;
  let token;
  const api = async (route, method = "GET", body, credential = token) => {
    const response = await fetch(url(`/_/api/${route}`), { method,
      headers: { ...(credential ? { authorization: `Bearer ${credential}` } : {}), "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(5000) });
    const text = await response.text();
    return { status: response.status, body: text && response.headers.get("content-type")?.includes("application/json") ? JSON.parse(text) : text };
  };
  async function readToken(expected = login) {
    token = await session.poll(tokenExpression(prefix));
    const status = await api("auth-check");
    assertEquals([status.status, status.body.principal?.login], [200, expected]);
    return token;
  }
  async function signIn(secret = password, code) {
    if (await session.evaluate("location.pathname") !== prefix + "/_/login") await session.goto(url("/_/login"));
    await session.poll("!!document.querySelector('#identity-login-name')");
    const accepted = await signInNative(session, server, { login, password: secret, totp: code }, { prefix });
    token = accepted.token;
    await session.poll("!document.querySelector('#identity-login-name') && !document.querySelector('#identity-login-code')");
  }
  async function edit(text) {
    if (await session.evaluate("!!document.querySelector('#settings-modal-title')")) await session.click('[aria-label="Close settings"]');
    if (await session.evaluate("document.querySelector('[title=\"Close sidebar\"]')?.getBoundingClientRect().width>0")) await session.click('[title="Close sidebar"]');
    if (!await session.evaluate("!!document.querySelector('.cm-content[contenteditable=true]')")) {
      await session.button("Edit", ".content-column");
      await session.button("Source", ".content-column");
    }
    await session.click(".cm-content[contenteditable=true]");
    await session.key("a", { modifiers: 2, code: "KeyA", windowsVirtualKeyCode: 65 });
    await session.type(text);
    await session.poll(`[...document.querySelectorAll('.cm-content .cm-line')].map(line=>line.textContent).join(${JSON.stringify("\n")})===${JSON.stringify(text)}`);
    await session.poll("(()=>{const line=document.querySelector('.cm-activeLineGutter')?.textContent.trim();return !!line&&location.hash==='#source:L'+line;})()");
  }
  const route = initialPath ?? (fresh ? "/" : "/Seed");
  if (authenticated) {
    if (totpKey) await totpClock.loginCode(totpKey, [], code => signIn(password, code));
    else await signIn();
  }
  await session.goto(url(route));
  await session.poll(fresh ? (configured ? "!!document.querySelector('#identity-login-name')" : "!!document.querySelector('#setup-login')")
    : !authenticated && everybody === "none" ? "!!document.querySelector('#identity-login-name')" : "!!document.querySelector('.toast-viewer')");
  return { directory, vault, state, session, api, url, edit, login, password, totpClock, readToken, signIn,
    fill: (selector, value) => fillNativeInput(session, selector, value),
    select: (selector, level) => selectAccessLevel(session, selector, level),
    settings: (id = "core:account") => openNativeSettings(session, id),
    commitAccess: action => commitNativeAccess(session, url("/_/api/access"), action, scope),
    get token() { return token; }, restart: () => server.restart(),
    async capture(label) {
      const { data } = await session.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
      const path = `${directory}/${label}.png`;
      await Deno.writeFile(path, Uint8Array.from(atob(data), char => char.charCodeAt(0)), { createNew: true });
      return path;
    },
  };
}
