const express = require('express');
const http = require('http');
const path = require('path');
const os = require('os');
const fs = require('fs');
const { createHash, randomUUID } = require('crypto');
const { Server } = require('socket.io');
const { createAdapter } = require('@socket.io/redis-adapter');
const { createClient } = require('redis');
const { applicationDefault, cert, getApps, initializeApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { FieldValue, getFirestore } = require('firebase-admin/firestore');
const { compatible: isCompatibleData, sharedInterests } = require('./lib/matching');

const localCredentialPath = path.join(os.homedir(), '.config', 'blink', 'firebase-service-account.json');
let credential;
if (fs.existsSync(localCredentialPath) && fs.statSync(localCredentialPath).size > 0) {
  credential = cert(localCredentialPath);
} else if (process.env.FIREBASE_SERVICE_ACCOUNT) {
  try {
    credential = cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT));
  } catch (error) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT must contain a valid Firebase service-account JSON object.', { cause: error });
  }
} else {
  credential = applicationDefault();
}

const firebaseApp = getApps()[0] || initializeApp({
  credential,
  projectId: process.env.FIREBASE_PROJECT_ID || 'blink-50ee5'
});
const firebaseAuth = getAuth(firebaseApp);
const db = getFirestore(firebaseApp);

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  maxHttpBufferSize: 1e5,
  path: '/api/socket-io/socket.io',
  transports: ['websocket']
});
const waiting = [];
const queueKey = 'blink:matchmaking:waiting';
const waitingKey = (id) => `blink:matchmaking:waiting:${id}`;
const partnerKey = (id) => `blink:matchmaking:partner:${id}`;
const queueLockKey = 'blink:matchmaking:lock';
const queueTtlSeconds = 3600;
const matchFallbackDelayMs = 1500;
const redisUrl = process.env.REDIS_URL?.trim();
let redis = null;
let redisSubscriber = null;
let redisReady = Promise.resolve(false);
if (redisUrl) {
  let parsedRedisUrl;
  try {
    parsedRedisUrl = new URL(redisUrl);
  } catch {
    // Report invalid configuration without logging its potentially secret value.
  }
  if (!parsedRedisUrl || !['redis:', 'rediss:'].includes(parsedRedisUrl.protocol)) {
    console.error('Invalid REDIS_URL: expected a redis:// or rediss:// connection URL. Matchmaking is unavailable.');
  } else {
    redis = createClient({
      url: parsedRedisUrl.toString(),
      socket: {
        connectTimeout: 5000,
        reconnectStrategy: (retries) => retries < 3 ? Math.min(500 * (retries + 1), 1500) : false
      }
    });
    redisSubscriber = redis.duplicate();
  }
}
const useRedisMatchmaking = Boolean(redis) || process.env.VERCEL === '1';
if (redis && redisSubscriber) {
  redis.on('error', (error) => console.error('Redis connection error:', error));
  redisSubscriber.on('error', (error) => console.error('Redis subscriber error:', error));
  redisReady = Promise.all([redis.connect(), redisSubscriber.connect()])
    .then(() => {
      io.adapter(createAdapter(redis, redisSubscriber));
      return true;
    })
    .catch((error) => {
      console.error('Could not connect to Redis:', error);
      return false;
    });
}
const userRoom = (uid) => `user:${uid}`;
const friendshipId = (a, b) => createHash('sha256').update([a, b].sort().join(':')).digest('hex');

