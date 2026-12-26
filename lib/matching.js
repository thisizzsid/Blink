function genderCompatible(a, b) {
  if (a.mode !== 'video' || b.mode !== 'video') return true;

  const accepts = (preference, gender) => preference === 'any' || preference === gender;
  return accepts(a.genderPreference, b.gender) && accepts(b.genderPreference, a.gender);
}

function compatible(a, b) {
  return a.id !== b.id && a.mode === b.mode &&
    !a.blocked.includes(b.uid) && !b.blocked.includes(a.uid) &&
    genderCompatible(a, b);
}

function sharedInterests(a, b) {
  return a.interests.filter((interest) => b.interests.includes(interest));
}

module.exports = { compatible, genderCompatible, sharedInterests };
