const test = require('node:test');
const assert = require('node:assert/strict');
const { compatible, genderCompatible, sharedInterests } = require('../lib/matching');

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

test('shared matchmaking data respects mode, blocks, gender, and shared interests', () => {
  const a = {
    id: 'socket-a',
    uid: 'user-a',
    mode: 'video',
    gender: 'female',
    genderPreference: 'male',
    interests: ['music', 'coding'],
    blocked: []
  };
  const b = {
    id: 'socket-b',
    uid: 'user-b',
    mode: 'video',
    gender: 'male',
    genderPreference: 'female',
    interests: ['coding', 'cricket'],
    blocked: []
  };

  assert.equal(compatible(a, b), true);
  assert.deepEqual(sharedInterests(a, b), ['coding']);
  assert.equal(compatible(a, { ...b, blocked: ['user-a'] }), false);
  assert.equal(compatible(a, { ...b, mode: 'text' }), false);
  assert.equal(compatible(a, { ...b, gender: 'undisclosed' }), false);
});