app.use(express.json({ limit: '12kb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/config', (_req, res) => {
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
  const entries = snapshot.docs.map((friendship) => {
    const data = friendship.data();
    return { data, otherUid: data.uids.find((uid) => uid !== req.user.uid) };
  }).filter((entry) => entry.otherUid);
  // Resolve every friend/requester profile in a single batched read instead of one read each.
  const profiles = entries.length
    ? await db.getAll(...entries.map((entry) => db.collection('users').doc(entry.otherUid)))
    : [];
  const friends = [];
  const requests = [];
  entries.forEach((entry, index) => {
    const person = { uid: entry.otherUid, displayName: displayName(profiles[index].get('displayName')) };
    if (entry.data.status === 'accepted') friends.push(person);
    else if (entry.data.status === 'pending' && entry.data.requestedBy !== req.user.uid) requests.push(person);
  });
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
  const docs = snapshot.docs;
  const uids = [...new Set(docs.flatMap((report) => [report.get('reporterUid'), report.get('reportedUid')]).filter(Boolean))];
  // Resolve all referenced accounts in one batched read instead of two reads per report.
  const profiles = uids.length ? await db.getAll(...uids.map((uid) => db.collection('users').doc(uid))) : [];
  const names = new Map(uids.map((uid, index) => [uid, displayName(profiles[index].get('displayName'))]));
  const reports = docs.map((report) => {
    const data = report.data();
    return {
      id: report.id,
      reason: data.reason,
      reporterName: names.get(data.reporterUid) || displayName(undefined),
      reportedName: names.get(data.reportedUid) || displayName(undefined),
      reportedUid: data.reportedUid,
      createdAt: data.createdAt?.toDate?.().toISOString() || ''
    };
  });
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

async function online() {
  try {
    const count = useRedisMatchmaking
      ? (await ensureRedis(), (await io.fetchSockets()).length)
      : io.engine.clientsCount;
    io.emit('online', count);
  } catch (error) {
    console.error('Could not update online count:', error);
  }
}

let onlineThrottle = null;
// Coalesce bursts of connect/disconnect into at most one count per second so a
// multi-instance (Redis) deployment does not run a cluster-wide fetchSockets per socket.
function scheduleOnline() {
  if (onlineThrottle) return;
  onlineThrottle = setTimeout(() => {
    onlineThrottle = null;
    online();
  }, 1000);
  onlineThrottle.unref?.();
}

async function ensureRedis() {
  if (!redis || !(await redisReady)) throw new Error('redis_unavailable');
}

async function withQueueLock(callback) {
  await ensureRedis();
  const token = randomUUID();
  let acquired = false;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    acquired = Boolean(await redis.set(queueLockKey, token, { NX: true, PX: 10000 }));
    if (acquired) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  if (!acquired) throw new Error('matchmaking_busy');

  try {
    return await callback(redis);
  } finally {
    await redis.eval(
      'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end',
      { keys: [queueLockKey], arguments: [token] }
    );
  }
}

function matchingData(socket) {
  return {
    id: socket.id,
    uid: socket.data.uid,
    displayName: socket.data.displayName,
    gender: socket.data.gender,
    genderPreference: socket.data.genderPreference,
    mode: socket.data.mode,
    interests: socket.data.interests,
    blocked: [...socket.data.blocked],
    anyone: socket.data.anyone
  };
}

function dequeue(socket) {
  const index = waiting.indexOf(socket);
  if (index !== -1) waiting.splice(index, 1);
  clearTimeout(socket.data.fallback);
}

async function removeFromRedisQueue(client, socket) {
  await client.lRem(queueKey, 0, socket.id);
  await client.del(waitingKey(socket.id));
  clearTimeout(socket.data.fallback);
  clearInterval(socket.data.queueHeartbeat);
  socket.data.queued = false;
}

async function remotePartner(client, socket) {
  const saved = await client.get(partnerKey(socket.id));
  return saved ? JSON.parse(saved) : null;
}

async function leaveRemote(socket) {
  await withQueueLock(async (client) => {
    await removeFromRedisQueue(client, socket);
    const partner = await remotePartner(client, socket);
    socket.data.partnerId = null;
    socket.data.room = null;
    if (!partner) return;

    await client.del(partnerKey(socket.id));
    const other = await remotePartner(client, { id: partner.id });
    if (other?.id === socket.id) await client.del(partnerKey(partner.id));
    const localPartner = io.sockets.sockets.get(partner.id);
    if (localPartner) {
      localPartner.data.partnerId = null;
      localPartner.data.room = null;
    }
    io.to(partner.id).emit('left');
  });
}

async function leave(socket) {
  if (useRedisMatchmaking) return leaveRemote(socket);
  dequeue(socket);
  const partner = socket.data.partner;
  if (!partner) return;
  socket.data.partner = partner.data.partner = null;
  socket.data.room = partner.data.room = null;
  partner.emit('left');
}

function compatible(a, b) {
  return a !== b && isCompatibleData(matchingData(a), matchingData(b));
}

const shared = (a, b) => a.data.interests.filter((interest) => b.data.interests.includes(interest));
const sharedData = (a, b) => sharedInterests(a, b);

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
  }, matchFallbackDelayMs);
}

async function pairRemote(client, socket, other) {
  const current = matchingData(socket);
  const common = sharedData(current, other);
  const room = `${socket.id}:${other.id}:${Date.now()}`;
  const currentPartner = { id: other.id, room, uid: other.uid, displayName: other.displayName };
  const otherPartner = { id: socket.id, room, uid: current.uid, displayName: current.displayName };

  await removeFromRedisQueue(client, socket);
  await client.lRem(queueKey, 0, other.id);
  await client.del(waitingKey(other.id));
  await client.set(partnerKey(socket.id), JSON.stringify(currentPartner), { EX: 86400 });
  await client.set(partnerKey(other.id), JSON.stringify(otherPartner), { EX: 86400 });
  socket.data.partnerId = other.id;
  socket.data.room = room;
  const localOther = io.sockets.sockets.get(other.id);
  if (localOther) {
    localOther.data.partnerId = socket.id;
    localOther.data.room = room;
    clearTimeout(localOther.data.fallback);
    clearInterval(localOther.data.queueHeartbeat);
  }

  io.to(socket.id).emit('matched', {
    room,
    initiator: true,
    common,
    peer: { uid: other.uid, displayName: other.displayName }
  });
  io.to(other.id).emit('matched', {
    room,
    initiator: false,
    common,
    peer: { uid: current.uid, displayName: current.displayName }
  });
}

async function searchRemote(socket, allowFallback = false, searchToken = socket.data.searchToken) {
  if (searchToken !== socket.data.searchToken) return;
  const queued = await withQueueLock(async (client) => {
    if (searchToken !== socket.data.searchToken) return false;
    if (await remotePartner(client, socket)) {
      clearTimeout(socket.data.fallback);
      clearInterval(socket.data.queueHeartbeat);
      return false;
    }
    await removeFromRedisQueue(client, socket);
    if (allowFallback) socket.data.anyone = true;
    const current = matchingData(socket);
    const ids = await client.lRange(queueKey, 0, -1);
    const records = ids.length ? await client.mGet(ids.map(waitingKey)) : [];
    const candidates = [];
    const staleIds = [];

    for (let index = 0; index < ids.length; index += 1) {
      const id = ids[index];
      if (id === socket.id) continue;
      const saved = records[index];
      if (!saved) {
        staleIds.push(id);
        continue;
      }
      let candidate;
      try {
        candidate = JSON.parse(saved);
      } catch (error) {
        console.error('Invalid Redis matchmaking record:', error);
        staleIds.push(id);
        continue;
      }
      if (isCompatibleData(current, candidate)) candidates.push(candidate);
    }
    if (staleIds.length) {
      await Promise.all(staleIds.map(async (id) => {
        await client.lRem(queueKey, 0, id);
        await client.del(waitingKey(id));
      }));
    }

    const match = candidates.find((candidate) => sharedData(current, candidate).length) ||
      candidates.find((candidate) => current.anyone || candidate.anyone);
    if (match) {
      await pairRemote(client, socket, match);
      return false;
    }

    await client.set(waitingKey(socket.id), JSON.stringify(current), { EX: queueTtlSeconds });
    await client.rPush(queueKey, socket.id);
    socket.data.queued = true;
    socket.data.queueHeartbeat = setInterval(async () => {
      try {
        if (await redis.get(partnerKey(socket.id))) {
          clearInterval(socket.data.queueHeartbeat);
          return;
        }
        await redis.expire(waitingKey(socket.id), queueTtlSeconds);
      } catch (error) {
        console.error('Could not refresh matchmaking queue entry:', error);
      }
    }, 30000);
    socket.data.queueHeartbeat.unref?.();
    socket.emit('searching');
    return true;
  });

  if (queued && !allowFallback) {
    socket.data.fallback = setTimeout(() => {
      if (searchToken !== socket.data.searchToken) return;
      searchRemote(socket, true, searchToken).catch((error) => {
        console.error('Could not continue matchmaking:', error);
        socket.emit('chat:error', 'Matchmaking is temporarily unavailable. Please try again.');
      });
    }, matchFallbackDelayMs);
  }
}

async function getPartner(socket) {
  if (!useRedisMatchmaking) return socket.data.partner;
  const localPartner = io.sockets.sockets.get(socket.data.partnerId);
  if (localPartner && localPartner.data.partnerId === socket.id &&
      localPartner.data.room === socket.data.room) {
    return { id: localPartner.id, room: socket.data.room };
  }
  await ensureRedis();
  return remotePartner(redis, socket);
}

async function relay(socket, event, data) {
  try {
    const partner = await getPartner(socket);
    if (partner) io.to(partner.id).emit(event, data);
  } catch (error) {
    console.error(`Could not relay ${event}:`, error);
    socket.emit('chat:error', 'Your message could not be sent. Please try again.');
  }
}

io.use(async (socket, next) => {
  try {
    if (useRedisMatchmaking) {
      try {
        await ensureRedis();
      } catch (error) {
        console.error('Socket connection requires a working Redis configuration:', error);
        return next(new Error('redis_unavailable'));
      }
    }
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
  scheduleOnline();

  socket.use((_packet, next) => {
    const now = Date.now();
    socket.data.hits = socket.data.hits.filter((time) => now - time < 5000);
    socket.data.hits.push(now);
    if (socket.data.hits.length <= 150) next();
  });

  socket.on('find', async (options) => {
    socket.data.searchToken = (socket.data.searchToken || 0) + 1;
    const searchToken = socket.data.searchToken;
    try {
      await leave(socket);
    } catch (error) {
      console.error('Could not leave the previous chat:', error);
      socket.emit('chat:error', 'Could not start a new chat. Please try again.');
      return;
    }
    socket.data.mode = options?.mode === 'text' ? 'text' : 'video';
    socket.data.interests = (Array.isArray(options?.interests) ? options.interests : [])
      .filter((interest) => typeof interest === 'string')
      .map((interest) => interest.trim().toLowerCase().slice(0, 24))
      .filter(Boolean).slice(0, 5);
    socket.data.anyone = !socket.data.interests.length;
    try {
      if (useRedisMatchmaking) await searchRemote(socket, false, searchToken);
      else search(socket);
    } catch (error) {
      console.error('Matchmaking failed:', error);
      socket.emit('chat:error', 'Matchmaking is temporarily unavailable. Please try again.');
    }
  });

  socket.on('stop', () => {
    leave(socket).catch((error) => {
      console.error('Could not stop the chat:', error);
      socket.emit('chat:error', 'Could not stop the chat cleanly. Please refresh the page.');
    });
  });

  socket.on('signal', async (message) => {
    try {
      const partner = await getPartner(socket);
      if (partner && message?.room === partner.room) io.to(partner.id).emit('signal', message);
    } catch (error) {
      console.error('Could not relay WebRTC signal:', error);
      socket.emit('chat:error', 'The video connection could not be established. Please try again.');
    }
  });
  socket.on('message', (text) => {
    if (typeof text === 'string' && text.trim()) relay(socket, 'message', text.slice(0, 500));
  });
  socket.on('typing', () => relay(socket, 'typing'));
  socket.on('reaction', (reaction) => {
    if (['❤️', '😂', '🔥', '👏', '😮'].includes(reaction)) relay(socket, 'reaction', reaction);
  });

  socket.on('report', async (reason, acknowledge) => {
    try {
      const partner = await getPartner(socket);
      if (!partner) {
        if (typeof acknowledge === 'function') acknowledge({ ok: false, error: 'There is no active chat to report.' });
        return;
      }
      const text = typeof reason === 'string' ? reason.trim().slice(0, 500) : '';
      if (text.length < 3) {
        if (typeof acknowledge === 'function') acknowledge({ ok: false, error: 'Add a short reason for the report.' });
        return;
      }
      await db.collection('reports').add({
        reporterUid: socket.data.uid,
        reportedUid: partner.uid,
        reporterName: socket.data.displayName,
        reportedName: partner.displayName,
        reason: text,
        status: 'open',
        createdAt: FieldValue.serverTimestamp()
      });
      socket.data.blocked.add(partner.uid);
      await leave(socket);
      if (typeof acknowledge === 'function') acknowledge({ ok: true });
    } catch (error) {
      console.error('Could not save report:', error);
      if (typeof acknowledge === 'function') acknowledge({ ok: false, error: 'The report could not be saved. Try again.' });
    }
  });

  socket.on('disconnect', async () => {
    try {
      await leave(socket);
    } catch (error) {
      console.error('Could not clean up disconnected socket:', error);
    }
    scheduleOnline();
  });
});

const PORT = process.env.PORT || 3000;
if (require.main === module) {
  server.listen(PORT, () => console.log(`Blink running on http://localhost:${PORT}`));
}

module.exports = server;
