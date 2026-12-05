import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  generateStudentCredentials,
  hashStudentNumber,
  isAllowedEmail,
  parseStudentsCsv,
  signStudentToken,
  verifyStudentNumber,
  verifyStudentToken,
} from '../backend/shared/validation.ts';

describe('Email validation regex', () => {
  it('accepts valid @isep.fr addresses and admin test email', () => {
    assert.equal(isAllowedEmail('jean.dupont@isep.fr'), true);
    assert.equal(isAllowedEmail('  MARIE.CURIE+lab@ISEP.FR  '), true);
    assert.equal(isAllowedEmail('riviere.herve.isep@gmail.com'), true);
    assert.equal(isAllowedEmail('RIVIERE.HERVE.ISEP@GMAIL.COM'), true);
  });

  it('rejects non-isep domains and spoofing attempts', () => {
    assert.equal(isAllowedEmail('other@gmail.com'), false);
    assert.equal(isAllowedEmail('student@isep.fr.evil.com'), false);
    assert.equal(isAllowedEmail('student@sub.isep.fr'), false);
    assert.equal(isAllowedEmail('riviere.herve.isep@gmail.com.evil.com'), false);
    assert.equal(isAllowedEmail('invalid-email'), false);
    assert.equal(isAllowedEmail(''), false);
  });
});

describe('Student number hashing and verification', () => {
  const secret = 'test-signing-secret-1234567890';

  it('verifies matching normalized student numbers in constant time', () => {
    const hash = hashStudentNumber(' 62045 ', secret);
    assert.equal(verifyStudentNumber('62045', hash, secret), true);
    assert.equal(verifyStudentNumber(' 62 045 ', hash, secret), true);
    assert.equal(verifyStudentNumber('62046', hash, secret), false);
    assert.equal(verifyStudentNumber('62045', hash, 'wrong-secret'), false);
  });
});

describe('Student JWT HMAC signing and verification', () => {
  const secret = 'jwt-hmac-secret-value';

  it('signs and validates a token for an allowed email', () => {
    const token = signStudentToken('Alice.Martin@isep.fr', secret, 3600);
    const payload = verifyStudentToken(token, secret);
    assert.notEqual(payload, null);
    assert.equal(payload?.email, 'alice.martin@isep.fr');
  });

  it('rejects tampered or expired tokens', () => {
    const token = signStudentToken('alice@isep.fr', secret, 3600);
    assert.equal(verifyStudentToken(`${token}x`, secret), null);
    assert.equal(verifyStudentToken(token, 'other-secret'), null);

    const expired = signStudentToken('alice@isep.fr', secret, -10);
    assert.equal(verifyStudentToken(expired, secret), null);
  });
});

describe('Credentials generator', () => {
  it('generates safe Ubuntu usernames and 16-char passwords', () => {
    const creds = generateStudentCredentials('jean-luc.picard@isep.fr');
    assert.match(creds.username, /^isep_[a-z0-9]+_[a-f0-9]{4}$/);
    assert.equal(creds.password.length, 16);
    assert.doesNotMatch(creds.password, /[$`"'\\]/);
  });
});

describe('CSV student roster parser', () => {
  it('parses comma and semicolon CSV with headers and deduplicates emails', () => {
    const csv = `
email;student_number;full_name
jean.dupont@isep.fr;62001;Jean Dupont
marie.curie@isep.fr;62002;Marie Curie
riviere.herve.isep@gmail.com;ADMIN01;Herve Riviere
jean.dupont@isep.fr;62099;Jean Dupont Updated
bad@gmail.com;12345;Invalid
no.number@isep.fr;1;Too Short
`;
    const result = parseStudentsCsv(csv);
    assert.equal(result.valid.length, 3);
    assert.equal(
      result.valid.find((s) => s.email === 'jean.dupont@isep.fr')?.studentNumber,
      '62099',
    );
    assert.equal(result.errors.length, 2);
  });
});
