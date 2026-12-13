import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const template = readFileSync(new URL('../../assets/web/templates/users.html', import.meta.url), 'utf8');
const script = readFileSync(new URL('../../assets/web/static/users.js', import.meta.url), 'utf8');
const styles = readFileSync(new URL('../../assets/web/static/style.css', import.meta.url), 'utf8');

const dialog = template.slice(template.indexOf('id="user-admin-dialog"'), template.indexOf('</dialog>'));

describe('account operation dialog', () => {
  it('keeps only the operation, account and password in plain sight', () => {
    const extra = dialog.indexOf('id="user-admin-extra"');
    const fields = dialog.slice(dialog.indexOf('class="user-admin-fields"'), extra);
    expect(extra).toBeGreaterThan(0);
    expect(fields.indexOf('id="user-admin-operation"')).toBeLessThan(extra);
    expect(fields.indexOf('id="user-admin-account"')).toBeLessThan(extra);
    expect(fields.indexOf('id="user-admin-password-field"')).toBeLessThan(extra);
    // The docker / data checkboxes are optional extras, so they live in the collapsed block.
    expect(fields).not.toContain('user-admin-with-docker');
    expect(dialog.slice(extra)).toContain('id="user-admin-with-docker"');
    expect(dialog.slice(extra)).toContain('id="user-admin-with-data"');
    // Short option labels: no inline "建号 + 初始密码 + 可选 docker / data" wall of text.
    expect(dialog).toContain('<option value="create">新建账号</option>');
    expect(dialog).not.toContain('新建账号（建号');
  });

  it('shows the password field only for create and reset', () => {
    expect(script).toContain('function syncAdminFields()');
    expect(script).toContain("var needsPassword = op === 'create' || op === 'reset';");
    expect(script).toContain('passwordField.hidden = !needsPassword;');
    expect(script).toContain("extra.hidden = !isCreate;");
    expect(styles).toContain('.user-admin-fields label[hidden] { display: none; }');
  });

  it('confirms by typing the account only, with the host shown read-only', () => {
    const confirmBlock = dialog.slice(dialog.indexOf('id="user-admin-confirm"'));
    expect(confirmBlock).toContain('id="user-admin-confirm-target"');
    expect(confirmBlock).toContain('id="user-admin-confirm-account"');
    expect(confirmBlock).not.toContain('user-admin-confirm-host');
    expect(script).toContain('confirm_host: currentPlan.host,');
    expect(script).toContain("target.textContent = plan.host + '（' + plan.account + '）';");
  });

  it('unlocks once the sudo password exists, whichever key the payload uses', () => {
    expect(script).toContain('function sudoReady(host)');
    expect(script).toContain('return Boolean(host.sudo_configured || host.sudo_ok);');
    expect(script).toContain('host.allow_user_write && sudoReady(host)');
    expect(styles).toContain('.user-admin-hint[hidden], .user-admin-blocked[hidden], .user-admin-warnings[hidden] { display: none; }');
  });

  it('only sends the docker / data flags for new accounts', () => {
    expect(script).toContain("var isCreate = operation === 'create';");
    expect(script).toContain('with_docker: isCreate ? adminEl(');
    expect(script).toContain('with_data: isCreate ? adminEl(');
  });
});
