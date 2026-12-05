import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildUbuntuDcvUserData } from '../backend/shared/ec2.ts';

describe('Ubuntu Amazon DCV UserData script generation', () => {
  it('generates base64 bash script configuring console session and 6h shutdown', () => {
    const b64 = buildUbuntuDcvUserData({
      username: 'isep_jdupont_ab12',
      password: 'Strong#Pass12345',
      sessionType: 'console',
      lifetimeHours: 6,
    });

    const decoded = Buffer.from(b64, 'base64').toString('utf8');
    assert.match(decoded, /^#!\/bin\/bash/);
    assert.ok(decoded.includes('DCV_USER="isep_jdupont_ab12"'));
    assert.ok(decoded.includes('chpasswd'));
    assert.ok(decoded.includes('automatic-console-session'));
    assert.ok(decoded.includes('shutdown -h +360'));
    assert.ok(decoded.includes('rm -f /var/lib/cloud/instance/user-data.txt'));
    assert.ok(!decoded.includes('Strong#Pass12345'));
  });

  it('supports virtual DCV session mode', () => {
    const b64 = buildUbuntuDcvUserData({
      username: 'isep_test_0001',
      password: 'Password12345678',
      sessionType: 'virtual',
      lifetimeHours: 6,
    });

    const decoded = Buffer.from(b64, 'base64').toString('utf8');
    assert.ok(decoded.includes('dcv create-session --type=virtual'));
  });
});
