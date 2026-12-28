import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildUbuntuDcvUserData } from '../backend/shared/ec2.ts';

describe('Ubuntu Amazon DCV UserData script generation', () => {
  it('generates base64 bash script with chpasswd, local auth-token-verifier, and 6h shutdown', () => {
    const b64 = buildUbuntuDcvUserData({
      username: 'student',
      password: 'Strong#Pass12345',
      authToken: '0123456789abcdef0123456789abcdef',
      lifetimeHours: 6,
    });

    const decoded = Buffer.from(b64, 'base64').toString('utf8');
    assert.match(decoded, /^#!\/bin\/bash/);
    assert.ok(decoded.includes('DCV_USER="student"'));
    assert.ok(decoded.includes('chpasswd'));
    assert.ok(decoded.includes('dcv-token-verifier.py'));
    assert.ok(decoded.includes('auth-token-verifier="http://127.0.0.1:8444"'));
    assert.ok(decoded.includes('dcvserver'));
    assert.ok(decoded.includes('shutdown -h +360'));
    assert.ok(decoded.includes('rm -f /var/lib/cloud/instance/user-data.txt'));
    assert.ok(!decoded.includes('Strong#Pass12345'));
    assert.ok(!decoded.includes('0123456789abcdef0123456789abcdef'));
  });
});
