import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const template = readFileSync(new URL('../../assets/web/templates/settings.html', import.meta.url), 'utf8');
const script = readFileSync(new URL('../../assets/web/static/settings.js', import.meta.url), 'utf8');
const styles = readFileSync(new URL('../../assets/web/static/style.css', import.meta.url), 'utf8');

describe('settings host form', () => {
  it('keeps only the connection fields in plain sight', () => {
    const form = template.slice(template.indexOf('id="host-form"'), template.indexOf('</form>', template.indexOf('id="host-form"')));
    const advanced = form.indexOf('id="host-advanced"');
    expect(advanced).toBeGreaterThan(0);
    // Essential fields must sit before the collapsed advanced block.
    for (const field of ['host', 'username', 'port', 'auth_type', 'disk_mounts']) {
      const at = form.indexOf(`data-host-field="${field}"`);
      expect(at).toBeGreaterThan(-1);
      expect(at).toBeLessThan(advanced);
    }
    // Everything noisy lives inside the details element and is hidden by default.
    expect(form.slice(0, advanced)).not.toContain('id="host-checks"');
    expect(form.slice(0, advanced)).not.toContain('alert_cpu_percent');
    expect(form.slice(0, advanced)).not.toContain('data-host-field="sudo_');
    expect(form).toContain('<details class="form-advanced" id="host-advanced">');
  });

  it('lets the name be derived from the address', () => {
    expect(template).toContain('名称（留空自动用地址）');
    expect(script).toContain('function deriveHostName(');
    expect(script).toContain('if (!nameInput.value.trim()) {');
    expect(script).toContain('nameInput.value = derived;');
  });

  it('opens the advanced section only when a host already uses it', () => {
    expect(script).toContain('function advancedSummary(');
    expect(script).toContain('advanced.open = advancedCount > 0');
    expect(script).toContain('setAdvancedCount(advancedCount)');
    expect(styles).toContain('.form-advanced > summary');
    expect(styles).toContain('.form-advanced[open] > summary::before');
  });
});
