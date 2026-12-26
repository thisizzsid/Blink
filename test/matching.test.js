const test = require('node:test');
const assert = require('node:assert/strict');
const { genderCompatible } = require('../lib/matching');

const person = (gender, genderPreference, mode = 'video') => ({ gender, genderPreference, mode });

test('an any preference accepts undisclosed gender', () => {
  assert.equal(
    genderCompatible(person('undisclosed', 'any'), person('female', 'any')),
    true
  );
});

test('specific preferences are checked in both directions', () => {
  assert.equal(
    genderCompatible(person('female', 'male'), person('male', 'female')),
    true
  );
  assert.equal(
    genderCompatible(person('female', 'any'), person('male', 'male')),
    false
  );
});

test('gender preferences do not filter text matches', () => {
  assert.equal(
    genderCompatible(person('female', 'male', 'text'), person('female', 'female', 'text')),
    true
  );
});

test('a strict gender preference does not match undisclosed or non-binary identity', () => {
  assert.equal(
    genderCompatible(person('male', 'male'), person('undisclosed', 'any')),
    false
  );
  assert.equal(
    genderCompatible(person('male', 'male'), person('nonbinary', 'any')),
    false
  );
});
