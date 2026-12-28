import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildUbuntuDcvUserData } from '../backend/shared/ec2.ts';
import { isPortalEffectivelyOpen } from '../backend/shared/validation.ts';

describe('Ubuntu Amazon DCV UserData script generation', () => {
  it('generates base64 bash script with chpasswd, local auth-token-verifier, and 6h shutdown (no idle watchdog)', () => {
    const b64 = buildUbuntuDcvUserData({
      username: 'student',
      password: 'Strong#Pass12345',
      authToken: '0123456789abcdef0123456789abcdef',
      lifetimeMinutes: 360,
      idleShutdownMinutes: null,
    });

    const decoded = Buffer.from(b64, 'base64').toString('utf8');
    assert.match(decoded, /^#!\/bin\/bash/);
    assert.ok(decoded.includes('DCV_USER="student"'));
    assert.ok(decoded.includes('chpasswd'));
    assert.ok(decoded.includes('dcv-token-verifier.py'));
    assert.ok(decoded.includes('auth-token-verifier="http://127.0.0.1:8444"'));
    assert.ok(decoded.includes('dcvserver'));
    assert.ok(decoded.includes('shutdown -h +360'));
    assert.ok(!decoded.includes('dcv-idle-watchdog'));
    assert.ok(decoded.includes('rm -f /var/lib/cloud/instance/user-data.txt'));
    assert.ok(!decoded.includes('Strong#Pass12345'));
    assert.ok(!decoded.includes('0123456789abcdef0123456789abcdef'));
  });

  it('generates 90m shutdown and 45m DCV idle watchdog in Post-Lab mode', () => {
    const b64 = buildUbuntuDcvUserData({
      username: 'student',
      password: 'Strong#Pass12345',
      authToken: '0123456789abcdef0123456789abcdef',
      lifetimeMinutes: 90,
      idleShutdownMinutes: 45,
    });

    const decoded = Buffer.from(b64, 'base64').toString('utf8');
    assert.ok(decoded.includes('shutdown -h +90'));
    assert.ok(decoded.includes('IDLE_LIMIT=45'));
    assert.ok(decoded.includes('/usr/local/bin/dcv-idle-watchdog.sh'));
    assert.ok(decoded.includes('/etc/cron.d/dcv-idle-watchdog'));
  });
});

describe('Portal auto-close schedule check', () => {
  it('evaluates isOpen and closesAt correctly', () => {
    const now = Date.parse('2026-12-28T17:00:00Z');
    assert.equal(isPortalEffectivelyOpen({ isOpen: false, closesAt: null }, now), false);
    assert.equal(isPortalEffectivelyOpen({ isOpen: true, closesAt: null }, now), true);
    assert.equal(
      isPortalEffectivelyOpen({ isOpen: true, closesAt: '2026-12-29T00:00:00Z' }, now),
      true,
    );
    assert.equal(
      isPortalEffectivelyOpen({ isOpen: true, closesAt: '2026-12-28T16:59:59Z' }, now),
      false,
    );
  });
});
