import { assertEquals } from '@std/assert';

// Observe the browser's trusted validation result from the actual click, not
// a checkValidity() call that would itself fire the invalid events under test.
export async function assertBlankSetupBlocked(page) {
  const submit = '.identity-setup button[type=submit]';
  // The page keeps Finish setup disabled until its own status read returns.
  await page.poll(`document.querySelector(${JSON.stringify(submit)})?.matches(':enabled')`);
  const form = await page.read([submit, '#setup-login', '#setup-password'], `(() => {
    const button = document.querySelector(${JSON.stringify(submit)});
    const fields = ['setup-login', 'setup-password'].map(id => document.getElementById(id));
    return { enabled: !button.matches(':disabled'), validates: !!button.form && !button.form.noValidate && !button.formNoValidate,
      credentials: fields.map(field => [field.id, !!button.form && field.form === button.form, field.validity.valueMissing]) };
  })()`);
  assertEquals(form, { enabled:true, validates:true, credentials:[['setup-login', true, true], ['setup-password', true, true]] });
  await page.evaluate(`(() => {
    const form = document.querySelector(${JSON.stringify(submit)}).form;
    const events = [];
    const observe = event => events.push([event.type, event.target.id, event.isTrusted]);
    form.addEventListener('invalid', observe, true);
    form.addEventListener('submit', observe, true);
    window.readBlankSetupEvents = () => {
      form.removeEventListener('invalid', observe, true);
      form.removeEventListener('submit', observe, true);
      delete window.readBlankSetupEvents;
      return events;
    };
  })()`);
  let events;
  try { await page.click(submit); }
  finally { events = await page.evaluate('window.readBlankSetupEvents?.()'); }
  assertEquals(events, [['invalid', 'setup-login', true], ['invalid', 'setup-password', true]],
    'Blank click must trigger native validation for both credentials without submitting the form');
}
