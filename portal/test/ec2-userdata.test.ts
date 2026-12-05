import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildUbuntuDcvUserData } from '../backend/shared/ec2.ts';

describe('Ubuntu Amazon DCV UserData script generation', () => {
  it('generates base64 bash script updating student password via chpasswd and 6h shutdown', () => {
    const b64 = buildUbuntuDcvUserData({
      username: 'student',
      password: 'Strong#Pass12345',
      lifetimeHours: 6,
    });

    const decoded = Buffer.from(b64, 'base64').toString('utf8');
    assert.match(decoded, /^#!\/bin\/bash/);
    assert.ok(decoded.includes('DCV_USER="student"'));
    assert.ok(decoded.includes('chpasswd'));
    assert.ok(decoded.includes('dcvserver'));
    assert.ok(decoded.includes('shutdown -h +360'));
    assert.ok(decoded.includes('rm -f /var/lib/cloud/instance/user-data.txt'));
    assert.ok(!decoded.includes('Strong#Pass12345'));
  });
});
