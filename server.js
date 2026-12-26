const express = require('express');
const http = require('http');
const path = require('path');
const os = require('os');
const fs = require('fs');
const { createHash } = require('crypto');
const { Server } = require('socket.io');
const { applicationDefault, cert, getApps, initializeApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { FieldValue, getFirestore } = require('firebase-admin/firestore');
const { genderCompatible } = require('./lib/matching');

const localCredentialPath = path.join(os.homedir(), '.config', 'blink', 'firebase-service-account.json');
const credential = fs.existsSync(localCredentialPath) && fs.statSync(localCredentialPath).size > 0
  ? cert(localCredentialPath)
  : applicationDefault();

const firebaseApp = getApps()[0] || initializeApp({
  credential,
  projectId: process.env.FIREBASE_PROJECT_ID || 'blink-50ee5'
});
const firebaseAuth = getAuth(firebaseApp);
const db = getFirestore(firebaseApp);

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 1e5 });
const waiting = [];
const userRoom = (uid) => `user:${uid}`;
const friendshipId = (a, b) => createHash('sha256').update([a, b].sort().join(':')).digest('hex');

app.use(express.json({ limit: '12kb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/config', (_req, res) => {
  const iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
  if (process.env.TURN_URL) {
    iceServers.push({ urls: process.env.TURN_URL, username: process.env.TURN_USER, credential: process.env.TURN_PASS });
  }
  res.json({ iceServers });
});

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function firebaseUnavailable(error) {
  return error?.code === 'app/invalid-credential' ||
    /default credentials|credential implementation/i.test(error?.message || '');
}

const requireUser = asyncRoute(async (req, res, next) => {
  const header = req.get('authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token) return res.status(401).json({ error: 'Sign in to continue.' });

  try {
    req.user = await firebaseAuth.verifyIdToken(token);
    const profile = await db.collection('users').doc(req.user.uid).get();
    req.profile = profile.data() || {};
    if (req.profile.banned) return res.status(403).json({ error: 'This account is banned from Blink.' });
    next();
  } catch (error) {
    if (firebaseUnavailable(error)) {
      return res.status(503).json({ error: 'Firebase Admin credentials are not configured on the server.' });
    }
    if (error?.code?.startsWith('auth/')) {
      return res.status(401).json({ error: 'Your sign-in has expired. Please sign in again.' });
    }
    throw error;
  }
});

function requireAdmin(req, res, next) {
  const allowed = new Set((process.env.ADMIN_UIDS || '').split(',').map((uid) => uid.trim()).filter(Boolean));
  if (!allowed.size) return res.status(503).json({ error: 'No admin accounts are configured on the server.' });
  if (!allowed.has(req.user.uid)) return res.status(403).json({ error: 'Admin access is required.' });
  next();
}

function displayName(value, fallback = 'Blink member') {
  if (typeof value !== 'string') return fallback;
  const name = value.trim().replace(/\s+/g, ' ').slice(0, 32);
  return name.length >= 2 ? name : fallback;
}

const genders = new Set(['male', 'female', 'nonbinary', 'undisclosed']);
const genderPreferences = new Set(['any', 'male', 'female']);

function publicMessage(snapshot, peerUid) {
  const data = snapshot.data();
  return {
    id: snapshot.id,
    peerUid,
    senderUid: data.senderUid,
    senderName: data.senderName,
    text: data.text,
    createdAt: data.createdAt?.toDate?.().toISOString() || new Date().toISOString()
  };
}

function relationshipRef(a, b) {
  return db.collection('friendships').doc(friendshipId(a, b));
}

async function acceptedFriendship(a, b) {
  if (!b || a === b) throw httpError(400, 'Choose another Blink user.');
  const ref = relationshipRef(a, b);
  const snapshot = await ref.get();
  if (!snapshot.exists || snapshot.get('status') !== 'accepted') {
    throw httpError(403, 'You can message only an accepted friend.');
  }
  return ref;
}

app.use('/api', requireUser);

app.put('/api/profile', asyncRoute(async (req, res) => {
  const ref = db.collection('users').doc(req.user.uid);
  const snapshot = await ref.get();
  if (snapshot.get('banned')) return res.status(403).json({ error: 'This account is banned from Blink.' });
  const input = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  const fallbackName = displayName(snapshot.get('displayName'), displayName(req.user.name, `Member ${req.user.uid.slice(0, 6)}`));
  const name = displayName(input.displayName, fallbackName);
  const savedGender = snapshot.get('gender');
  const savedPreference = snapshot.get('genderPreference');
  const gender = Object.hasOwn(input, 'gender')
    ? input.gender
    : (genders.has(savedGender) ? savedGender : 'undisclosed');
  const genderPreference = Object.hasOwn(input, 'genderPreference')
    ? input.genderPreference
    : (genderPreferences.has(savedPreference) ? savedPreference : 'any');
  if (!genders.has(gender)) throw httpError(400, 'Choose a valid gender option.');
  if (!genderPreferences.has(genderPreference)) throw httpError(400, 'Choose a valid video match preference.');
  const profile = {
    uid: req.user.uid,
    displayName: name,
    gender,
    genderPreference,
    updatedAt: FieldValue.serverTimestamp()
  };
  if (!snapshot.exists) Object.assign(profile, { banned: false, createdAt: FieldValue.serverTimestamp() });
  await ref.set(profile, { merge: true });
  res.json({ uid: req.user.uid, displayName: name, gender, genderPreference });
}));

app.get('/api/friends', asyncRoute(async (req, res) => {
  const snapshot = await db.collection('friendships').where('uids', 'array-contains', req.user.uid).get();
  const friends = [];
  const requests = [];
  await Promise.all(snapshot.docs.map(async (friendship) => {
    const data = friendship.data();
    const otherUid = data.uids.find((uid) => uid !== req.user.uid);
    if (!otherUid) return;
    const profile = await db.collection('users').doc(otherUid).get();
    const person = { uid: otherUid, displayName: displayName(profile.get('displayName')) };
    if (data.status === 'accepted') friends.push(person);
    else if (data.status === 'pending' && data.requestedBy !== req.user.uid) requests.push(person);
  }));
  friends.sort((a, b) => a.displayName.localeCompare(b.displayName));
  requests.sort((a, b) => a.displayName.localeCompare(b.displayName));
  res.json({ friends, requests });
}));

app.post('/api/friends/request', asyncRoute(async (req, res) => {
  const targetUid = typeof req.body?.targetUid === 'string' ? req.body.targetUid.trim() : '';
  if (!targetUid || targetUid.length > 128 || targetUid === req.user.uid) {
    return res.status(400).json({ error: 'That friend request is not valid.' });
  }
  const ref = relationshipRef(req.user.uid, targetUid);
  let outcome = 'pending';
  let notify = false;
  await db.runTransaction(async (transaction) => {
    const target = await transaction.get(db.collection('users').doc(targetUid));
    if (!target.exists || target.get('banned')) throw httpError(404, 'That Blink account is unavailable.');
    const current = await transaction.get(ref);
    if (current.exists && current.get('status') === 'accepted') {
      outcome = 'accepted';
    } else if (current.exists && current.get('requestedBy') !== req.user.uid) {
      outcome = 'incoming';
    } else if (!current.exists) {
      transaction.create(ref, {
        uids: [req.user.uid, targetUid],
        requestedBy: req.user.uid,
        status: 'pending',
        createdAt: FieldValue.serverTimestamp()
      });
      notify = true;
    }
  });
  if (outcome === 'incoming') {
    return res.status(409).json({ error: 'This person already sent you a request. Accept it from Friends.' });
  }
  if (notify) io.to(userRoom(targetUid)).emit('friend:request');
  res.json({ status: outcome });
}));

app.post('/api/friends/:uid/accept', asyncRoute(async (req, res) => {
  const targetUid = req.params.uid;
  const ref = relationshipRef(req.user.uid, targetUid);
  await db.runTransaction(async (transaction) => {
    const current = await transaction.get(ref);
    if (!current.exists || current.get('status') !== 'pending' || current.get('requestedBy') === req.user.uid) {
      throw httpError(404, 'That friend request is no longer available.');
    }
    transaction.update(ref, { status: 'accepted', acceptedAt: FieldValue.serverTimestamp() });
  });
  io.to(userRoom(targetUid)).emit('friend:accepted');
  res.json({ status: 'accepted' });
}));

app.delete('/api/friends/:uid', asyncRoute(async (req, res) => {
  if (req.params.uid === req.user.uid) return res.status(400).json({ error: 'That friendship is not valid.' });
  const ref = relationshipRef(req.user.uid, req.params.uid);
  const snapshot = await ref.get();
  if (!snapshot.exists || !snapshot.get('uids').includes(req.user.uid)) {
    return res.status(404).json({ error: 'That friendship was not found.' });
  }
  await ref.delete();
  io.to(userRoom(req.params.uid)).emit('friend:accepted');
  res.status(204).end();
}));

app.get('/api/friends/:uid/messages', asyncRoute(async (req, res) => {
  const friendship = await acceptedFriendship(req.user.uid, req.params.uid);
  const snapshot = await friendship.collection('messages').orderBy('createdAt', 'desc').limit(60).get();
  res.json({
    messages: snapshot.docs.reverse().map((message) => publicMessage(message, req.params.uid))
  });
}));

app.post('/api/friends/:uid/messages', asyncRoute(async (req, res) => {
  const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
  if (!text || text.length > 1000) return res.status(400).json({ error: 'Messages must contain 1 to 1000 characters.' });
  const friendship = await acceptedFriendship(req.user.uid, req.params.uid);
  const messageRef = friendship.collection('messages').doc();
  await messageRef.set({
    senderUid: req.user.uid,
    senderName: displayName(req.profile.displayName, displayName(req.user.name)),
    text,
    createdAt: FieldValue.serverTimestamp()
  });
  const message = publicMessage(await messageRef.get(), req.params.uid);
  io.to(userRoom(req.params.uid)).emit('friend:message', { ...message, peerUid: req.user.uid });
  res.status(201).json(message);
}));

app.use('/api/admin', requireAdmin);

app.get('/api/admin/reports', asyncRoute(async (_req, res) => {
  const snapshot = await db.collection('reports').where('status', '==', 'open').limit(100).get();
  const reports = await Promise.all(snapshot.docs.map(async (report) => {
    const data = report.data();
    const [reporter, reported] = await Promise.all([
      db.collection('users').doc(data.reporterUid).get(),
      db.collection('users').doc(data.reportedUid).get()
    ]);
    return {
      id: report.id,
      reason: data.reason,
      reporterName: displayName(reporter.get('displayName')),
      reportedName: displayName(reported.get('displayName')),
      reportedUid: data.reportedUid,
      createdAt: data.createdAt?.toDate?.().toISOString() || ''
    };
  }));
  reports.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  res.json({ reports });
}));

app.post('/api/admin/reports/:id/review', asyncRoute(async (req, res) => {
  const decision = req.body?.decision;
  const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 500) : '';
  if (!['ban', 'dismiss'].includes(decision)) return res.status(400).json({ error: 'Choose ban or dismiss.' });
  const reportRef = db.collection('reports').doc(req.params.id);
  let reportedUid = '';
  await db.runTransaction(async (transaction) => {
    const report = await transaction.get(reportRef);
    if (!report.exists || report.get('status') !== 'open') throw httpError(404, 'That report has already been reviewed.');
    reportedUid = report.get('reportedUid');
    const updates = {
      status: decision === 'ban' ? 'banned' : 'dismissed',
      reviewedBy: req.user.uid,
      reviewedAt: FieldValue.serverTimestamp(),
      adminNote: note
    };
    if (decision === 'ban') {
      transaction.set(db.collection('users').doc(reportedUid), {
        uid: reportedUid,
        banned: true,
        bannedBy: req.user.uid,
        bannedAt: FieldValue.serverTimestamp()
      }, { merge: true });
    }
    transaction.update(reportRef, updates);
  });
  if (decision === 'ban') {
    io.to(userRoom(reportedUid)).emit('banned');
    io.in(userRoom(reportedUid)).disconnectSockets(true);
  }
  res.json({ status: decision === 'ban' ? 'banned' : 'dismissed' });
}));

app.use((error, _req, res, _next) => {
  console.error('Request failed:', error);
  const status = Number.isInteger(error.status) ? error.status : 500;
  res.status(status).json({
    error: status < 500 ? error.message : 'The server could not complete the request.'
  });
});

const online = () => io.emit('online', io.engine.clientsCount);

function dequeue(socket) {
  const index = waiting.indexOf(socket);
  if (index !== -1) waiting.splice(index, 1);
  clearTimeout(socket.data.fallback);
}

function leave(socket) {
  dequeue(socket);
  const partner = socket.data.partner;
  if (!partner) return;
  socket.data.partner = partner.data.partner = null;
  socket.data.room = partner.data.room = null;
  partner.emit('left');
}

function compatible(a, b) {
  return a !== b && a.data.mode === b.data.mode &&
    !a.data.blocked.has(b.data.uid) && !b.data.blocked.has(a.data.uid) &&
    genderCompatible(a.data, b.data);
}

const shared = (a, b) => a.data.interests.filter((interest) => b.data.interests.includes(interest));

function pair(a, b) {
  dequeue(a);
  dequeue(b);
  a.data.partner = b;
  b.data.partner = a;
  const common = shared(a, b);
  const room = `${a.id}:${b.id}:${Date.now()}`;
  a.data.room = b.data.room = room;
  a.emit('matched', {
    room,
    initiator: true,
    common,
    peer: { uid: b.data.uid, displayName: b.data.displayName }
  });
  b.emit('matched', {
    room,
    initiator: false,
    common,
    peer: { uid: a.data.uid, displayName: a.data.displayName }
  });
}

function search(socket) {
  dequeue(socket);
  socket.data.anyone = !socket.data.interests.length;
  const candidates = waiting.filter((candidate) => compatible(socket, candidate));
  let match = candidates.find((candidate) => shared(socket, candidate).length);
  if (!match) match = candidates.find((candidate) => socket.data.anyone || candidate.data.anyone);
  if (match) return pair(socket, match);

  waiting.push(socket);
  socket.emit('searching');
  socket.data.fallback = setTimeout(() => {
    socket.data.anyone = true;
    const other = waiting.find((candidate) =>
      compatible(socket, candidate) && (candidate.data.anyone || shared(socket, candidate).length));
    if (other) pair(socket, other);
  }, 5000);
}

io.use(async (socket, next) => {
  try {
    const token = socket.handshake.auth?.token;
    if (!token) return next(new Error('authentication_required'));
    const user = await firebaseAuth.verifyIdToken(token);
    const profile = await db.collection('users').doc(user.uid).get();
    const data = profile.data() || {};
    if (data.banned) return next(new Error('banned'));
    socket.data.identity = {
      uid: user.uid,
      displayName: displayName(data.displayName, displayName(user.name, `Member ${user.uid.slice(0, 6)}`)),
      gender: genders.has(data.gender) ? data.gender : 'undisclosed',
      genderPreference: genderPreferences.has(data.genderPreference) ? data.genderPreference : 'any'
    };
    next();
  } catch (error) {
    console.error('Socket authentication failed:', error);
    next(new Error(firebaseUnavailable(error) ? 'backend_unavailable' : 'authentication_failed'));
  }
});

io.on('connection', (socket) => {
  const identity = socket.data.identity;
  socket.data = {
    ...identity,
    partner: null,
    interests: [],
    blocked: new Set(),
    hits: []
  };
  socket.join(userRoom(identity.uid));
  online();

  socket.use((_packet, next) => {
    const now = Date.now();
    socket.data.hits = socket.data.hits.filter((time) => now - time < 5000);
    socket.data.hits.push(now);
    if (socket.data.hits.length <= 150) next();
  });

  socket.on('find', (options) => {
    leave(socket);
    socket.data.mode = options?.mode === 'text' ? 'text' : 'video';
    socket.data.interests = (Array.isArray(options?.interests) ? options.interests : [])
      .filter((interest) => typeof interest === 'string')
      .map((interest) => interest.trim().toLowerCase().slice(0, 24))
      .filter(Boolean).slice(0, 5);
    search(socket);
  });

  socket.on('stop', () => leave(socket));

  const relay = (event, data) => {
    const partner = socket.data.partner;
    if (partner) partner.emit(event, data);
  };
  socket.on('signal', (message) => {
    if (message?.room === socket.data.room) relay('signal', message);
  });
  socket.on('message', (text) => {
    if (typeof text === 'string' && text.trim()) relay('message', text.slice(0, 500));
  });
  socket.on('typing', () => relay('typing'));
  socket.on('reaction', (reaction) => {
    if (['❤️', '😂', '🔥', '👏', '😮'].includes(reaction)) relay('reaction', reaction);
  });

  socket.on('report', async (reason, acknowledge) => {
    const partner = socket.data.partner;
    if (!partner) {
      if (typeof acknowledge === 'function') acknowledge({ ok: false, error: 'There is no active chat to report.' });
      return;
    }
    const text = typeof reason === 'string' ? reason.trim().slice(0, 500) : '';
    if (text.length < 3) {
      if (typeof acknowledge === 'function') acknowledge({ ok: false, error: 'Add a short reason for the report.' });
      return;
    }
    try {
      await db.collection('reports').add({
        reporterUid: socket.data.uid,
        reportedUid: partner.data.uid,
        reporterName: socket.data.displayName,
        reportedName: partner.data.displayName,
        reason: text,
        status: 'open',
        createdAt: FieldValue.serverTimestamp()
      });
      socket.data.blocked.add(partner.data.uid);
      leave(socket);
      if (typeof acknowledge === 'function') acknowledge({ ok: true });
    } catch (error) {
      console.error('Could not save report:', error);
      if (typeof acknowledge === 'function') acknowledge({ ok: false, error: 'The report could not be saved. Try again.' });
    }
  });

  socket.on('disconnect', () => {
    leave(socket);
    online();
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Blink running on http://localhost:${PORT}`));
