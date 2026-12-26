function genderCompatible(a, b) {
  if (a.mode !== 'video' || b.mode !== 'video') return true;

  const accepts = (preference, gender) => preference === 'any' || preference === gender;
  return accepts(a.genderPreference, b.gender) && accepts(b.genderPreference, a.gender);
}

module.exports = { genderCompatible };
