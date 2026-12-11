const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { Chess } = require('chess.js');
const admin = require('firebase-admin');

const required = ['FIREBASE_PROJECT_ID', 'FIREBASE_CLIENT_EMAIL', 'FIREBASE_PRIVATE_KEY'];
const missing = required.filter(key => !process.env[key]);
if (missing.length) {
  console.error('Missing Render environment variables:', missing.join(', '));
  process.exit(1);
}

admin.initializeApp({
  credential: admin.credential.cert({
    projectId: process.env.FIREBASE_PROJECT_ID,
    clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
    privateKey: process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n')
  })
});
const db = admin.firestore();
const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: true, credentials: true } });
const PORT = process.env.PORT || 3000;
const OWNER_UIDS = (process.env.OWNER_UIDS || '')
  .split(',')
  .map(uid => uid.trim())
  .filter(Boolean);
app.set('trust proxy', 1);
app.use(express.json({ limit: '30kb' }));
app.use(express.static('public'));
const games = new Map();
const invitations = new Map();
const waitingPlayers = new Map();

async function verifyToken(token) {
  if (!token || typeof token !== 'string') throw new Error('Please sign in with Google first.');
  return admin.auth().verifyIdToken(token);
}
async function requireAuth(req, res, next) {
  try {
    req.user = await verifyToken((req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
    const snap = await db.collection('players').doc(req.user.uid).get();
    if (snap.exists && snap.data().banned) return res.status(403).json({ error: 'This account is unavailable.' });
    if (snap.exists && Number(snap.data().suspendedUntil||0) > Date.now()) return res.status(403).json({ error: 'This account is temporarily suspended until ' + new Date(snap.data().suspendedUntil).toISOString() + '.' });
    next();
  } catch (error) {
    res.status(401).json({ error: error.message || 'Sign in required.' });
  }
}
function requireOwner(req, res, next) {
  if (!OWNER_UIDS.includes(req.user.uid)) return res.status(403).json({ error: 'Owner access only.' });
  next();
}
const RATING_POOLS = ['bullet', 'blitz', 'rapid'];
const DEFAULT_RATING_DEVIATION = 350;
const RATING_SCALE = 173.7178;
const RATING_BASE = 400;
const MIN_RATING = 100;
const MAX_RATING = 3000;
const RATING_SYSTEM_VERSION = 2;
const RD_C_PER_30_DAYS = 34.6;
function cleanRating(value, fallback = 400) {
  const rating = value && Number.isFinite(value.rating) ? value.rating : fallback;
  return {
    rating,
    rd: value && Number.isFinite(value.rd) ? Math.max(30, Math.min(350, value.rd)) : DEFAULT_RATING_DEVIATION,
    games: value && Number.isFinite(value.games) ? value.games : 0,
    wins: value && Number.isFinite(value.wins) ? value.wins : 0,
    losses: value && Number.isFinite(value.losses) ? value.losses : 0,
    draws: value && Number.isFinite(value.draws) ? value.draws : 0,
    lastPlayedAt: value && Number.isFinite(value.lastPlayedAt) ? value.lastPlayedAt : null
  };
}
function playerRatings(data) {
  const legacy = Number.isFinite(data.elo) ? data.elo : 400;
  const stored = data.ratings && typeof data.ratings === 'object' ? data.ratings : {};
  const needsMigration = Number(data.ratingSystemVersion || 0) < RATING_SYSTEM_VERSION;
  return Object.fromEntries(RATING_POOLS.map(pool => {
    const raw = cleanRating(stored[pool], legacy);
    if (needsMigration) raw.rating = Math.max(MIN_RATING, Math.min(MAX_RATING, raw.rating - 600));
    return [pool, raw];
  }));
}
function ratingPoolForTime(seconds) {
  if (seconds < 180) return 'bullet';
  if (seconds < 600) return 'blitz';
  return 'rapid';
}
function inflateDeviation(player, now) {
  if (!player.lastPlayedAt) return player.rd;
  const periods = Math.max(0, (now - player.lastPlayedAt) / (30 * 24 * 60 * 60 * 1000));
  return Math.min(DEFAULT_RATING_DEVIATION, Math.sqrt(player.rd * player.rd + RD_C_PER_30_DAYS * RD_C_PER_30_DAYS * periods));
}
function glickoUpdate(self, opponent, score, now) {
  const rd = inflateDeviation(self, now) / RATING_SCALE;
  const opponentRd = inflateDeviation(opponent, now) / RATING_SCALE;
  const mu = (self.rating - RATING_BASE) / RATING_SCALE;
  const opponentMu = (opponent.rating - RATING_BASE) / RATING_SCALE;
  const g = 1 / Math.sqrt(1 + 3 * opponentRd * opponentRd / (Math.PI * Math.PI));
  const expected = 1 / (1 + Math.exp(-g * (mu - opponentMu)));
  const variance = 1 / (g * g * expected * (1 - expected));
  const newPhi = 1 / Math.sqrt(1 / (rd * rd) + 1 / variance);
  const newMu = mu + newPhi * newPhi * g * (score - expected);
  return {
    ...self,
    rating: Math.max(MIN_RATING, Math.min(MAX_RATING, Math.round(RATING_BASE + RATING_SCALE * newMu))),
    rd: Math.round(RATING_SCALE * newPhi * 10) / 10,
    games: self.games + 1,
    lastPlayedAt: now
  };
}
function publicPlayer(uid, data) {
  const ratings = playerRatings(data);
  return {
    uid,
    username: data.username || 'Player',
    photoURL: data.photoURL || '',
    elo: ratings.rapid.rating,
    ratings,
    botElo: Number.isFinite(data.botElo) ? data.botElo : 1000,
    wins: data.wins || 0,
    losses: data.losses || 0,
    draws: data.draws || 0,
    games: data.games || 0
  };
}
async function ensurePlayer(decoded) {
  const ref = db.collection('players').doc(decoded.uid);
  const snap = await ref.get();
  if (!snap.exists) {
    const profile = {
      username: ('Player-' + decoded.uid.slice(0, 6)).slice(0, 24),
      photoURL: decoded.picture || '', elo: 400, ratings: Object.fromEntries(RATING_POOLS.map(pool => [pool, {rating:400,rd:DEFAULT_RATING_DEVIATION,games:0,wins:0,losses:0,draws:0,lastPlayedAt:null}])), ratingSystemVersion: RATING_SYSTEM_VERSION, botElo: 1000, wins: 0, losses: 0,
      draws: 0, games: 0, banned: false,
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    };
    await ref.set(profile);
    return profile;
  }
  const data = snap.data();
  if (data.banned) throw new Error('This account is unavailable.');
  if (Number(data.suspendedUntil||0) > Date.now()) throw new Error('This account is temporarily suspended.');
  return data;
}
app.get('/api/me', requireAuth, async (req, res) => {
  try {
    const data = await ensurePlayer(req.user);
    res.json({
      player: publicPlayer(req.user.uid, data),
      isOwner: OWNER_UIDS.includes(req.user.uid)
    });
  } catch (e) {
    res.status(403).json({ error: e.message });
  }
});


app.get('/api/game-reviews', requireAuth, async (req,res) => {
  try {
    const snap=await db.collection('gameReviews').where('uid','==',req.user.uid).limit(50).get();
    const reviews=snap.docs.map(d=>({id:d.id,...d.data(),createdAt:d.data().createdAt?.toDate?.().toISOString()||null})).sort((a,b)=>String(b.createdAt||'').localeCompare(String(a.createdAt||'')));
    res.json({reviews});
  } catch(e) { console.error(e); res.status(500).json({error:'Could not load game reviews.'}); }
});
app.post('/api/game-reviews', requireAuth, async (req,res) => {
  const body=req.body||{};
  const matchId=String(body.matchId||'');
  const moves=Array.isArray(body.moves)?body.moves.slice(0,300):[];
  const counts=body.counts&&typeof body.counts==='object'?body.counts:{};
  const labels=['Best','Excellent','Good','Inaccuracy','Mistake','Blunder','Missed win','Unrated'];
  if(!/^[A-Za-z0-9_-]{8,100}$/.test(matchId)||!moves.length||moves.some(m=>!m||typeof m.san!=='string'||typeof m.label!=='string'||!labels.includes(m.label))) return res.status(400).json({error:'Invalid game review.'});
  try {
    const ref=db.collection('gameReviews').doc(req.user.uid+'_'+matchId);
    const safeMoves=moves.map(m=>({number:Number(m.number)||1,turn:m.turn==='Black'?'Black':'White',san:String(m.san).slice(0,16),label:m.label,from:String(m.from||'').slice(0,2),to:String(m.to||'').slice(0,2)}));
    const safeCounts=Object.fromEntries(labels.map(label=>[label,Math.max(0,Math.min(300,Number(counts[label])||0))]));
    await ref.set({uid:req.user.uid,matchId,opponentElo:Math.max(100,Math.min(3000,Number(body.opponentElo)||1000)),result:['win','loss','draw'].includes(body.result)?body.result:'unknown',pgn:String(body.pgn||'').slice(0,12000),moves:safeMoves,counts:safeCounts,createdAt:admin.firestore.FieldValue.serverTimestamp()},{merge:true});
    res.json({ok:true,id:ref.id});
  } catch(e) { console.error(e); res.status(500).json({error:'Could not save game review.'}); }
});

function friendshipId(a,b) { return [a,b].sort().join('_'); }
app.get('/api/players/search', requireAuth, async (req,res) => {
  const q=String(req.query.q||'').trim();
  if(q.length<2 || q.length>24) return res.json({players:[]});
  try {
    const snap=await db.collection('players').orderBy('username').startAt(q).endAt(q+'\uf8ff').limit(12).get();
    res.json({players:snap.docs.filter(d=>d.id!==req.user.uid&&!d.data().banned).map(d=>({uid:d.id,username:d.data().username||'Player',elo:d.data().elo||1000}))});
  } catch(e) { console.error(e); res.status(500).json({error:'Could not search players.'}); }
});
app.get('/api/friends', requireAuth, async (req,res) => {
  try {
    const [friends,incoming,outgoing]=await Promise.all([
      db.collection('friendships').where('members','array-contains',req.user.uid).get(),
      db.collection('friendRequests').where('toUid','==',req.user.uid).get(),
      db.collection('friendRequests').where('fromUid','==',req.user.uid).get()
    ]);
    const friendUids=friends.docs.map(d=>d.data().members.find(uid=>uid!==req.user.uid)).filter(Boolean);
    const all=[...new Set([...friendUids,...incoming.docs.filter(d=>d.data().status==='pending').map(d=>d.data().fromUid),...outgoing.docs.filter(d=>d.data().status==='pending').map(d=>d.data().toUid)])];
    const docs=await Promise.all(all.map(uid=>db.collection('players').doc(uid).get()));
    const profiles=Object.fromEntries(docs.filter(d=>d.exists).map(d=>[d.id,{uid:d.id,username:d.data().username||'Player',elo:d.data().elo||1000}]));
    res.json({
      friends:friendUids.map(uid=>profiles[uid]).filter(Boolean),
      incoming:incoming.docs.filter(d=>d.data().status==='pending').map(d=>({id:d.id,player:profiles[d.data().fromUid]})).filter(x=>x.player),
      outgoing:outgoing.docs.filter(d=>d.data().status==='pending').map(d=>({id:d.id,player:profiles[d.data().toUid]})).filter(x=>x.player)
    });
  } catch(e) { console.error(e); res.status(500).json({error:'Could not load friends.'}); }
});
app.post('/api/friends/request', requireAuth, async (req,res) => {
  const toUid=String(req.body.uid||'');
  if(!toUid||toUid===req.user.uid) return res.status(400).json({error:'Choose another player.'});
  try {
    const [target,existing]=await Promise.all([
      db.collection('players').doc(toUid).get(),
      db.collection('friendships').doc(friendshipId(req.user.uid,toUid)).get()
    ]);
    if(!target.exists||target.data().banned) return res.status(404).json({error:'Player not found.'});
    if(existing.exists) return res.status(409).json({error:'You are already friends.'});
    const ref=db.collection('friendRequests').doc(req.user.uid+'_'+toUid);
    const reverse=db.collection('friendRequests').doc(toUid+'_'+req.user.uid);
    const reverseSnap=await reverse.get();
    if(reverseSnap.exists&&reverseSnap.data().status==='pending') return res.status(409).json({error:'This player has already requested to be your friend. Accept their request below.'});
    await ref.set({fromUid:req.user.uid,toUid,status:'pending',createdAt:admin.firestore.FieldValue.serverTimestamp()});
    res.json({ok:true});
  } catch(e) { console.error(e); res.status(500).json({error:'Could not send friend request.'}); }
});
app.post('/api/friends/accept', requireAuth, async (req,res) => {
  const fromUid=String(req.body.uid||'');
  const requestRef=db.collection('friendRequests').doc(fromUid+'_'+req.user.uid);
  try {
    await db.runTransaction(async tx=>{
      const request=await tx.get(requestRef);
      if(!request.exists||request.data().toUid!==req.user.uid||request.data().status!=='pending') throw new Error('Friend request is no longer available.');
      tx.update(requestRef,{status:'accepted',respondedAt:admin.firestore.FieldValue.serverTimestamp()});
      tx.set(db.collection('friendships').doc(friendshipId(req.user.uid,fromUid)),{members:[req.user.uid,fromUid],createdAt:admin.firestore.FieldValue.serverTimestamp()});
    });
    res.json({ok:true});
  } catch(e) { res.status(400).json({error:e.message||'Could not accept request.'}); }
});
app.post('/api/friends/decline', requireAuth, async (req,res) => {
  const fromUid=String(req.body.uid||'');
  const ref=db.collection('friendRequests').doc(fromUid+'_'+req.user.uid);
  const snap=await ref.get();
  if(!snap.exists||snap.data().toUid!==req.user.uid||snap.data().status!=='pending') return res.status(404).json({error:'Friend request not found.'});
  await ref.update({status:'declined',respondedAt:admin.firestore.FieldValue.serverTimestamp()});
  res.json({ok:true});
});
app.post('/api/friends/remove', requireAuth, async (req,res) => {
  const uid=String(req.body.uid||'');
  if(!uid||uid===req.user.uid) return res.status(400).json({error:'Invalid friend.'});
  await db.collection('friendships').doc(friendshipId(req.user.uid,uid)).delete();
  res.json({ok:true});
});

app.get('/api/leaderboard', async (req, res) => {
  try {
    const pool = RATING_POOLS.includes(String(req.query.pool || 'rapid')) ? String(req.query.pool || 'rapid') : 'rapid';
    const snap = await db.collection('players').limit(1000).get();
    const players = snap.docs.filter(d => !d.data().banned).map(d => {
      const player = publicPlayer(d.id, d.data());
      const rating = player.ratings[pool];
      return { ...player, elo: rating.rating, poolGames: rating.games, poolWins: rating.wins, poolLosses: rating.losses, poolDraws: rating.draws };
    }).sort((a, b) => b.elo - a.elo).slice(0, 100);
    res.json({ players, pool });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Could not load leaderboard.' }); }
});


// Bot ELO is a separate practice rating; it does not affect the public online leaderboard.
// A bot match is played in the browser, so its reported result is not anti-cheat verified.
app.post('/api/bot-result', requireAuth, async (req, res) => {
  const matchId = String(req.body.matchId || '');
  const botElo = Number(req.body.botElo);
  const result = String(req.body.result || '');
  if (!/^[A-Za-z0-9_-]{8,100}$/.test(matchId) || !Number.isInteger(botElo) || botElo < 100 || botElo > 3000 || !['win', 'loss', 'draw'].includes(result)) {
    return res.status(400).json({ error: 'Invalid bot game result.' });
  }
  try {
    const playerRef = db.collection('players').doc(req.user.uid);
    const resultRef = db.collection('botGameResults').doc(req.user.uid + '_' + matchId);
    const outcome = await db.runTransaction(async tx => {
      const [playerSnap, resultSnap] = await Promise.all([tx.get(playerRef), tx.get(resultRef)]);
      if (resultSnap.exists) throw new Error('This bot game has already been recorded.');
      if (!playerSnap.exists || playerSnap.data().banned) throw new Error('Player profile unavailable.');
      const player = playerSnap.data();
      const oldElo = Number.isFinite(player.botElo) ? player.botElo : 1000;
      const expected = 1 / (1 + Math.pow(10, (botElo - oldElo) / 400));
      const score = result === 'win' ? 1 : result === 'loss' ? 0 : 0.5;
      const delta = Math.round(24 * (score - expected));
      const newElo = Math.max(100, oldElo + delta);
      tx.update(playerRef, {
        botElo: newElo,
        botWins: (player.botWins || 0) + (result === 'win' ? 1 : 0),
        botLosses: (player.botLosses || 0) + (result === 'loss' ? 1 : 0),
        botDraws: (player.botDraws || 0) + (result === 'draw' ? 1 : 0),
        botGames: (player.botGames || 0) + 1
      });
      tx.create(resultRef, { uid: req.user.uid, botElo, result, oldElo, newElo, delta, createdAt: admin.firestore.FieldValue.serverTimestamp() });
      return { oldElo, newElo, delta };
    });
    res.json(outcome);
  } catch (e) {
    res.status(e.message.includes('already') ? 409 : 400).json({ error: e.message || 'Could not save bot rating.' });
  }
});

app.post('/api/profile/name', requireAuth, async (req, res) => {
  const username = String(req.body.username || '').trim();
  if (!/^[A-Za-z0-9 _-]{3,24}$/.test(username)) return res.status(400).json({ error: 'Use 3–24 letters, numbers, spaces, underscores, or hyphens.' });
  try {
    await db.collection('players').doc(req.user.uid).update({ username });
    res.json({ ok: true, username });
  } catch (e) { res.status(500).json({ error: 'Could not update your name.' }); }
});

app.post('/api/report', requireAuth, async (req, res) => {
  const targetUid = String(req.body.uid || '');
  const reason = String(req.body.reason || '').trim().slice(0, 300);
  if (!targetUid || targetUid === req.user.uid || reason.length < 5) return res.status(400).json({ error: 'Choose another player and provide a reason of at least 5 characters.' });
  try {
    const target = await db.collection('players').doc(targetUid).get();
    if (!target.exists || target.data().banned) return res.status(404).json({ error: 'Player not found.' });
    await db.collection('reports').add({ reporterUid: req.user.uid, reporterName: (await ensurePlayer(req.user)).username, targetUid, targetName: target.data().username || 'Player', reason, status: 'open', createdAt: admin.firestore.FieldValue.serverTimestamp() });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: 'Could not submit report.' }); }
});

app.get('/api/admin/players', requireAuth, requireOwner, async (_req, res) => {
  const snap = await db.collection('players').orderBy('createdAt', 'desc').limit(200).get();
  res.json({ players: snap.docs.map(d => ({ ...publicPlayer(d.id, d.data()), banned: !!d.data().banned, chatMutedUntil:Number(d.data().chatMutedUntil||0), suspendedUntil:Number(d.data().suspendedUntil||0) })) });
});
app.get('/api/admin/reports', requireAuth, requireOwner, async (_req, res) => {
  const snap = await db.collection('reports').orderBy('createdAt', 'desc').limit(100).get();
  res.json({ reports: snap.docs.map(d => ({ id: d.id, ...d.data(), createdAt: d.data().createdAt?.toDate?.().toISOString() || null })) });
});
app.post('/api/admin/moderate', requireAuth, requireOwner, async (req, res) => {
  const uid = String(req.body.uid || '');
  const action = String(req.body.action || '');
  if (!uid || OWNER_UIDS.includes(uid) || !['ban', 'unban', 'mute', 'unmute', 'suspend', 'unsuspend'].includes(action)) return res.status(400).json({ error: 'Invalid moderation action. Owners cannot moderate owner accounts.' });
  const ref = db.collection('players').doc(uid);
  const target = await ref.get();
  if (!target.exists) return res.status(404).json({ error: 'Player not found.' });
  const now=Date.now(),duration=Math.max(60*1000,Math.min(30*24*60*60*1000,Number(req.body.durationMs)||60*60*1000));
  const patch = action==='ban'||action==='unban' ? {banned:action==='ban'} :
    action==='mute' ? {chatMutedUntil:now+duration} :
    action==='unmute' ? {chatMutedUntil:0} :
    action==='suspend' ? {suspendedUntil:now+duration} : {suspendedUntil:0};
  await ref.update(patch);
  await db.collection('moderationLogs').add({ adminUid: req.user.uid, targetUid: uid, action, details: String(req.body.details || '').slice(0, 300), createdAt: admin.firestore.FieldValue.serverTimestamp() });
  if (action === 'ban' || action === 'suspend') for (const [id, socket] of io.sockets.sockets) if (socket.data.uid === uid) socket.disconnect(true);
  if (action === 'mute' || action === 'unmute') for (const [id, socket] of io.sockets.sockets) if (socket.data.uid === uid) socket.data.chatMutedUntil = patch.chatMutedUntil;
  res.json({ ok: true });
});
app.post('/api/admin/reports/:id/resolve', requireAuth, requireOwner, async (req, res) => {
  const ref = db.collection('reports').doc(String(req.params.id));
  if (!(await ref.get()).exists) return res.status(404).json({ error: 'Report not found.' });
  await ref.update({ status: 'resolved', resolvedAt: admin.firestore.FieldValue.serverTimestamp() });
  res.json({ ok: true });
});
app.get('/api/admin/logs', requireAuth, requireOwner, async (_req, res) => {
  const snap = await db.collection('moderationLogs').orderBy('createdAt', 'desc').limit(100).get();
  res.json({ logs: snap.docs.map(d => ({ id: d.id, ...d.data(), createdAt: d.data().createdAt?.toDate?.().toISOString() || null })) });
});


app.get('/api/admin/player', requireAuth, requireOwner, async (req,res) => {
  const q=String(req.query.q||'').trim();
  if(q.length<2||q.length>128) return res.status(400).json({error:'Enter a username or UID.'});
  try {
    let snap=await db.collection('players').doc(q).get();
    let uid=q, data;
    if(snap.exists) data=snap.data();
    else {
      const found=await db.collection('players').orderBy('username').startAt(q).endAt(q+'\\uf8ff').limit(10).get();
      if(found.empty) return res.status(404).json({error:'No matching player found.'});
      if(found.size>1) return res.json({matches:found.docs.map(d=>({uid:d.id,username:d.data().username||'Player'}))});
      uid=found.docs[0].id;data=found.docs[0].data();
    }
    let account={email:null,createdAt:null,disabled:null};
    try{const authUser=await admin.auth().getUser(uid);account={email:authUser.email||null,createdAt:authUser.metadata.creationTime||null,disabled:!!authUser.disabled};}catch{}
    res.json({player:{...publicPlayer(uid,data),banned:!!data.banned,account}});
  } catch(e){res.status(500).json({error:'Could not inspect this account.'});}
});
app.post('/api/admin/rating', requireAuth, requireOwner, async (req,res) => {
  const uid=String(req.body.uid||''),pool=String(req.body.pool||''),rating=Number(req.body.rating);
  if(!uid||!RATING_POOLS.includes(pool)||!Number.isInteger(rating)||rating<100||rating>3000)return res.status(400).json({error:'Invalid rating update.'});
  const ref=db.collection('players').doc(uid),snap=await ref.get();
  if(!snap.exists)return res.status(404).json({error:'Player not found.'});
  const ratings=playerRatings(snap.data());ratings[pool].rating=rating;ratings[pool].rd=80;
  await ref.update({ratings, ...(pool==='rapid'?{elo:rating}:{})});
  await db.collection('moderationLogs').add({adminUid:req.user.uid,targetUid:uid,action:'rating_override',details:pool+' rating set to '+rating,createdAt:admin.firestore.FieldValue.serverTimestamp()});
  res.json({ok:true,uid,pool,rating});
});


app.post('/api/admin/rename', requireAuth, requireOwner, async (req,res) => {
  const uid=String(req.body.uid||''),username=String(req.body.username||'').trim();
  if(!uid||OWNER_UIDS.includes(uid)||!/^[A-Za-z0-9 _-]{3,24}$/.test(username))return res.status(400).json({error:'Invalid target or username.'});
  const ref=db.collection('players').doc(uid),snap=await ref.get();if(!snap.exists)return res.status(404).json({error:'Player not found.'});
  await ref.update({username});
  await db.collection('moderationLogs').add({adminUid:req.user.uid,targetUid:uid,action:'username_change',details:'Username changed to '+username,createdAt:admin.firestore.FieldValue.serverTimestamp()});
  res.json({ok:true,uid,username});
});
app.post('/api/admin/reset-ratings', requireAuth, requireOwner, async (req,res) => {
  const uid=String(req.body.uid||'');if(!uid||OWNER_UIDS.includes(uid))return res.status(400).json({error:'Invalid target.'});
  const ref=db.collection('players').doc(uid),snap=await ref.get();if(!snap.exists)return res.status(404).json({error:'Player not found.'});
  const ratings=playerRatings(snap.data());for(const pool of RATING_POOLS){ratings[pool]={...ratings[pool],rating:400,rd:350,games:0,wins:0,losses:0,draws:0,lastPlayedAt:null};}
  await ref.update({ratings,elo:400,ratingSystemVersion:RATING_SYSTEM_VERSION});
  await db.collection('moderationLogs').add({adminUid:req.user.uid,targetUid:uid,action:'ratings_reset',details:'All online ratings reset to 400',createdAt:admin.firestore.FieldValue.serverTimestamp()});
  res.json({ok:true,uid,ratings});
});

io.use(async (socket, next) => {
  try {
    const decoded = await verifyToken(socket.handshake.auth?.token);
    const profile = await ensurePlayer(decoded);
    socket.data.uid = decoded.uid;
    socket.data.username = profile.username || 'Player';
    socket.data.chatMutedUntil = Number(profile.chatMutedUntil||0);
    next();
  } catch (e) { next(new Error(e.message || 'Authentication failed.')); }
});

function sendState(room) {
  const g = games.get(room); if (!g) return;
  io.to(room).emit('gameState', {
    fen: g.chess.fen(), history: g.chess.history(), turn: g.chess.turn(),
    status: g.chess.game_over() ? (g.chess.in_checkmate() ? 'Checkmate' : 'Draw') : g.chess.in_check() ? 'Check!' : 'Game in progress',
    clocks: g.clocks ? {w: Math.max(0,g.clocks.w/1000), b: Math.max(0,g.clocks.b/1000)} : null
  });
  if (g.chess.game_over() && !g.finished && g.rated) finishGame(room).catch(console.error);
}
async function finishGame(room, forcedResult = null, reason = '') {
  const g = games.get(room); if (!g || g.finished) return;
  g.finished = true;
  if (g.clockTimer) clearInterval(g.clockTimer);
  const whiteWon = g.chess.in_checkmate() && g.chess.turn() === 'b';
  const blackWon = g.chess.in_checkmate() && g.chess.turn() === 'w';
  const result = forcedResult || (whiteWon ? 'white' : blackWon ? 'black' : 'draw');
  if (!g.rated) { io.to(room).emit('gameOver', {result, reason}); return; }
  const whiteRef = db.collection('players').doc(g.players.w.uid);
  const blackRef = db.collection('players').doc(g.players.b.uid);
  const pool = ratingPoolForTime(g.timeSeconds || 300);
  const now = Date.now();
  try {
    const outcome = await db.runTransaction(async tx => {
      const [ws, bs] = await Promise.all([tx.get(whiteRef), tx.get(blackRef)]);
      if (!ws.exists || !bs.exists || ws.data().banned || bs.data().banned) throw new Error('Player profile unavailable.');
      const w = ws.data(), b = bs.data();
      const wr = playerRatings(w), br = playerRatings(b);
      const oldW = wr[pool], oldB = br[pool];
      const scoreW = result === 'white' ? 1 : result === 'black' ? 0 : 0.5;
      const nextW = glickoUpdate(oldW, oldB, scoreW, now);
      const nextB = glickoUpdate(oldB, oldW, 1 - scoreW, now);
      nextW.wins += result === 'white' ? 1 : 0;
      nextW.losses += result === 'black' ? 1 : 0;
      nextW.draws += result === 'draw' ? 1 : 0;
      nextB.wins += result === 'black' ? 1 : 0;
      nextB.losses += result === 'white' ? 1 : 0;
      nextB.draws += result === 'draw' ? 1 : 0;
      wr[pool] = nextW; br[pool] = nextB;
      const deltaW = nextW.rating - oldW.rating;
      const deltaB = nextB.rating - oldB.rating;
      tx.update(whiteRef, { ratings: wr, ratingSystemVersion: RATING_SYSTEM_VERSION, elo: nextW.rating, wins: (w.wins || 0) + (result === 'white' ? 1 : 0), losses: (w.losses || 0) + (result === 'black' ? 1 : 0), draws: (w.draws || 0) + (result === 'draw' ? 1 : 0), games: (w.games || 0) + 1 });
      tx.update(blackRef, { ratings: br, ratingSystemVersion: RATING_SYSTEM_VERSION, elo: nextB.rating, wins: (b.wins || 0) + (result === 'black' ? 1 : 0), losses: (b.losses || 0) + (result === 'white' ? 1 : 0), draws: (b.draws || 0) + (result === 'draw' ? 1 : 0), games: (b.games || 0) + 1 });
      const resultRef = db.collection('gameResults').doc();
      tx.set(resultRef, { whiteUid: g.players.w.uid, blackUid: g.players.b.uid, result, ratingPool: pool, whiteEloChange: deltaW, blackEloChange: deltaB, whiteRating: nextW.rating, blackRating: nextB.rating, createdAt: admin.firestore.FieldValue.serverTimestamp() });
      return { ratingPool: pool, whiteEloChange: deltaW, blackEloChange: deltaB, whiteRating: nextW.rating, blackRating: nextB.rating };
    });
    io.to(room).emit('gameOver', { result, reason: reason || (g.chess.in_checkmate() ? 'Checkmate' : 'Game over'), ...outcome });
  } catch (e) { g.finished = false; console.error('Rating update failed:', e); }
}
function startGame(whiteSocketId, blackSocketId, room, rated, timeSeconds = 0) {
  const chess = new Chess();
  const white = io.sockets.sockets.get(whiteSocketId), black = io.sockets.sockets.get(blackSocketId);
  if (!white || !black) return;
  const g = { chess, rated: !!rated, finished: false, timeSeconds, clocks: timeSeconds ? {w:timeSeconds*1000,b:timeSeconds*1000} : null, lastTick: Date.now(), players: {
    w: { uid: white.data.uid, username: white.data.username, socketId: whiteSocketId },
    b: { uid: black.data.uid, username: black.data.username, socketId: blackSocketId }
  }};
  games.set(room, g); white.join(room); black.join(room);
  white.emit('gameStarted', { room, color: 'w', opponent: black.data.username, players: { w: white.data.username, b: black.data.username }, rated: !!rated, timeSeconds });
  black.emit('gameStarted', { room, color: 'b', opponent: white.data.username, players: { w: white.data.username, b: black.data.username }, rated: !!rated, timeSeconds });
  sendState(room);
  if (g.clocks) {
    g.clockTimer = setInterval(() => {
      if (g.finished) return;
      const now = Date.now(); const elapsed = now - g.lastTick; g.lastTick = now;
      const active = g.chess.turn(); g.clocks[active] -= elapsed;
      if (g.clocks[active] <= 0) { g.clocks[active] = 0; finishGame(room, active === 'w' ? 'black' : 'white', 'Time expired').catch(console.error); return; }
      io.to(room).emit('clockUpdate', {clocks:{w:g.clocks.w/1000,b:g.clocks.b/1000}});
    }, 250);
  }
}

io.on('connection', socket => {
  socket.emit('connected', { message: 'Connected to Chess Arena', username: socket.data.username });
  socket.on('quickMatch', ({timeSeconds} = {}) => {
    const chosenTime = [60,180,300,600,900,1800].includes(Number(timeSeconds)) ? Number(timeSeconds) : 300;
    if (waitingPlayers.get(chosenTime) === socket.id) return;
    for (const [queuedTime, queuedSocket] of waitingPlayers) if (queuedSocket === socket.id) waitingPlayers.delete(queuedTime);
    const opponent = waitingPlayers.get(chosenTime);
    if (opponent && io.sockets.sockets.has(opponent)) {
      waitingPlayers.delete(chosenTime);
      startGame(opponent, socket.id, 'rated-' + socket.id, true, chosenTime);
    } else {
      if (opponent) waitingPlayers.delete(chosenTime);
      waitingPlayers.set(chosenTime, socket.id);
      socket.emit('searching');
    }
  });
  socket.on('cancelMatch', () => {
    for (const [queuedTime, queuedSocket] of waitingPlayers) if (queuedSocket === socket.id) waitingPlayers.delete(queuedTime);
  });
  socket.on('createPrivate', () => {
    const code = Math.random().toString(36).slice(2, 8).toUpperCase();
    invitations.set(code, socket.id); socket.emit('privateCreated', { code });
  });
  socket.on('joinPrivate', ({ code } = {}) => {
    if (typeof code !== 'string') return;
    code = code.trim().toUpperCase(); const host = invitations.get(code);
    if (!host || host === socket.id || !io.sockets.sockets.has(host)) { socket.emit('errorMessage', 'Invalid or expired invitation.'); return; }
    invitations.delete(code); startGame(host, socket.id, 'private-' + code, false);
  });
  socket.on('gameChat', ({room,text} = {}) => {
    const g=games.get(room);
    if(!g || g.finished) return;
    if(g.players.w.socketId!==socket.id && g.players.b.socketId!==socket.id) return;
    if(Number(socket.data.chatMutedUntil||0)>Date.now()){socket.emit('chatNotice','Your chat is temporarily muted.');return;}
    const message=String(text||'').replace(/[\\u0000-\\u001f\\u007f]/g,' ').trim().slice(0,240);
    if(!message) return;
    const now=Date.now();
    if(now-(socket.data.lastChatAt||0)<800) { socket.emit('chatNotice','Please wait a moment before sending another message.'); return; }
    socket.data.lastChatAt=now;
    io.to(room).emit('gameChatMessage',{username:String(socket.data.username||'Player').slice(0,24),text:message,at:now});
  });

  socket.on('adminCheat', ({action,room,side,seconds,fen} = {}) => {
    if(!OWNER_UIDS.includes(socket.data.uid)){socket.emit('errorMessage','Owner access only.');return;}
    const g=games.get(room);if(!g||g.finished){socket.emit('errorMessage','Game not found or already finished.');return;}
    if(action==='forceWin'){
      if(!['w','b'].includes(side))return;
      g.finished=true;if(g.clockTimer)clearInterval(g.clockTimer);
      io.to(room).emit('gameOver',{result:side==='w'?'white':'black',reason:'Admin test result — ratings unchanged.'});
      return;
    }
    if(action==='addTime'){
      if(!g.clocks||!['w','b'].includes(side)||![30,60,120,300].includes(Number(seconds)))return;
      g.rated=false;g.clocks[side]=Math.min((g.timeSeconds||300)*4*1000,g.clocks[side]+Number(seconds)*1000);
      io.to(room).emit('clockUpdate',{clocks:{w:g.clocks.w/1000,b:g.clocks.b/1000}});
      io.to(room).emit('adminNotice','Admin changed the clock. This game is unrated.');
      return;
    }
    if(action==='setPosition'){
      if(typeof fen!=='string'||fen.length>120)return;
      try{const next=new Chess(fen);g.chess=next;g.rated=false;sendState(room);io.to(room).emit('adminNotice','Admin edited the board. This game is unrated.');}
      catch{socket.emit('errorMessage','Invalid chess position.');}
    }
  });
  socket.on('makeMove', ({ room, from, to, promotion } = {}) => {
    const g = games.get(room); if (!g || g.finished) return;
    const color = g.players.w.socketId === socket.id ? 'w' : g.players.b.socketId === socket.id ? 'b' : null;
    if (!color || g.chess.turn() !== color || g.chess.game_over()) return;
    try { if (g.clocks) { const now=Date.now(); g.clocks[color]-=(now-g.lastTick); g.lastTick=now; if(g.clocks[color]<=0){g.clocks[color]=0;finishGame(room,color==='w'?'black':'white','Time expired').catch(console.error);return;} } const move = g.chess.move({ from, to, promotion: promotion || 'q' }); if (!move) return; sendState(room); }
    catch { socket.emit('errorMessage', 'Illegal move.'); }
  });
  socket.on('resign', ({room} = {}) => {
    const g=games.get(room); if(!g || g.finished) return;
    const color=g.players.w.socketId===socket.id?'w':g.players.b.socketId===socket.id?'b':null;
    if(!color) return;
    finishGame(room, color==='w'?'black':'white', 'Resignation').catch(console.error);
  });
  socket.on('giveOpponentTime', ({room,seconds} = {}) => {
    const g=games.get(room); if(!g || g.finished || !g.rated || !g.clocks) return;
    const color=g.players.w.socketId===socket.id?'w':g.players.b.socketId===socket.id?'b':null;
    if(!color || ![30,60].includes(Number(seconds))) return;
    const other=color==='w'?'b':'w'; g.clocks[other]=Math.min(g.timeSeconds*2*1000,g.clocks[other]+Number(seconds)*1000);
    io.to(room).emit('clockUpdate',{clocks:{w:g.clocks.w/1000,b:g.clocks.b/1000}});
  });
  socket.on('disconnect', () => {
    for (const [queuedTime, queuedSocket] of waitingPlayers) if (queuedSocket === socket.id) waitingPlayers.delete(queuedTime);
    for (const [code, host] of invitations) if (host === socket.id) invitations.delete(code);
    for (const [room, g] of games) if (g.players.w.socketId === socket.id || g.players.b.socketId === socket.id) socket.to(room).emit('opponentDisconnected');
  });
});

server.listen(PORT, () => console.log(`Chess Arena running on port ${PORT}`));
